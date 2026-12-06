// A route's per-stop arrival sums split by the direction, shape and headsign of each run, for the
// route diagram's two figure columns and its version chips. ArrivalEvent carries none of those,
// so each reading is joined to its run's TripMeta row. Folded into figures by
// lib/strip/stop-split.ts. Arrivals timed at a stop while it was closed that way are left out
// (rule 26): the feed keeps timing buses past closed stops. A pier or platform the pattern never
// named is folded onto its parent station, as the route's stop table folds it.
import { cachedForRange, scheduledAtWindow } from "@/lib/data/cache";
import { aggregateRows } from "@/lib/data/raw";
import { LIVE_DAY_REVALIDATE } from "@/lib/data/revalidate";
import { closedArrivalsStages, platformCanonMap } from "@/lib/data/route-closures";
import { routeIdsForSlug } from "@/lib/data/routes";
import { realDeviationMatchFor, scoreLastStopStage } from "@/lib/deviation";
import { onTimeSingleModeSum } from "@/lib/on-time";
import type { StopSplitRow } from "@/lib/strip/stop-split";
import type { DateRange } from "@/lib/time/service-day";

/**
 * Run the split aggregation for one route over one window. The join runs per reading, so this
 * stays a single-route query: about 0.1s for a route-day of 3,000 arrivals, against 17ms for
 * the unsplit per-stop group.
 * @param slug - Route slug; every version's route id is read.
 * @param range - The window.
 * @param mode - The route's mode, for its on-time window.
 * @param classified - Whether every day in the window has been through the ghost pass.
 * @param rawToCanon - Raw stop id > the station the diagram draws it as, so a closed station
 *   drops every platform's arrivals.
 * @returns One row per stop, direction, shape and headsign.
 */
async function queryRouteStopSplit(
  slug: string,
  range: DateRange,
  mode: string,
  classified: boolean,
  rawToCanon: ReadonlyMap<string, string>,
): Promise<StopSplitRow[]> {
  const routeIds = await routeIdsForSlug(slug);
  const closed = await closedArrivalsStages(routeIds, range, rawToCanon);
  const result = await aggregateRows<StopSplitRow>("ArrivalEvent", [
    {
      $match: {
        routeId: { $in: routeIds },
        scheduledAt: scheduledAtWindow(range),
        ...realDeviationMatchFor(classified),
      },
    },
    scoreLastStopStage(),
    {
      $lookup: {
        from: "tripMeta",
        localField: "tripId",
        foreignField: "_id",
        as: "meta",
        pipeline: [{ $project: { directionId: 1, shapeId: 1, headsign: 1 } }],
      },
    },
    { $set: { meta: { $first: "$meta" } } },
    // This pipeline already joins the run's direction above, so only the match itself is kept.
    ...closed.filter((stage) => "$match" in stage),
    {
      $group: {
        _id: {
          stop: "$stopId",
          dir: "$meta.directionId",
          shape: "$meta.shapeId",
          head: "$meta.headsign",
        },
        events: { $sum: 1 },
        dev_sum: { $sum: "$deviationSec" },
        on_time: onTimeSingleModeSum(mode),
      },
    },
    {
      $project: {
        _id: 0,
        stop_id: { $toString: "$_id.stop" },
        direction_id: { $ifNull: ["$_id.dir", null] },
        shape_id: { $ifNull: ["$_id.shape", null] },
        headsign: { $ifNull: ["$_id.head", null] },
        events: 1,
        dev_sum: 1,
        on_time: 1,
      },
    },
  ]);
  // The view knows only the platforms its pattern names: a ferry pattern on Pier 3 left Pier 4's
  // arrivals keyed by a stop the diagram never draws, so the terminal read "no arrivals".
  const unknown = result.map((r) => r.stop_id).filter((id) => !rawToCanon.has(id));
  if (unknown.length === 0) return result;
  const canon = await platformCanonMap(unknown);
  return result.map((r) => {
    const station = canon.get(r.stop_id);
    return station && station !== r.stop_id ? { ...r, stop_id: station } : r;
  });
}

/**
 * A route's per-stop sums split by run, cached like the route's other day figures: a finished
 * day holds for a week, today turns over with each ingest run.
 * @param slug - Route slug.
 * @param range - The window, one service day on the route page.
 * @param mode - The route's mode.
 * @param rawToCanon - Raw stop id > the station the diagram draws it as. Fixed per route, so it
 *   stays out of the key.
 * @returns The rows, for `splitStopFigures`.
 */
export function getRouteStopSplit(
  slug: string,
  range: DateRange,
  mode: string,
  rawToCanon: ReadonlyMap<string, string>,
): Promise<StopSplitRow[]> {
  return cachedForRange(
    (classified) => queryRouteStopSplit(slug, range, mode, classified, rawToCanon),
    ["route-stop-split-v3", slug, range.start.toISOString(), range.end.toISOString(), mode],
    range,
    LIVE_DAY_REVALIDATE,
  );
}
