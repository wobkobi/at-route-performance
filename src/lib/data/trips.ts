// src/lib/data/trips.ts
// Runs of a route: the day's worst trips board, one trip's timeline and its schedule.
import { cachedForRange, scheduledAtWindow } from "@/lib/data/cache";
import { aggregateRows, dateWindow, toIso } from "@/lib/data/raw";
import { DAY_REVALIDATE, LIVE_DAY_REVALIDATE, SIX_HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { routeIdsForSlug } from "@/lib/data/routes";
import { readStoredTrip } from "@/lib/data/timetable";
import { prisma, readFallback } from "@/lib/db";
import {
  isGhostDeviation,
  ownedLevelBests,
  realDeviationExprFor,
  realDeviationMatchFor,
  runLevelFromBests,
  runOwner,
  scoreLastStopStage,
} from "@/lib/deviation";
import { AtHttpError, fetchAll, getJson } from "@/lib/feed/at-static";
import { sharedInFlight, unstable_cache } from "@/lib/mem-cache";
import {
  type StationRow,
  stationId,
  stationName,
  stationPartsOf,
  stationProjection,
} from "@/lib/stop/station";
import {
  type DateRange,
  NZ_TZ,
  nzServiceDayRange,
  nzServiceDayString,
  padScanRange,
  serviceDatesInRange,
} from "@/lib/time/service-day";
import { callIndexOf } from "@/lib/trip/calls";
import type { PerTripStat, TripStop, TripTimeline } from "@/types/api";

/** Parameters for {@link getRouteTripStats}. */
export interface RouteTripStatsParams {
  routeId: string;
  range: DateRange;
  limit?: number;
  /** How to order the runs (default "off" = most off-schedule). */
  sort?: TripSort;
}

/** Ordering for {@link getRouteTripStats}. */
export type TripSort = "off" | "late" | "early" | "departure";

/**
 * Mongo `$sort` stage for each trip ordering. Every one carries the same
 * tie-break, because a `$limit` follows: without a total order, two runs on the
 * same average do not merely swap places between requests, they decide which of
 * them is on the board at all. `_id` is the trip id, so the break is stable.
 */
const TRIP_SORTS: Record<TripSort, Record<string, 1 | -1>> = {
  off: { avg_abs_delay_sec: -1, scheduled_start: 1, _id: 1 },
  late: { avg_delay_sec: -1, scheduled_start: 1, _id: 1 },
  early: { avg_delay_sec: 1, scheduled_start: 1, _id: 1 },
  departure: { scheduled_start: 1, _id: 1 },
};

/**
 * Read a trip ordering from the URL (`?tsort`).
 * @param raw - The param's value.
 * @returns The ordering, or "off" (the board's default) when missing or unknown.
 */
export function parseTripSort(raw: string | undefined): TripSort {
  return raw !== undefined && Object.hasOwn(TRIP_SORTS, raw) ? (raw as TripSort) : "off";
}

/** Raw worst-trips row before the `scheduled_start` date is normalised. */
interface WorstTripRaw extends Omit<PerTripStat, "scheduled_start"> {
  scheduled_start: { $date: string } | string;
}

/**
 * List each run (trip) of a route on a day, ordered by `sort` (default most
 * off-schedule by average absolute deviation). The signed average is kept so the
 * board can still show late/early direction. Cached briefly.
 * @param p - Route, day window, on-time threshold, optional row limit and sort.
 * @returns Per-trip rows ordered by `sort` (up to `limit`, default 50).
 */
export async function getRouteTripStats(p: RouteTripStatsParams): Promise<PerTripStat[]> {
  const limit = p.limit ?? 50;
  const sort = p.sort ?? "off";
  return cachedForRange(
    async (classified) => {
      const routeIds = await routeIdsForSlug(p.routeId);
      const real = realDeviationExprFor(classified);
      const res = await aggregateRows<WorstTripRaw>("ArrivalEvent", [
        {
          $match: {
            routeId: { $in: routeIds },
            // The run's stamped day over a padded scan, as the shame boards
            // read it: a run crossing 4am stays one row on its own day
            // rather than lending its tail to the next day as another run.
            scheduledAt: scheduledAtWindow(padScanRange(p.range)),
            serviceDate: { $in: serviceDatesInRange(p.range) },
            // No deviation filter here: every trip that had any event is
            // counted so the total reflects real runs, not just those within
            // the noise-free window.
          },
        },
        scoreLastStopStage(),
        // Sort by time first so $first/$last within the group give the
        // chronological first/last stop, not an arbitrary document order.
        { $sort: { tripId: 1, scheduledAt: 1 } },
        {
          $group: {
            _id: "$tripId",
            scheduled_start: { $min: "$scheduledAt" },
            first_stop_id: { $first: "$stopId" },
            // Real readings only: a ghost re-report contributes null to each
            // list and is dropped below, so the stop count, the vehicle and
            // the stats all describe the run itself. A ghost comes from a
            // different vehicle, so its id would name the wrong bus, and it
            // repeats a stop the run already served, so counting rows would
            // overstate the stops.
            _delays: { $push: { $cond: [real, "$deviationSec", null] } },
            _stops: { $addToSet: { $cond: [real, "$stopId", null] } },
            _vehicles: { $push: { $cond: [real, { $ifNull: ["$vehicleId", null] }, null] } },
            // The longest consist seen: a reading taken while a coupled
            // unit's GPS had dropped out would otherwise read short.
            cars: { $max: { $cond: [real, "$cars", null] } },
          },
        },
        {
          $addFields: {
            _ok: { $filter: { input: "$_delays", as: "d", cond: { $ne: ["$$d", null] } } },
            stops: {
              $size: { $filter: { input: "$_stops", as: "s", cond: { $ne: ["$$s", null] } } },
            },
            // The chronologically first real reading names the vehicle.
            vehicle_id: {
              $first: {
                $filter: { input: "$_vehicles", as: "v", cond: { $ne: ["$$v", null] } },
              },
            },
          },
        },
        // A whole-ghost run builds an empty _ok, so it would reach $limit
        // with a null average, sort last and still occupy a row and the
        // Trips count on the route page. Drop it before the same-minute
        // collapse, so it cannot win a collapse group either.
        { $match: { $expr: { $gt: [{ $size: "$_ok" }, 0] } } },
        {
          $addFields: {
            avg_delay_sec: { $avg: "$_ok" },
            avg_abs_delay_sec: {
              $avg: { $map: { input: "$_ok", as: "d", in: { $abs: "$$d" } } },
            },
            worst_delay_sec: { $max: "$_ok" },
          },
        },
        // AT issues several trip_ids for one physical run, so collapse runs that
        // share the same Auckland-local start minute and stop count into one
        // (keeping the most off-schedule). Done before the metric sort + limit so
        // the board and the Trips count reflect real runs.
        {
          $addFields: {
            _minute: {
              $dateToString: {
                date: "$scheduled_start",
                format: "%Y-%m-%dT%H:%M",
                timezone: NZ_TZ,
              },
            },
          },
        },
        { $sort: { _minute: 1, stops: -1, avg_abs_delay_sec: -1 } },
        { $group: { _id: { m: "$_minute", s: "$stops" }, doc: { $first: "$$ROOT" } } },
        { $replaceRoot: { newRoot: "$doc" } },
        { $lookup: { from: "tripMeta", localField: "_id", foreignField: "_id", as: "meta" } },
        { $unwind: { path: "$meta", preserveNullAndEmptyArrays: true } },
        { $sort: TRIP_SORTS[sort] },
        { $limit: limit },
        {
          $project: {
            _id: 0,
            trip_id: { $toString: "$_id" },
            vehicle_id: 1,
            cars: { $ifNull: ["$cars", null] },
            scheduled_start: 1,
            stops: 1,
            avg_delay_sec: { $round: ["$avg_delay_sec", 1] },
            avg_abs_delay_sec: { $round: ["$avg_abs_delay_sec", 1] },
            worst_delay_sec: 1,
            headsign: { $ifNull: ["$meta.headsign", null] },
            direction_id: { $ifNull: ["$meta.directionId", null] },
            first_stop_id: 1,
          },
        },
      ]);
      return res.map((t) => ({
        ...t,
        scheduled_start: toIso(t.scheduled_start),
      }));
    },
    [
      "worst-trips-v2",
      p.routeId,
      p.range.start.toISOString(),
      p.range.end.toISOString(),
      String(limit),
      sort,
    ],
    p.range,
    LIVE_DAY_REVALIDATE,
  );
}

/** Raw trip-timeline stop row before the `scheduled_at` date is normalised. */
interface TripStopRaw extends Omit<TripStop, "scheduled_at">, StationRow {
  scheduled_at: { $date: string } | string;
  vehicle_id: string | null;
}

/**
 * The service-day window of a trip's most recent run, so an undated timeline
 * request still resolves to a single run. Read from the stamped service date,
 * so a run that crosses 4am is filed under the day it started rather than the
 * day its last reading fell in; the latest reading stands in only when no row
 * carries a stamp.
 * @param tripId - The trip to scope.
 * @returns The latest run's service-day window, or null when the trip has no events.
 */
export async function getLatestTripDay(tripId: string): Promise<DateRange | null> {
  // Cache the service date string; reconstruct DateRange outside to avoid Date serialisation issues.
  const date = await unstable_cache(
    async () => {
      const res = await aggregateRows<{ day?: string | null; max?: { $date: string } | string }>(
        "ArrivalEvent",
        [
          { $match: { tripId } },
          // `$max` skips nulls, and `YYYY-MM-DD` strings sort as dates.
          {
            $group: {
              _id: null,
              day: { $max: "$serviceDate" },
              max: { $max: "$scheduledAt" },
            },
          },
        ],
        1,
      );
      const row = res[0];
      if (row?.day) return row.day;
      return row?.max ? nzServiceDayString(new Date(toIso(row.max))) : null;
    },
    ["latest-trip-day-v2", tripId],
    { revalidate: SIX_HOUR_REVALIDATE },
  )();
  return date ? nzServiceDayRange(date) : null;
}

/**
 * A single trip run's stop-by-stop scheduled-vs-actual timeline, in stop order. A GTFS `tripId`
 * repeats every service day, so events are scoped to one day (the supplied `range`, or the trip's
 * latest) or different days' runs interleave. Events for the same call at a stop are collapsed.
 * Cached briefly.
 * @param tripId - The trip (run) to resolve.
 * @param routeId - The owning route (for the header).
 * @param range - The run's Auckland-local day window; defaults to its latest day.
 * @returns The route header, vehicle, and ordered stops.
 */
export async function getTripTimeline(
  tripId: string,
  routeId: string,
  range?: DateRange,
): Promise<TripTimeline> {
  // Read outside the cached call, whose own nested reads skip the cache.
  const [day, scheduled] = await Promise.all([
    range ?? getLatestTripDay(tripId),
    getTripScheduledStops(tripId).catch(readFallback<ScheduledStop[]>("timeline-schedule", [])),
  ]);
  return cachedForRange(
    async (classified) => {
      const routeIds = await routeIdsForSlug(routeId);
      const route = await prisma.route.findUnique({
        where: { id: routeIds[0] },
        select: { shortName: true, longName: true, mode: true, colour: true },
      });

      const match: Record<string, unknown> = {
        tripId,
        ...realDeviationMatchFor(classified, { departures: true }),
      };
      if (day) {
        // Padded past 4am so a night run keeps its tail, and held to the run's
        // stamped day so the next day's run of the same trip id stays out. Not
        // clipped to now: a running trip's predicted stops belong on its timeline.
        match.scheduledAt = dateWindow({ start: day.start, end: padScanRange(day).end });
        match.serviceDate = nzServiceDayString(day.start);
      }

      const res = await aggregateRows<TripStopRaw>("ArrivalEvent", [
        { $match: match },
        { $sort: { scheduledAt: 1 as const } },
        { $lookup: { from: "Stop", localField: "stopId", foreignField: "_id", as: "stop" } },
        { $unwind: "$stop" },
        {
          $project: {
            _id: 0,
            stop_id: { $toString: "$stopId" },
            name: "$stop.name",
            lat: "$stop.lat",
            lon: "$stop.lon",
            scheduled_at: "$scheduledAt",
            deviation_sec: "$deviationSec",
            // Raw deviation stays for display; summaries score it with `scoredDeviation`.
            last_stop: { $ifNull: ["$lastStop", false] },
            vehicle_id: "$vehicleId",
            ...stationProjection,
          },
        },
      ]);

      // AT re-reports a trip_id against a later vehicle cycle, so a stop can carry
      // both its real arrival and a "ghost" reading ~1h off - and the ghosts can
      // even outnumber the real events. Collapse each call at a station (and its
      // platforms; a loop calls at one twice) to the event nearest its own schedule
      // (the real run), then drop anything
      // sitting a vehicle cycle off the run's own level rather than showing it
      // wildly late. Same rule the nightly pass applies (see lib/deviation.ts),
      // reapplied here because a timeline can be read before that pass has run,
      // the level taken from the run owner's bests as there (see runOwner).
      const callOf = callIndexOf(scheduled, day?.start ?? null);
      const bestByCall = new Map<string, TripStopRaw>();
      for (const r of res) {
        const id = stationId(r.stop_id, r.name, stationPartsOf(r));
        const call = callOf({ stop_id: id, scheduled_at: toIso(r.scheduled_at) });
        const key = `${id}|${call ?? ""}`;
        const cur = bestByCall.get(key);
        if (!cur || Math.abs(r.deviation_sec) < Math.abs(cur.deviation_sec)) bestByCall.set(key, r);
      }
      const chosen = [...bestByCall.values()].sort(
        (a, b) => +new Date(toIso(a.scheduled_at)) - +new Date(toIso(b.scheduled_at)),
      );
      const bests = chosen.map((r) => ({ deviationSec: r.deviation_sec, vehicleId: r.vehicle_id }));
      const runLevel = runLevelFromBests(ownedLevelBests(bests, runOwner(bests))) ?? 0;

      const stops: TripStop[] = [];
      for (const r of chosen) {
        if (isGhostDeviation(r.deviation_sec, runLevel)) continue;
        stops.push({
          stop_id: stationId(r.stop_id, r.name, stationPartsOf(r)),
          name: stationName(r.name, stationPartsOf(r)),
          lat: r.lat,
          lon: r.lon,
          scheduled_at: toIso(r.scheduled_at),
          deviation_sec: r.deviation_sec,
          last_stop: r.last_stop,
        });
      }
      return {
        trip_id: tripId,
        route: route
          ? {
              shortName: route.shortName,
              longName: route.longName,
              mode: route.mode,
              colour: route.colour,
            }
          : null,
        vehicle_id: res.find((r) => r.vehicle_id)?.vehicle_id ?? null,
        stops,
      };
    },
    // Keyed on having the schedule, so a timeline built during an AT outage is not
    // kept for a finished day once the schedule can be read.
    [
      "trip-timeline-v7",
      tripId,
      routeId,
      day?.start.toISOString() ?? "all",
      scheduled.length > 0 ? "calls" : "stops",
    ],
    // The "all" variant follows the trip's latest day and stays short-lived.
    day ?? null,
    LIVE_DAY_REVALIDATE,
  );
}

/** One stop in a trip's GTFS scheduled stop sequence. */
export interface ScheduledStop {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  stop_sequence: number;
  /** GTFS departure time "HH:MM:SS"; hours may exceed 23 for post-midnight trips. */
  departure_time: string | null;
}

/**
 * Scheduled stop sequence for a trip, from the stored timetable or, for a trip it
 * does not hold (a school route, or one since retired), from AT. Joined with stop
 * names and coordinates from the database. Cached for a day - the schedule
 * does not change during a trip's service day. An AT failure throws out of the
 * cache rather than storing an empty schedule for the day; the trip page treats
 * it as no schedule for that request only.
 * @param tripId - AT GTFS trip id.
 * @returns Stops ordered by stop_sequence with display names and coordinates.
 */
export async function getTripScheduledStops(tripId: string): Promise<ScheduledStop[]> {
  interface RawStopTime {
    stop_id: string;
    stop_sequence: number;
    departure_time?: string | null;
  }
  // Shared while running: a trip page's timeline and line both ask for it at once.
  return sharedInFlight(`trip-scheduled-stops:${tripId}`, () =>
    unstable_cache(
      async () => {
        const stored = await readStoredTrip(tripId);
        const stoptimes: RawStopTime[] = stored
          ? stored.map((c, i) => ({
              stop_id: c.stopId,
              stop_sequence: i + 1,
              departure_time: c.departureTime,
            }))
          : await fetchAll<RawStopTime>(`/trips/${encodeURIComponent(tripId)}/stoptimes`);
        if (stoptimes.length === 0) return [];
        const ordered = stoptimes.slice().sort((a, b) => a.stop_sequence - b.stop_sequence);
        const stopIds = ordered.map((s) => s.stop_id);
        const stopDocs = await prisma.stop.findMany({
          where: { id: { in: stopIds } },
          select: {
            id: true,
            name: true,
            lat: true,
            lon: true,
            parentStation: true,
            platformCode: true,
          },
        });
        const stopById = new Map(stopDocs.map((s) => [s.id, s]));
        const out: ScheduledStop[] = [];
        for (const st of ordered) {
          const stop = stopById.get(st.stop_id);
          if (!stop) continue;
          out.push({
            stop_id: stationId(stop.id, stop.name, stop),
            name: stationName(stop.name, stop),
            lat: stop.lat,
            lon: stop.lon,
            stop_sequence: st.stop_sequence,
            departure_time: st.departure_time ?? null,
          });
        }
        return out;
      },
      ["trip-scheduled-stops-v2", tripId],
      { revalidate: DAY_REVALIDATE },
    )(),
  );
}

/**
 * A trip's GTFS headsign, as the ingest stored it in TripMeta. Cached for a day
 * like the schedule; a trip the ingest never saw has none.
 * @param tripId - AT GTFS trip id.
 * @returns The headsign, or null when it is not known.
 */
export async function getTripHeadsign(tripId: string): Promise<string | null> {
  return unstable_cache(
    async () => {
      const meta = await prisma.tripMeta.findUnique({
        where: { id: tripId },
        select: { headsign: true },
      });
      return meta?.headsign ?? null;
    },
    ["trip-headsign", tripId],
    { revalidate: DAY_REVALIDATE },
  )();
}

/**
 * A trip's GTFS `shape_id` from AT, for a trip the nightly sync has not stored one for.
 * @param tripId - AT GTFS trip id.
 * @returns The shape id, or null when AT has none or no longer publishes the trip.
 */
async function askForShapeId(tripId: string): Promise<string | null> {
  const trip = await getJson<{ shape_id?: string | null }>(
    `/trips/${encodeURIComponent(tripId)}`,
  ).catch((err: unknown) => {
    if (err instanceof AtHttpError && err.status === 404) return null;
    throw err;
  });
  // A single-resource JSON:API response carries one object in `data`, not a list.
  const data = trip?.data as unknown as { attributes?: { shape_id?: string | null } } | null;
  return data?.attributes?.shape_id ?? null;
}

/**
 * The road path one trip drives, as `[lat, lon]` pairs for the map, from the trip's GTFS `shape_id`
 * (stored simplified, in `[lon, lat]` order). Cached for a day. A trip AT no longer publishes or a
 * shape not yet stored resolves to an empty path, so the caller can join the stops instead; any
 * other AT failure throws out of the cache, as {@link getTripScheduledStops} does, so an outage is
 * not pinned for the day.
 * @param tripId - AT GTFS trip id.
 * @returns The trip's road path, or an empty array when it cannot be resolved.
 */
export async function getTripShape(tripId: string): Promise<Array<[number, number]>> {
  return unstable_cache(
    async () => {
      const meta = await prisma.tripMeta.findUnique({
        where: { id: tripId },
        select: { shapeId: true },
      });
      const shapeId = meta?.shapeId ?? (await askForShapeId(tripId));
      if (!shapeId) return [];
      const shape = await prisma.shape.findUnique({
        where: { id: shapeId },
        select: { points: true },
      });
      const points = (shape?.points ?? []) as unknown as [number, number][];
      return points.map(([lon, lat]): [number, number] => [lat, lon]);
    },
    ["trip-shape", tripId],
    { revalidate: DAY_REVALIDATE },
  )();
}
