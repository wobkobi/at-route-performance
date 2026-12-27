// src/lib/data/vehicle-rank.ts
// Per-vehicle work over a window, for the hardest-worked vehicles board.
import { cachedForDay, scheduledAtWindow } from "@/lib/data/cache";
import { aggregateRows } from "@/lib/data/raw";
import { getRouteModeMap } from "@/lib/data/routes";
import { promoteScan, type ScanPriority, withScanSlot } from "@/lib/data/scan-gate";
import { type ShameFilter, worstStopRouteIds } from "@/lib/data/shame-filter";
import { prisma } from "@/lib/db";
import {
  realDeviationMatchFor,
  scoreLastStopStage,
  unclassifiedRunLevelStages,
} from "@/lib/deviation";
import type { MapStop } from "@/lib/route/view";
import {
  type DateRange,
  nzServiceDayRange,
  nzServiceDayString,
  serviceDatesInRange,
} from "@/lib/time/service-day";
import { type CountedDay, summariseDay, type TripSpan } from "@/lib/vehicle/concurrency";
import type { VehicleRunRow } from "@/lib/vehicle/detail";
import { mergeVehicleDays, type VehicleDayRow, type VehicleTotal } from "@/lib/vehicle/rank";

/** A vehicle's row straight from the pipeline, before its mode is looked up. */
type RawVehicleDay = Omit<VehicleDayRow, "m">;

/**
 * One service day's work per vehicle. Two groups: the first folds each run to
 * its first and last recorded arrival, so time in service counts only the time
 * spent on runs and not a midday layover between peaks; the second sums those
 * runs per vehicle. Cached per day, so a week or month merges cached days.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param filter - Mode/school filters, as the boards take them.
 * @param filter.mode - Restrict to this mode; null for every mode.
 * @param filter.schools - Which school services count (default leave them out).
 * @param revalidate - TTL for the live day, in seconds.
 * @returns One row per vehicle.
 */
function cachedVehicleWorkOfDay(
  date: string,
  { mode = null, schools = "exclude" }: ShameFilter,
  revalidate: number,
): Promise<VehicleDayRow[]> {
  return cachedForDay(
    async (classified) => {
      const routeIds = await worstStopRouteIds(mode, schools);
      // Feed ids are all digits, the same rule as the home page's vehicle counts.
      const match: Record<string, unknown> = {
        scheduledAt: scheduledAtWindow(nzServiceDayRange(date)),
        ...realDeviationMatchFor(classified, { departures: true }),
        vehicleId: { $regex: "^[0-9]+$" },
      };
      if (routeIds) match.routeId = { $in: routeIds };
      const [res, modeOf] = await Promise.all([
        aggregateRows<RawVehicleDay>("ArrivalEvent", [
          { $match: match },
          ...unclassifiedRunLevelStages(classified, ["vehicleId", "actualAt"]),
          scoreLastStopStage(),
          {
            $group: {
              _id: { v: "$vehicleId", t: "$tripId" },
              route: { $first: "$routeId" },
              first: { $min: "$actualAt" },
              last: { $max: "$actualAt" },
              e: { $sum: 1 },
              a: { $sum: { $abs: "$deviationSec" } },
            },
          },
          {
            $group: {
              _id: "$_id.v",
              r: { $sum: 1 },
              ms: { $sum: { $subtract: ["$last", "$first"] } },
              e: { $sum: "$e" },
              a: { $sum: "$a" },
              routes: { $addToSet: "$route" },
            },
          },
          {
            $project: {
              _id: 0,
              v: "$_id",
              r: 1,
              s: { $round: [{ $divide: ["$ms", 1000] }, 0] },
              e: 1,
              a: 1,
              routes: 1,
            },
          },
        ]),
        getRouteModeMap(),
      ]);
      const rows: VehicleDayRow[] = [];
      for (const raw of res) {
        const m = raw.routes.map((id) => modeOf.get(id)).find(Boolean);
        if (m) rows.push({ ...raw, m });
      }
      return rows;
    },
    ["vehicle-work-of-day-v2", date, mode ?? "all", schools],
    date,
    revalidate,
  );
}

/**
 * Every vehicle's work over the window, under the mode and school filters,
 * unordered. Days after today are skipped, since they have no arrivals yet.
 * @param range - One service day, a week or a month.
 * @param filter - Mode/school filters.
 * @param revalidate - TTL for the live day, in seconds.
 * @returns One total per vehicle.
 */
export async function getVehicleWork(
  range: DateRange,
  filter: ShameFilter,
  revalidate: number,
): Promise<VehicleTotal[]> {
  const days = await getVehicleWorkByDay(range, filter, revalidate);
  return mergeVehicleDays(days.map((d) => d.rows));
}

/**
 * Every vehicle's work, kept apart by service day, for a vehicle page's
 * day-by-day table. Reads the same cached days as {@link getVehicleWork}.
 * @param range - One service day, a week or a month.
 * @param filter - Mode/school filters.
 * @param revalidate - TTL for the live day, in seconds.
 * @returns Each day up to today, oldest first, with its rows.
 */
export async function getVehicleWorkByDay(
  range: DateRange,
  filter: ShameFilter,
  revalidate: number,
): Promise<{ date: string; rows: VehicleDayRow[] }[]> {
  const today = nzServiceDayString();
  const days = serviceDatesInRange(range).filter((d) => d <= today);
  const rows = await Promise.all(days.map((d) => cachedVehicleWorkOfDay(d, filter, revalidate)));
  return days.map((date, i) => ({ date, rows: rows[i] ?? [] }));
}

/**
 * How busy one service day was: vehicles, trips and how many were out at once, hour by
 * hour. It reads the same arrivals as {@link getVehicleWork}, so the two count the same
 * vehicles. Until the nightly pass has checked a day, `getVehicleCounts` can count a few more,
 * since it keeps vehicles whose only readings sit far off their run. This read keeps its own
 * scan and entry: a change to that read's callback would drop every past day it has cached.
 * Only the folded day is cached, not its thousands of trips. A stale entry is served while a
 * new one is read, so today's count can be hours old: judge it by its own `asOf`, not the clock.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param filter - Mode/school filters, as the boards take them.
 * @param filter.mode - Restrict to this mode; null for every mode.
 * @param filter.schools - Which school services count (default leave them out).
 * @param revalidate - TTL for the live day, in seconds.
 * @param priority - The scan's queue when every slot is busy: front for a day the page shows.
 * @returns The day's activity.
 */
export function getDayBusyness(
  date: string,
  { mode = null, schools = "exclude" }: ShameFilter,
  revalidate: number,
  priority: ScanPriority = "front",
): Promise<CountedDay> {
  const key = ["day-activity-v3", date, mode ?? "all", schools];
  const flatKey = key.join(":");
  // The ranking may already have queued this day's scan at the back.
  if (priority === "front") promoteScan(flatKey);
  return cachedForDay(
    async (classified) => {
      const range = nzServiceDayRange(date);
      const [routeIds, modeOf] = await Promise.all([
        worstStopRouteIds(mode, schools),
        getRouteModeMap(),
      ]);
      const asOf = Date.now();
      const match: Record<string, unknown> = {
        scheduledAt: scheduledAtWindow(range),
        ...realDeviationMatchFor(classified, { departures: true }),
        vehicleId: { $regex: "^[0-9]+$" },
      };
      if (routeIds) match.routeId = { $in: routeIds };
      /**
       * An instant as whole minutes from the day's start. A run ahead of its timetable can
       * reach its first stop before 4am, so the minute is held at zero.
       * @param field - The instant's field path.
       * @returns The expression.
       */
      const minuteOf = (field: string): object => ({
        $max: [
          0,
          {
            $floor: {
              $divide: [{ $subtract: [field, { $date: range.start.toISOString() }] }, 60_000],
            },
          },
        ],
      });
      const spans = await withScanSlot(flatKey, priority, () =>
        aggregateRows<TripSpan>("ArrivalEvent", [
          { $match: match },
          ...unclassifiedRunLevelStages(classified, ["vehicleId", "actualAt"]),
          {
            $group: {
              _id: { v: "$vehicleId", t: "$tripId" },
              r: { $first: "$routeId" },
              first: { $min: "$actualAt" },
              last: { $max: "$actualAt" },
            },
          },
          {
            $project: {
              _id: 0,
              v: "$_id.v",
              t: "$_id.t",
              r: 1,
              s: minuteOf("$first"),
              e: minuteOf("$last"),
            },
          },
        ]),
      );
      const dayMinutes = Math.round((range.end.getTime() - range.start.getTime()) / 60_000);
      return { ...summariseDay(spans, modeOf, dayMinutes), asOf };
    },
    key,
    date,
    revalidate,
  );
}

/**
 * One vehicle's runs on one service day, earliest first. Scans the day's
 * arrivals by their scheduled time, as the board does; cached per vehicle and
 * day, so only the first view of a vehicle's day pays for it.
 * @param vehicleId - Feed vehicle id.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param revalidate - TTL for the live day, in seconds.
 * @returns One row per run.
 */
export function getVehicleRunsOfDay(
  vehicleId: string,
  date: string,
  revalidate: number,
): Promise<VehicleRunRow[]> {
  return cachedForDay(
    async (classified) => {
      const res = await aggregateRows<VehicleRunRow>(
        "ArrivalEvent",
        [
          {
            $match: {
              scheduledAt: scheduledAtWindow(nzServiceDayRange(date)),
              ...realDeviationMatchFor(classified, { departures: true }),
              vehicleId,
            },
          },
          scoreLastStopStage(),
          {
            $group: {
              _id: "$tripId",
              routeId: { $first: "$routeId" },
              start: { $min: "$scheduledAt" },
              first: { $min: "$actualAt" },
              last: { $max: "$actualAt" },
              e: { $sum: 1 },
              dev: { $sum: "$deviationSec" },
              abs: { $sum: { $abs: "$deviationSec" } },
              cars: { $max: "$cars" },
            },
          },
          // Epoch ms rather than dates, so the rows cache as plain JSON.
          {
            $project: {
              _id: 0,
              tripId: "$_id",
              routeId: 1,
              startMs: { $toLong: "$start" },
              firstMs: { $toLong: "$first" },
              lastMs: { $toLong: "$last" },
              e: 1,
              dev: 1,
              abs: 1,
              cars: { $ifNull: ["$cars", null] },
            },
          },
          { $sort: { startMs: 1 } },
        ],
        1_000,
      );
      // A $toLong result can come back as extended JSON on some drivers.
      return res.map((r) => ({
        ...r,
        startMs: Number(r.startMs),
        firstMs: Number(r.firstMs),
        lastMs: Number(r.lastMs),
      }));
    },
    ["vehicle-runs-of-day", vehicleId, date],
    date,
    revalidate,
  );
}

/** A stop a vehicle called at, as its day map draws it. */
/** Where a vehicle ran on one service day. */
export interface VehicleDayMap {
  /** Every stop it called at, with how late it was there on average. */
  stops: MapStop[];
  /** One road path per distinct shape its runs followed, as `[lat, lon]` pairs. */
  lines: Array<Array<[number, number]>>;
}

/**
 * Where a vehicle ran on one service day: the road path of each run and every
 * stop it called at. Paths come from the stored shapes through the trip
 * metadata, in two reads, rather than one AT trip lookup per run; a run
 * repeated through the day shares its shape, so it draws once. Cached per
 * vehicle and day, like {@link getVehicleRunsOfDay}.
 * @param vehicleId - Feed vehicle id.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param revalidate - TTL for the live day, in seconds.
 * @returns The stops and paths; both empty when it ran nothing that day.
 */
export function getVehicleDayMap(
  vehicleId: string,
  date: string,
  revalidate: number,
): Promise<VehicleDayMap> {
  return cachedForDay(
    async (classified) => {
      const rows = await aggregateRows<Omit<MapStop, "on_time_pct"> & { trips: string[] }>(
        "ArrivalEvent",
        [
          {
            $match: {
              scheduledAt: scheduledAtWindow(nzServiceDayRange(date)),
              ...realDeviationMatchFor(classified, { departures: true }),
              vehicleId,
            },
          },
          scoreLastStopStage(),
          {
            $group: {
              _id: "$stopId",
              dev: { $avg: "$deviationSec" },
              trips: { $addToSet: "$tripId" },
            },
          },
          { $lookup: { from: "Stop", localField: "_id", foreignField: "_id", as: "stop" } },
          { $unwind: "$stop" },
          {
            $project: {
              _id: 0,
              stop_id: "$_id",
              name: "$stop.name",
              lat: "$stop.lat",
              lon: "$stop.lon",
              avg_delay_sec: { $round: ["$dev", 0] },
              trips: 1,
            },
          },
        ],
        10_000,
      );
      const tripIds = [...new Set(rows.flatMap((r) => r.trips))];
      const metas =
        tripIds.length > 0
          ? await prisma.tripMeta.findMany({
              where: { id: { in: tripIds } },
              select: { shapeId: true },
            })
          : [];
      const shapeIds = [...new Set(metas.map((m) => m.shapeId).filter((s): s is string => !!s))];
      const shapes =
        shapeIds.length > 0
          ? await prisma.shape.findMany({
              where: { id: { in: shapeIds } },
              select: { points: true },
            })
          : [];
      // Shapes are stored `[lon, lat]` (GeoJSON order); a map wants `[lat, lon]`.
      const lines = shapes
        .map((s) => s.points as unknown as [number, number][] | null)
        .filter((p): p is [number, number][] => Array.isArray(p) && p.length >= 2)
        .map((p) => p.map(([lon, lat]): [number, number] => [lat, lon]));
      return {
        stops: rows.map((r) => ({
          stop_id: r.stop_id,
          name: r.name,
          lat: r.lat,
          lon: r.lon,
          avg_delay_sec: r.avg_delay_sec,
          on_time_pct: null,
        })),
        lines,
      };
    },
    ["vehicle-day-map", vehicleId, date],
    date,
    revalidate,
  );
}
