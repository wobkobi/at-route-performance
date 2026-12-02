// src/lib/deviation.ts
// Separating real schedule deviation from GTFS-RT feed noise.
//
// The noise that matters is the "ghost": AT reuses a `trip_id` against a later
// vehicle block, so a vehicle running ~1 h off its slot reports that same offset
// at every stop of the trip, and a couple of those float a quiet stop to the top
// of the worst-stops board.
//
// A ghost is told apart by its *shape*, not its size. It sits at a near-constant
// offset from the run's own level, while a real delay accumulates along the trip.
// Classifying on that shape (runDeviationLevel + isGhostDeviation)
// is what lets genuinely catastrophic delays survive - a magnitude cap cannot
// distinguish a ghost from a service that really did run an hour late, and this
// site exists to show the second kind.
//
// A wide bound still guards the reads that cannot wait for classification: the
// current service day, and a completed day whose nightly pass has not run yet.
// Once every day in a window is classified the bound comes off.
import { median } from "@/lib/collections";
import type { Prisma } from "@prisma/client";

/**
 * How far from its run's own level an observation may sit before it reads as a
 * ghost re-report rather than part of the run. AT's block reuse puts ghosts a
 * full vehicle cycle away, so they clear this comfortably.
 */
export const GHOST_GAP_SEC = 45 * 60;

/** One arrival reading as ingest writes it, with instants as epoch millis. */
export interface ArrivalWrite {
  routeId: string;
  actualAtMs: number;
  deviationSec: number;
  vehicleId?: string | undefined;
  /** Carriages of the train, when the vehicle feed showed them. */
  cars?: number | undefined;
  source?: string | undefined;
  /** The run's own NZ service date (`YYYY-MM-DD`). */
  serviceDate?: string | undefined;
  /**
   * When the poll that produced this reading ran, as epoch millis. A spooled
   * batch keeps the stamp of the poll that held it, so a replay carries the
   * original time rather than the moment it was replayed.
   */
  polledAtMs?: number | undefined;
}

/**
 * Update stages for one stop visit. A second vehicle claiming the visit a
 * vehicle cycle away is AT's block reuse, not a revision, so the reading nearer
 * the stop's own schedule stays and the visit is marked. Every other case is the
 * ordinary GTFS-RT revision, where the newest reading wins.
 *
 * Same vehicle always wins, whatever the size of the jump: a bus predicted on
 * time at 10:00 that arrives 40 minutes late keeps one key throughout, and a
 * "smaller deviation wins" rule would pin the prediction and lose the real
 * arrival. Only a DIFFERENT vehicle more than {@link GHOST_GAP_SEC} away is
 * refused.
 *
 * Absent keys stay absent-safe, and empty counts as absent. A blanket `$set`
 * left `source`, `vehicleId` and `serviceDate` alone when a poll omitted them,
 * and these keep that: a `$$REMOVE` branch would erase a vehicle id the
 * locations-feed join had already supplied. An empty vehicle id is held to the
 * same rule for a second reason - taken as a name it would read as a different
 * vehicle, and refuse a perfectly ordinary revision as block reuse.
 *
 * Before any of that, a write older than the row is refused outright. A spool
 * replay or a late write that missed its poll's deadline can land after a newer
 * poll has already revised the visit, and "newest reading wins" must mean newest
 * poll, not newest to arrive. Each taken write stores its poll's instant as
 * `polledAt`; a write whose `polledAtMs` is earlier than the stored one changes
 * nothing, not even the block-reuse mark. Rows written before the stamp existed,
 * and writes that carry none, skip the check, so neither side of the change is
 * stranded.
 *
 * No extended JSON inside an expression: every `{ $date }` in this codebase sits
 * in a query, never in a `$cond` branch, so `actualAtMs` and `polledAtMs` arrive
 * as epoch millis and are rebuilt with `$toDate`, which needs no conversion.
 * @param doc - The incoming arrival values, with `actualAtMs` as epoch millis.
 * @returns The pipeline for the update entry's `u`.
 */
export function arrivalWriteStages(doc: ArrivalWrite): Prisma.InputJsonObject[] {
  const vehicle = doc.vehicleId || null;
  const dev = doc.deviationSec;
  const polledAt = typeof doc.polledAtMs === "number" ? doc.polledAtMs : null;
  return [
    {
      $set: {
        // `$lt` against a missing field would compare with null and read as stale,
        // so the stored stamp's type is checked first.
        _stale:
          polledAt === null
            ? { $literal: false }
            : {
                $and: [
                  { $eq: [{ $type: "$polledAt" }, "date"] },
                  { $lt: [{ $toDate: polledAt }, "$polledAt"] },
                ],
              },
      },
    },
    {
      $set: {
        _reuse: {
          $and: [
            { $not: ["$_stale"] },
            { $ne: [{ $type: "$vehicleId" }, "missing"] },
            { $ne: [vehicle, null] },
            { $ne: ["$vehicleId", vehicle] },
            { $gt: [{ $abs: { $subtract: ["$deviationSec", dev] } }, GHOST_GAP_SEC] },
          ],
        },
      },
    },
    {
      $set: {
        _take: {
          $cond: [
            "$_stale",
            false,
            { $cond: ["$_reuse", { $lt: [Math.abs(dev), { $abs: "$deviationSec" }] }, true] },
          ],
        },
      },
    },
    {
      $set: {
        routeId: { $cond: ["$_take", doc.routeId, "$routeId"] },
        actualAt: { $cond: ["$_take", { $toDate: doc.actualAtMs }, "$actualAt"] },
        deviationSec: { $cond: ["$_take", dev, "$deviationSec"] },
        // A poll that omits source or vehicleId must not erase what is stored:
        // the blanket `$set` left an absent key alone, and these keep that.
        source: { $cond: ["$_take", doc.source || "$source", "$source"] },
        vehicleId: { $cond: ["$_take", vehicle ?? "$vehicleId", "$vehicleId"] },
        cars: { $cond: ["$_take", doc.cars ?? "$cars", "$cars"] },
        // The run's own day, on the take side only: a refused reading belongs to
        // a different run, so taking its date would file the stored row under
        // the wrong day.
        serviceDate: { $cond: ["$_take", doc.serviceDate || "$serviceDate", "$serviceDate"] },
        blockReuse: { $cond: ["$_reuse", true, "$blockReuse"] },
        // Only a taken write moves the stamp: a refused one is not the row's reading.
        ...(polledAt === null
          ? {}
          : { polledAt: { $cond: ["$_take", { $toDate: polledAt }, "$polledAt"] } }),
      },
    },
    { $unset: ["_stale", "_reuse", "_take"] },
  ];
}

/**
 * Widest deviation accepted from rows the nightly ghost pass has not classified
 * yet: the service day in progress, and a completed day whose aggregate has not
 * run. Set well beyond any real delay so those boards still show the extremes;
 * classification does the real work, and classified windows carry no bound.
 */
export const UNCLASSIFIED_LIMIT_SEC = 3 * 60 * 60;

/** One observation of a trip's schedule deviation, for ghost classification. */
export interface TripObservation {
  /**
   * Groups observations that describe the same physical arrival, so one place
   * cannot pull the level twice - a station id for train platforms, else the
   * stop id (see `stationId` in stop/station.ts).
   */
  stationId: string;
  /** Signed deviation in seconds (negative early, positive late). */
  deviationSec: number;
}

/**
 * The deviation level a trip's real run sat at.
 *
 * Each place contributes only its observation nearest its own schedule: where a
 * stop carries both the real arrival and a ghost re-report, that picks the real
 * one. The median of those resists the case where ghosts still outnumber real
 * readings.
 * @param observations - Every observation recorded for one trip on one day.
 * @returns The run's median deviation in seconds, or null when there are none.
 */
export function runDeviationLevel(observations: TripObservation[]): number | null {
  const bestByPlace = new Map<string, number>();
  for (const o of observations) {
    const cur = bestByPlace.get(o.stationId);
    if (cur === undefined || Math.abs(o.deviationSec) < Math.abs(cur)) {
      bestByPlace.set(o.stationId, o.deviationSec);
    }
  }
  return medianDeviation([...bestByPlace.values()]);
}

/**
 * Median of a set of signed deviations: the element at `floor(n / 2)` of the
 * sorted list. The nightly pass computes the same element inside its pipeline
 * (see `ghostLevelStages` in cron/ghost-pass.ts), so both paths agree on a run's
 * level.
 * @param deviations - Signed deviations, one per place.
 * @returns The median, or null when the set is empty.
 */
export function medianDeviation(deviations: number[]): number | null {
  return median(deviations, "upper");
}

/**
 * Whether an observation is a ghost re-report rather than part of its run.
 * @param deviationSec - The observation's signed deviation in seconds.
 * @param runLevel - The run's level from {@link runDeviationLevel}.
 * @returns True when the observation sits more than {@link GHOST_GAP_SEC} off the run.
 */
export function isGhostDeviation(deviationSec: number, runLevel: number): boolean {
  return Math.abs(deviationSec - runLevel) > GHOST_GAP_SEC;
}

/**
 * `source` marking a row captured under `?loose=1`, where the feed carried no
 * delay at all. Those rows store `deviationSec: 0`, so counting them would read
 * as a perfectly on-time arrival that was never actually observed.
 */
export const NO_DELAY_SOURCE = "AT_GTFSRT_NO_DELAY";

/**
 * Mongo `$match` fragment keeping only observations that count towards the
 * stats: everything the nightly pass did not flag as a ghost, minus the
 * no-delay rows. For a window the pass has not classified yet, the
 * {@link UNCLASSIFIED_LIMIT_SEC} magnitude guard stands in for the missing
 * flags; once every day in the window is classified the guard comes off, so a
 * service that really did run three hours late is counted rather than capped.
 *
 * Spread into a pipeline `$match` alongside the date and route filters. Rows are
 * never deleted for this - a misclassification stays recoverable, and the raw
 * archive is the point of the project.
 * @param classified - Whether every day in the window has been through the ghost pass.
 * @returns The `$match` fragment.
 */
export function realDeviationMatchFor(classified: boolean): Prisma.InputJsonObject {
  return {
    ghost: { $ne: true },
    source: { $ne: NO_DELAY_SOURCE },
    ...(classified
      ? {}
      : { deviationSec: { $gte: -UNCLASSIFIED_LIMIT_SEC, $lte: UNCLASSIFIED_LIMIT_SEC } }),
  };
}

/**
 * Expression form of {@link realDeviationMatchFor}, for `$cond` and `$filter`
 * guards inside a `$group` - pipelines that must count every row but average
 * only the real ones.
 * @param classified - Whether every day in the window has been through the ghost pass.
 * @returns The boolean aggregation expression.
 */
export function realDeviationExprFor(classified: boolean): Prisma.InputJsonObject {
  return {
    $and: [
      { $ne: ["$ghost", true] },
      { $ne: ["$source", NO_DELAY_SOURCE] },
      ...(classified
        ? []
        : [
            { $gte: ["$deviationSec", -UNCLASSIFIED_LIMIT_SEC] },
            { $lte: ["$deviationSec", UNCLASSIFIED_LIMIT_SEC] },
          ]),
    ],
  };
}
