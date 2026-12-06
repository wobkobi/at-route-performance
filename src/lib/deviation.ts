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
  /** The reading is the trip's departure from its first stop (see {@link isOriginDeparture}). */
  departure?: boolean | undefined;
  /** The reading is the trip's arrival at its last stop (see {@link isLastStopArrival}). */
  lastStop?: boolean | undefined;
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
        // A property of the stop visit, not of whichever reading wins it, so it
        // is set whatever the take and never cleared.
        ...(doc.departure ? { departure: true } : {}),
        ...(doc.lastStop ? { [LAST_STOP_FIELD]: true } : {}),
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
 * The ArrivalEvent flag on a reading taken at a trip's first stop as it left:
 * a departure, not an arrival (see {@link realDeviationMatchFor}). Set at
 * ingest from the trip's stop ends (see {@link isOriginDeparture}).
 */
export const DEPARTURE_FIELD = "departure";

/** Slack either side of a trip's start within which a loop's terminus reading is its departure. */
const LOOP_DEPARTURE_SLACK_MS = 60_000;

/**
 * Whether a reading is its trip's departure from its first stop. On a loop the
 * first stop is also the last, so a reading there is the departure only when
 * it was due at the trip's start; the visit at the end of the loop is an arrival.
 * @param stopId - The reading's stop.
 * @param scheduledMs - The reading's scheduled time, epoch ms.
 * @param ends - The trip's first and last stops, or undefined when unknown.
 * @param ends.firstStopId - The trip's first stop.
 * @param ends.lastStopId - The trip's last stop.
 * @param tripStartMs - The trip's scheduled start, epoch ms, or null when unknown.
 * @returns True when the reading is the departure.
 */
export function isOriginDeparture(
  stopId: string,
  scheduledMs: number,
  ends: { firstStopId: string; lastStopId: string } | undefined,
  tripStartMs: number | null,
): boolean {
  if (!ends || stopId !== ends.firstStopId) return false;
  if (ends.firstStopId !== ends.lastStopId) return true;
  return tripStartMs !== null && Math.abs(scheduledMs - tripStartMs) <= LOOP_DEPARTURE_SLACK_MS;
}

/**
 * The ArrivalEvent flag on a trip's arrival at its last stop. Nobody boards
 * there, so arriving early costs no rider anything: every share and average
 * scores an early one as on time (see {@link scoreLastStopStage}), while the
 * stored deviation keeps what really happened. Set at ingest from the trip's
 * stop ends (see {@link isLastStopArrival}).
 */
export const LAST_STOP_FIELD = "lastStop";

/**
 * Whether a reading is its trip's arrival at its last stop. On a loop the last
 * stop is also the first, so a reading there is the arrival only when it was
 * not due at the trip's start; with the start unknown it cannot be told from
 * the departure, and is left unmarked.
 * @param stopId - The reading's stop.
 * @param scheduledMs - The reading's scheduled time, epoch ms.
 * @param ends - The trip's first and last stops, or undefined when unknown.
 * @param ends.firstStopId - The trip's first stop.
 * @param ends.lastStopId - The trip's last stop.
 * @param tripStartMs - The trip's scheduled start, epoch ms, or null when unknown.
 * @returns True when the reading is the last-stop arrival.
 */
export function isLastStopArrival(
  stopId: string,
  scheduledMs: number,
  ends: { firstStopId: string; lastStopId: string } | undefined,
  tripStartMs: number | null,
): boolean {
  if (!ends || stopId !== ends.lastStopId) return false;
  if (ends.firstStopId !== ends.lastStopId) return true;
  return tripStartMs !== null && Math.abs(scheduledMs - tripStartMs) > LOOP_DEPARTURE_SLACK_MS;
}

/**
 * The deviation a reading is scored on: an early arrival at a trip's last stop
 * counts as 0, every other reading as stored. A reading more than
 * {@link UNCLASSIFIED_LIMIT_SEC} early stays as stored, so the 3-hour guard
 * that runs on the scored value still drops it.
 * @param deviationSec - The stored deviation, seconds.
 * @param lastStop - Whether the reading is a last-stop arrival.
 * @returns The scored deviation.
 */
export function scoredDeviation(
  deviationSec: number,
  lastStop: boolean | null | undefined,
): number {
  return lastStop === true && deviationSec < 0 && deviationSec >= -UNCLASSIFIED_LIMIT_SEC
    ? 0
    : deviationSec;
}

/**
 * Stage that rewrites `deviationSec` in the pipeline to its scored value (see
 * {@link scoredDeviation}), for a pipeline that goes on to count on-time shares
 * or average delays. It belongs after the reading `$match` and any
 * {@link unclassifiedRunLevelStages}, which judge ghosts on the stored value.
 * Only the pipeline's copy changes; the stored row does not.
 * @returns The `$set` stage.
 */
export function scoreLastStopStage(): Prisma.InputJsonObject {
  return {
    $set: {
      deviationSec: {
        $cond: [
          {
            $and: [
              { $eq: [`$${LAST_STOP_FIELD}`, true] },
              { $lt: ["$deviationSec", 0] },
              { $gte: ["$deviationSec", -UNCLASSIFIED_LIMIT_SEC] },
            ],
          },
          0,
          "$deviationSec",
        ],
      },
    },
  };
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
 * one. The level is then taken from those per-place readings by
 * {@link runLevelFromBests}.
 * @param observations - Every observation recorded for one trip on one day.
 * @returns The run's level in seconds, or null when there are none.
 */
export function runDeviationLevel(observations: TripObservation[]): number | null {
  const bestByPlace = new Map<string, number>();
  for (const o of observations) {
    const cur = bestByPlace.get(o.stationId);
    if (cur === undefined || Math.abs(o.deviationSec) < Math.abs(cur)) {
      bestByPlace.set(o.stationId, o.deviationSec);
    }
  }
  return runLevelFromBests([...bestByPlace.values()]);
}

/**
 * A run's level from its per-place best readings (one signed deviation per
 * place, as {@link runDeviationLevel} collapses them).
 *
 * When the same vehicle reports a later cycle under this trip id, "newest
 * reading wins" lets the later cycle overwrite the real reading at any stop it
 * passes, so the ghost side can hold most of the stops (route 161 on 3 Dec 2026:
 * 7 of 12 readings near +55 min while the same bus was seen on time on the
 * next run). A plain median then picks the ghost side. So the sorted readings
 * are first split wherever two neighbours sit more than {@link GHOST_GAP_SEC}
 * apart, and the level is the median of the side holding the reading nearest
 * the schedule - the same "nearer the schedule is the real run" rule the ingest
 * upsert applies to a second vehicle (see {@link arrivalWriteStages}). Ghosts
 * can sit on either side of a run (an earlier cycle reads about an hour early),
 * so "the lower side" would not do.
 *
 * Without such a split, which covers every accumulating delay and every
 * uniformly late run, the side is the whole run and the level is its plain
 * median, so a genuinely catastrophic delay still sets its own level. The median
 * is the element at `floor(n / 2)` of the sorted side; {@link runLevelExpr}
 * computes the same element inside a pipeline, so every path agrees on a run's
 * level. A tie for nearest the schedule takes the lower reading, as the
 * pipeline's left-to-right reduce over the sorted list does.
 * @param bests - Signed deviations, one per place.
 * @returns The level, or null when the set is empty.
 */
export function runLevelFromBests(bests: readonly number[]): number | null {
  const sorted = [...bests].sort((a, b) => a - b);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return null;
  let anchor = first;
  for (const d of sorted) if (Math.abs(d) < Math.abs(anchor)) anchor = d;
  // The anchor is in the list, so every break lies wholly below or wholly
  // above it; the nearest break on each side bounds the anchor's side.
  let lower = first;
  let upper = last;
  for (let i = 1; i < sorted.length; i++) {
    const lo = sorted[i - 1] as number;
    const hi = sorted[i] as number;
    if (hi - lo <= GHOST_GAP_SEC) continue;
    if (hi <= anchor) lower = hi;
    else if (lo < upper) upper = lo;
  }
  const side = sorted.filter((d) => d >= lower && d <= upper);
  return side[Math.floor(side.length / 2)] ?? null;
}

/**
 * One end of each break that passes a test, inside {@link runLevelExpr}'s `$let`
 * where `$$breaks` holds the `{ lo, hi }` neighbour pairs.
 * @param cond - The test on a break, as `$$b`.
 * @param end - Which end to keep, `"$$b.lo"` or `"$$b.hi"`.
 * @returns The expression, evaluating to an array of deviations.
 */
function breakEnds(cond: Prisma.InputJsonObject, end: string): Prisma.InputJsonObject {
  return { $map: { input: { $filter: { input: "$$breaks", as: "b", cond } }, as: "b", in: end } };
}

/**
 * The aggregation expression for {@link runLevelFromBests}: a run's level from
 * an array of per-stop best readings. Shared by the nightly ghost pass and the
 * live-day board stages, so every path picks the same side and element.
 *
 * Nested `$let`s, because a `$let` cannot read a variable declared in its own
 * `vars`: the sorted list; then the anchor (a left-to-right reduce keeping the
 * strictly nearer value, so a tie keeps the lower one) and the breaks
 * (neighbouring pairs more than {@link GHOST_GAP_SEC} apart); then the anchor
 * side's bounds; then the side and its `floor(n / 2)` element. Each bound folds
 * the list's own end in through `$concatArrays`, so `$max` and `$min` never
 * see an empty array.
 * @param bests - Expression for the array of signed per-stop deviations, such as `"$bests"`.
 * @returns The expression, evaluating to the level.
 */
export function runLevelExpr(bests: string | Prisma.InputJsonObject): Prisma.InputJsonObject {
  const anchor = {
    $reduce: {
      input: "$$s",
      initialValue: { $first: "$$s" },
      in: { $cond: [{ $lt: [{ $abs: "$$this" }, { $abs: "$$value" }] }, "$$this", "$$value"] },
    },
  };
  const breaks = {
    $filter: {
      input: {
        $map: {
          input: { $range: [1, { $size: "$$s" }] },
          as: "i",
          in: {
            lo: { $arrayElemAt: ["$$s", { $subtract: ["$$i", 1] }] },
            hi: { $arrayElemAt: ["$$s", "$$i"] },
          },
        },
      },
      as: "b",
      cond: { $gt: [{ $subtract: ["$$b.hi", "$$b.lo"] }, GHOST_GAP_SEC] },
    },
  };
  const bounds = {
    lower: {
      $max: {
        $concatArrays: [[{ $first: "$$s" }], breakEnds({ $lte: ["$$b.hi", "$$anchor"] }, "$$b.hi")],
      },
    },
    upper: {
      $min: {
        $concatArrays: [[{ $last: "$$s" }], breakEnds({ $gte: ["$$b.lo", "$$anchor"] }, "$$b.lo")],
      },
    },
  };
  const side = {
    $filter: {
      input: "$$s",
      as: "d",
      cond: { $and: [{ $gte: ["$$d", "$$lower"] }, { $lte: ["$$d", "$$upper"] }] },
    },
  };
  const middle = {
    $arrayElemAt: ["$$side", { $toInt: { $floor: { $divide: [{ $size: "$$side" }, 2] } } }],
  };
  return {
    $let: {
      vars: { s: { $sortArray: { input: bests, sortBy: 1 } } },
      in: {
        $let: {
          vars: { anchor, breaks },
          in: { $let: { vars: bounds, in: { $let: { vars: { side }, in: middle } } } },
        },
      },
    },
  };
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

/** One place's best reading of a run, with the vehicle that read it. */
export interface RunBest {
  /** Signed deviation, seconds. */
  deviationSec: number;
  vehicleId?: string | null | undefined;
}

/**
 * Whether a vehicle id names a vehicle: an empty one is absent, as ingest stores it.
 * @param v - The id.
 * @returns True when it is a non-empty string.
 */
function namesVehicle(v: string | null | undefined): v is string {
  return typeof v === "string" && v.length > 0;
}

/**
 * A run's anchor: its best nearest the schedule. Ties go to the earlier side, then the lower
 * vehicle id (none sorting first), as {@link runOwnerStages} breaks them.
 * @param bests - The run's per-place bests.
 * @returns The anchor, or null for an empty run.
 */
export function runAnchor(bests: readonly RunBest[]): RunBest | null {
  let anchor: RunBest | null = null;
  for (const b of bests) {
    const d = Math.abs(b.deviationSec);
    const a = anchor ? Math.abs(anchor.deviationSec) : 0;
    if (
      anchor === null ||
      d < a ||
      (d === a &&
        (b.deviationSec < anchor.deviationSec ||
          (b.deviationSec === anchor.deviationSec &&
            (b.vehicleId ?? "") < (anchor.vehicleId ?? ""))))
    ) {
      anchor = b;
    }
  }
  return anchor;
}

/**
 * The vehicle a run belongs to: the one holding most of its places within
 * {@link GHOST_GAP_SEC} of its anchor (see {@link runAnchor}), ties going to the anchor's
 * vehicle and then the lowest id, as {@link runOwnerStages} sorts.
 *
 * AT files other buses' positions under a trip id as well as the one running it. When their
 * delays chain from the real run's to an hour off (route 364 on 6 Dec 2026: the real bus +2 min,
 * a second +14 min, a third +52 min), no neighbouring pair of bests sits {@link GHOST_GAP_SEC}
 * apart, so {@link runLevelFromBests} sees one run and its median lands between them. Taking
 * the level from the owner's bests (see {@link ownedLevelBests}) keeps the run's own level.
 *
 * Counting places rather than taking the first-scheduled bus survives a hand-over at the first
 * stops, a stray bus read early at the terminus, and boards that drop the real bus's first-stop
 * departure before this rule runs. Weighing only bests near the anchor keeps a bus an hour off
 * from owning the run on numbers alone (route 162's 11:42am that day: bus 44018 an hour early).
 * A different vehicle id alone is no sign of another bus: AT flips a run's id mid-journey and
 * back, so readings are never dropped for it.
 * @param bests - The run's per-place bests.
 * @returns The owner's vehicle id, or null when no best near the anchor names one.
 */
export function runOwner(bests: readonly RunBest[]): string | null {
  const anchor = runAnchor(bests);
  if (!anchor) return null;
  const counts = new Map<string, number>();
  for (const b of bests) {
    if (!namesVehicle(b.vehicleId) || isGhostDeviation(b.deviationSec, anchor.deviationSec)) {
      continue;
    }
    counts.set(b.vehicleId, (counts.get(b.vehicleId) ?? 0) + 1);
  }
  let owner: string | null = null;
  let most = 0;
  for (const [v, n] of counts) {
    const better =
      n > most ||
      (n === most &&
        owner !== anchor.vehicleId &&
        (v === anchor.vehicleId || (owner !== null && v < owner)));
    if (better) {
      owner = v;
      most = n;
    }
  }
  return owner;
}

/**
 * The per-place bests a run's level comes from: the owner's and those naming no vehicle, or
 * every one when that leaves none.
 * @param bests - The run's per-place bests.
 * @param owner - The run's owner from {@link runOwner}, or null when none.
 * @returns The signed deviations to pass to {@link runLevelFromBests}.
 */
export function ownedLevelBests(bests: readonly RunBest[], owner: string | null): number[] {
  const own = owner
    ? bests.filter((b) => !namesVehicle(b.vehicleId) || b.vehicleId === owner)
    : bests;
  return (own.length > 0 ? own : bests).map((b) => b.deviationSec);
}

/**
 * Aggregation test that a vehicle-id expression names a vehicle, as `namesVehicle` does.
 * @param v - The expression.
 * @returns The boolean expression.
 */
function namesVehicleExpr(v: string): Prisma.InputJsonObject {
  return { $gt: [{ $strLenCP: { $ifNull: [v, ""] } }, 0] };
}

/**
 * `$set` stages naming a run's owner from its per-place bests, each `{ d, v }`, as
 * {@link runOwner} does in memory: `_anchor` is the anchor best and `_owner` the vehicle,
 * missing when none is named.
 * @param bests - Expression for the array, such as `"$bests"`.
 * @returns The stages.
 */
export function runOwnerStages(bests: string): Prisma.InputJsonObject[] {
  /**
   * Magnitude of a deviation expression.
   * @param e - The expression.
   * @returns The `$abs` expression.
   */
  const abs = (e: string): Prisma.InputJsonObject => ({ $abs: e });
  return [
    {
      $set: {
        _anchor: {
          $reduce: {
            input: bests,
            initialValue: null,
            in: {
              $cond: [
                {
                  $or: [
                    { $eq: ["$$value", null] },
                    { $lt: [abs("$$this.d"), abs("$$value.d")] },
                    {
                      $and: [
                        { $eq: [abs("$$this.d"), abs("$$value.d")] },
                        {
                          $or: [
                            { $lt: ["$$this.d", "$$value.d"] },
                            {
                              $and: [
                                { $eq: ["$$this.d", "$$value.d"] },
                                {
                                  $lt: [
                                    { $ifNull: ["$$this.v", ""] },
                                    { $ifNull: ["$$value.v", ""] },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
                "$$this",
                "$$value",
              ],
            },
          },
        },
      },
    },
    {
      $set: {
        _owner: {
          $let: {
            vars: {
              near: {
                $filter: {
                  input: bests,
                  as: "b",
                  cond: {
                    $and: [
                      namesVehicleExpr("$$b.v"),
                      {
                        $lte: [{ $abs: { $subtract: ["$$b.d", "$_anchor.d"] } }, GHOST_GAP_SEC],
                      },
                    ],
                  },
                },
              },
            },
            in: {
              $let: {
                vars: {
                  top: {
                    $first: {
                      $sortArray: {
                        input: {
                          $map: {
                            input: { $setUnion: ["$$near.v"] },
                            as: "v",
                            in: {
                              v: "$$v",
                              n: {
                                $size: {
                                  $filter: {
                                    input: "$$near",
                                    as: "b",
                                    cond: { $eq: ["$$b.v", "$$v"] },
                                  },
                                },
                              },
                              a: { $cond: [{ $eq: ["$$v", "$_anchor.v"] }, 1, 0] },
                            },
                          },
                        },
                        sortBy: { n: -1, a: -1, v: 1 },
                      },
                    },
                  },
                },
                in: "$$top.v",
              },
            },
          },
        },
      },
    },
  ];
}

/**
 * Aggregation form of {@link ownedLevelBests}, after {@link runOwnerStages}: the signed
 * deviations of the owner's bests from an array of `{ d, v }`.
 * @param bests - Expression for the array, such as `"$bests"`.
 * @returns The expression, evaluating to an array of deviations.
 */
export function ownedLevelBestsExpr(bests: string): Prisma.InputJsonObject {
  return {
    $let: {
      vars: {
        own: {
          $filter: {
            input: bests,
            as: "b",
            cond: {
              $or: [
                { $not: [namesVehicleExpr("$_owner")] },
                { $not: [namesVehicleExpr("$$b.v")] },
                { $eq: ["$$b.v", "$_owner"] },
              ],
            },
          },
        },
      },
      in: {
        $map: {
          input: { $cond: [{ $gt: [{ $size: "$$own" }, 0] }, "$$own", bests] },
          as: "b",
          in: "$$b.d",
        },
      },
    },
  };
}

/** The reading fields {@link unclassifiedRunLevelStages} carries through to the stages after it. */
const RUN_LEVEL_FIELDS = [
  "tripId",
  "stopId",
  "routeId",
  "scheduledAt",
  "serviceDate",
  "deviationSec",
  // A guard after these stages still has to tell a departure from an arrival,
  // and scoring a last-stop arrival from any other.
  DEPARTURE_FIELD,
  LAST_STOP_FIELD,
] as const;

/**
 * Pipeline stages that apply the per-run level rule to readings the nightly
 * pass has not classified yet, so a board ranked on the live day drops the same
 * readings the trip page drops (see {@link runDeviationLevel} and
 * {@link isGhostDeviation}). Each run, keyed by trip and service date so a
 * reused trip id on another day is its own run, takes the reading nearest the
 * schedule at each stop; the level comes from the run owner's bests (see
 * {@link runOwner}) through {@link runLevelExpr} (the side nearest the schedule
 * when the run splits); and every reading more than {@link GHOST_GAP_SEC} off
 * that level goes. A classified window needs none of this: the pass has already
 * flagged those readings, so the stages are empty there.
 *
 * Runs over the readings the caller's `$match` already let through (one
 * indexed day), two groups and two unwinds: no extra collection read. Only the
 * fields in {@link RUN_LEVEL_FIELDS} survive, plus any the caller names: the
 * `ghost` and `source` flags do not, so the real-reading guard belongs in the
 * `$match` before these stages, where it has already run.
 * @param classified - Whether every day in the window has been through the ghost pass.
 * @param extra - Further reading fields the stages after these read.
 * @returns The stages, to follow the reading `$match`.
 */
export function unclassifiedRunLevelStages(
  classified: boolean,
  extra: readonly string[] = [],
): Prisma.InputJsonObject[] {
  if (classified) return [];
  const reading = Object.fromEntries([...RUN_LEVEL_FIELDS, ...extra].map((f) => [f, `$${f}`]));
  return [
    { $addFields: { _absDev: { $abs: "$deviationSec" } } },
    {
      $group: {
        _id: { trip: "$tripId", day: "$serviceDate", stop: "$stopId" },
        best: {
          $top: { sortBy: { _absDev: 1 }, output: { d: "$deviationSec", v: "$vehicleId" } },
        },
        readings: { $push: reading },
      },
    },
    {
      $group: {
        _id: { trip: "$_id.trip", day: "$_id.day" },
        bests: { $push: "$best" },
        readings: { $push: "$readings" },
      },
    },
    ...runOwnerStages("$bests"),
    { $set: { level: runLevelExpr(ownedLevelBestsExpr("$bests")) } },
    { $unwind: "$readings" },
    { $unwind: "$readings" },
    {
      $match: {
        $expr: {
          $lte: [{ $abs: { $subtract: ["$readings.deviationSec", "$level"] } }, GHOST_GAP_SEC],
        },
      },
    },
    { $replaceRoot: { newRoot: "$readings" } },
  ];
}

/**
 * `source` marking a row captured under `?loose=1`, where the feed carried no
 * delay at all. Those rows store `deviationSec: 0`, so counting them would read
 * as a perfectly on-time arrival that was never actually observed.
 */
export const NO_DELAY_SOURCE = "AT_GTFSRT_NO_DELAY";

/**
 * Slack for clock drift between AT's feed and this server before a reading counts
 * as timed in the future. A minute is well under the gap between two stops.
 */
const PREDICTION_TOLERANCE_MS = 60_000;

/**
 * Whether a stop time update is a prediction rather than an arrival: timed after
 * the poll that read it, or after the trip update's own timestamp. AT seeds every
 * train trip that has not left with one update for its first stop, delay 0 at the
 * timetabled minute, issued hours earlier, and never revisits that stop once the
 * train is moving. The poll test alone lets that placeholder through once its
 * minute passes with the train still standing; the timestamp test catches it
 * then, since a real reading is always issued after the time it reports (a 10
 * minute sample on 3 Dec 2026: 14 placeholders issued ~13 h early, 23 real delay-0
 * readings all issued after).
 * @param timeSec - The update's arrival (or departure) time, epoch seconds.
 * @param pollMs - When the poll ran, epoch millis.
 * @param issuedSec - The trip update's timestamp, epoch seconds, when AT sent one.
 * @returns True when the update is ahead of the poll or of its own issue time.
 */
export function isPrediction(timeSec: number, pollMs: number, issuedSec?: number): boolean {
  const atMs = timeSec * 1000;
  if (atMs > pollMs + PREDICTION_TOLERANCE_MS) return true;
  return issuedSec !== undefined && atMs > issuedSec * 1000 + PREDICTION_TOLERANCE_MS;
}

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
 *
 * A trip's departure from its first stop is not an arrival, and a bus held at
 * its terminus to leave on the minute reads on time far more often than at any
 * stop after (93% against 60% across 4 Dec 2026), so it stays out of every
 * share and average. A read that judges the run itself rather than its stops -
 * the trip timeline, the departure half of the trip measures, a run's served
 * stops - asks for it back with `departures`.
 * @param classified - Whether every day in the window has been through the ghost pass.
 * @param options - What else to keep.
 * @param options.departures - Keep first-stop departures (see {@link DEPARTURE_FIELD}).
 * @returns The `$match` fragment.
 */
export function realDeviationMatchFor(
  classified: boolean,
  { departures = false }: { departures?: boolean } = {},
): Prisma.InputJsonObject {
  return {
    ghost: { $ne: true },
    source: { $ne: NO_DELAY_SOURCE },
    ...(departures ? {} : { [DEPARTURE_FIELD]: { $ne: true } }),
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
      { $ne: [`$${DEPARTURE_FIELD}`, true] },
      ...(classified
        ? []
        : [
            { $gte: ["$deviationSec", -UNCLASSIFIED_LIMIT_SEC] },
            { $lte: ["$deviationSec", UNCLASSIFIED_LIMIT_SEC] },
          ]),
    ],
  };
}
