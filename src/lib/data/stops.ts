// src/lib/data/stops.ts
// Stops and stations: station grouping, sibling stations and one stop's stats.
import { cachedForRange, rangeIsFinal, scheduledAtWindow } from "@/lib/data/cache";
import { aggregateRows } from "@/lib/data/raw";
import { DAY_REVALIDATE, HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { routeIdsForSlug } from "@/lib/data/routes";
import { serviceHourExpr } from "@/lib/data/service-hour";
import { prisma } from "@/lib/db";
import { realDeviationMatchFor, scoreLastStopStage } from "@/lib/deviation";
import { unstable_cache } from "@/lib/mem-cache";
import { lateSum, onTimePerEventSum } from "@/lib/on-time";
import { routeSlug } from "@/lib/route/slug";
import {
  STATION_PREFIX,
  type StationParts,
  isLegacyStationId,
  legacyStationId,
  platformLabelOf,
  stationId,
  stationNameOf,
} from "@/lib/stop/station";
import { type PlatformStats, platformBreakdown } from "@/lib/stop/station-platforms";
import {
  type StationPlace,
  type StationSiblings,
  siblingsByStation,
} from "@/lib/stop/station-siblings";
import {
  type DateRange,
  byServiceHour,
  padScanRange,
  serviceDatesInRange,
} from "@/lib/time/service-day";
import type { RouteRow, RouteSummary, StopHour, StopStats } from "@/types/api";

/**
 * The other parents AT publishes for the same place as this station, so the page can link them.
 * Auckland's interchanges are several parents that {@link stationId} keeps apart on purpose. The
 * whole parent map is derived under one cache key, since finding any one station's neighbours needs
 * every parent.
 * @param id - The canonical stop id from a link.
 * @returns The place and its other parents, or null for a stop with no siblings.
 */
export async function getStationSiblings(id: string): Promise<StationSiblings | null> {
  if (!id.startsWith(STATION_PREFIX)) return null;
  const places = await unstable_cache(
    async (): Promise<StationPlace[]> => {
      const rows = await prisma.stop.findMany({
        where: { parentStation: { not: null } },
        select: {
          id: true,
          name: true,
          lat: true,
          lon: true,
          parentStation: true,
          platformCode: true,
        },
      });
      const acc = new Map<
        string,
        { platforms: (StationParts & { name: string })[]; lat: number; lon: number }
      >();
      for (const r of rows) {
        const key = stationId(r.id, r.name, r);
        const held = acc.get(key);
        if (held) {
          held.platforms.push(r);
          held.lat += r.lat;
          held.lon += r.lon;
        } else {
          acc.set(key, { platforms: [r], lat: r.lat, lon: r.lon });
        }
      }
      // The parent's centre is the mean of its platforms, since AT publishes no
      // row for the parent itself to take a position from.
      return [...acc].map(([key, v]) => ({
        id: key,
        name: stationNameOf(v.platforms),
        lat: v.lat / v.platforms.length,
        lon: v.lon / v.platforms.length,
        platforms: v.platforms.length,
      }));
    },
    ["station-places-v1"],
    { revalidate: DAY_REVALIDATE },
  )();
  // Cheap enough to redo per request (144 parents, 25 of them sharing a place),
  // and it keeps the cached value the feed's own parents rather than a Map,
  // which would not survive the cache's serialisation.
  return siblingsByStation(places).get(id) ?? null;
}

/** A canonical stop resolved to its underlying platform ids + display position. */
/**
 * A stop's name and printed number, for a caller that needs to identify the stop without measuring it. The name
 * does not depend on the day, so this reads only the stop (the day-long entry the page already
 * warms), where {@link getStopStats} costs a day-scoped aggregation over every platform's arrivals
 * plus a `resolveShownDay` read.
 * @param id - The canonical stop id from a link (raw stop id or `station:` id).
 * @returns The stop's display name and number, or null when no such stop exists.
 */
export async function getStopIdentity(
  id: string,
): Promise<{ name: string; code: string | null } | null> {
  const group = await resolveStopGroup(id);
  return group === null ? null : { name: group.name, code: group.code };
}

interface StopGroup {
  /** Canonical id (a `station:` id for collapsed train platforms, else the stop id). */
  id: string;
  /** Underlying GTFS stop ids to match in the events (platforms of a station). */
  ids: string[];
  /**
   * The single id AT's schedule answers on: the parent id for a station, the
   * stop id otherwise. A parent returns every platform's departures in one
   * call, so a station page asks once rather than once per platform.
   */
  scheduleId: string;
  name: string;
  /** The number printed on the stop's sign; null for a station, whose platforms each have one. */
  code: string | null;
  lat: number;
  lon: number;
  /**
   * Each platform's id and AT's own label for it, for the per-platform
   * breakdown. Empty for a stop that is not a station: there is nothing to break
   * a single stop down into.
   */
  platforms: { id: string; label: string }[];
}

/**
 * Resolve a (possibly station-collapsed) stop id to its underlying platform ids and a display
 * name/position, as {@link routeIdsForSlug} does for a route slug. A `station:` id expands to every
 * platform; a plain id resolves to itself. The platform ids let the stop page match AT's alerts and
 * departures, which key off raw GTFS stop ids.
 * @param id - The canonical stop id from a link (raw stop id or `station:` id).
 * @returns The resolved group, or null when unknown.
 */
async function resolveStopGroup(id: string): Promise<StopGroup | null> {
  return unstable_cache(
    async () => {
      if (id.startsWith(STATION_PREFIX)) {
        // Parent-keyed ids name their station outright, so the platforms are an
        // indexed lookup. Legacy name-keyed ids predate the parent fields and
        // still have to be matched by scanning the (small) set of train stops.
        const select = {
          id: true,
          name: true,
          lat: true,
          lon: true,
          platformCode: true,
          parentStation: true,
        };
        const members = isLegacyStationId(id)
          ? (
              await prisma.stop.findMany({
                where: { name: { contains: "Train Station" } },
                select,
              })
            ).filter((s) => legacyStationId(s.name) === id)
          : await prisma.stop.findMany({
              where: { parentStation: id.slice(STATION_PREFIX.length) },
              select,
            });
        const first = members[0];
        if (first === undefined) return null;
        return {
          id,
          ids: members.map((s) => s.id),
          // A legacy id is keyed on the station's name, so the parent it stands
          // for has to come off a platform. Falling back to one platform's own
          // id costs that page its other platforms' departures, not the board.
          scheduleId: isLegacyStationId(id)
            ? (first.parentStation ?? first.id)
            : id.slice(STATION_PREFIX.length),
          name: stationNameOf(members),
          code: null,
          lat: first.lat,
          lon: first.lon,
          platforms: members.map((s) => ({ id: s.id, label: platformLabelOf(s.name, s) })),
        };
      }
      const stop = await prisma.stop.findUnique({
        where: { id },
        select: { id: true, name: true, code: true, lat: true, lon: true },
      });
      if (!stop) return null;
      return {
        id: stop.id,
        ids: [stop.id],
        scheduleId: stop.id,
        name: stop.name,
        code: stop.code,
        lat: stop.lat,
        lon: stop.lon,
        platforms: [],
      };
    },
    ["resolve-stop-group-v5", id],
    { revalidate: DAY_REVALIDATE },
  )();
}

/**
 * The `station:` id for a parent station's own raw id, or null for any other id.
 * Readings are filed under each platform, never the parent, so the parent's raw
 * id would read as a stop with no arrivals; the stop page redirects it here.
 * @param id - A raw stop id from a link (an alert's stop, an old URL).
 * @returns The station id, or null when no platform names this stop as its parent.
 */
export async function stationIdForParent(id: string): Promise<string | null> {
  if (id.startsWith(STATION_PREFIX)) return null;
  return unstable_cache(
    async () => {
      const platforms = await prisma.stop.count({ where: { parentStation: id } });
      return platforms > 0 ? `${STATION_PREFIX}${id}` : null;
    },
    ["station-id-for-parent", id],
    { revalidate: DAY_REVALIDATE },
  )();
}

/**
 * Each route name's page slug, for a platform's route links. A name several routes share
 * (school runs: "009" is both S009A and S009B) is left out, since it picks out no one page.
 * @param ids - The platform's routes, by name and feed id.
 * @returns Short name to route slug.
 */
function slugsByName(ids: readonly { name: string | null; id: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  const shared = new Set<string>();
  for (const { name, id } of ids) {
    if (name == null) continue;
    const slug = routeSlug(id);
    if (out[name] !== undefined && out[name] !== slug) shared.add(name);
    out[name] = slug;
  }
  for (const name of shared) delete out[name];
  return out;
}

/** One route's boardable visits at one platform. */
interface PlatformRoute {
  stop_id: string;
  id: string;
  name: string | null;
  colour?: string | null;
  mode: string;
  departures: number;
}

/** One facet's results from the stop-stats aggregation. */
interface StopStatsFacet {
  summary: RouteSummary[];
  routes: RouteRow[];
  /** Per-platform rows, before the labels are joined on and the gate is applied. */
  platforms: Omit<PlatformStats, "label" | "departures" | "routes">[];
  routeCount: { n: number }[];
  hours?: StopHour[];
}

/**
 * Which of some stops the current timetable calls at, school and other left-out routes included.
 * @param id - Canonical station id, keying the cache with the stops asked about.
 * @param stopIds - Raw stop ids.
 * @returns The ids a route calls at, or null when no timetable is stored.
 */
export async function getTimetabledStops(id: string, stopIds: string[]): Promise<string[] | null> {
  return unstable_cache(
    async () => {
      // Routes AT has dropped keep their rows, so only the newest batch is running now.
      const newest = await prisma.routePattern.findFirst({
        orderBy: { syncedAt: "desc" },
        select: { syncedAt: true },
      });
      if (!newest) return null;
      const [patterns, leftOut] = await Promise.all([
        prisma.routePattern.findMany({
          where: {
            syncedAt: newest.syncedAt,
            variants: { some: { stopIds: { hasSome: stopIds } } },
          },
          select: { variants: { select: { stopIds: true } } },
        }),
        prisma.leftOutPattern.findMany({
          where: { stopIds: { hasSome: stopIds } },
          select: { stopIds: true },
        }),
      ]);
      const called = new Set([
        ...patterns.flatMap((p) => p.variants.flatMap((v) => v.stopIds)),
        ...leftOut.flatMap((p) => p.stopIds),
      ]);
      return stopIds.filter((s) => called.has(s));
    },
    ["timetabled-stops", id, stopIds.join(",")],
    { revalidate: HOUR_REVALIDATE },
  )();
}

/**
 * How a single stop performed across every route in a window: an overall
 * punctuality summary and the worst routes calling at it. Mirrors the per-route
 * pipeline but matches by stop (all platform ids of a station) with no route
 * filter, joining Route so the on-time split honours each event's mode-specific
 * window (see {@link onTimePerEventSum}). Cached briefly.
 * @param id - Canonical stop id (raw stop id or `station:` id).
 * @param range - The window to summarise.
 * @param revalidate - Cache lifetime in seconds.
 * @returns The stop's stats, or null when the stop id is unknown.
 */
export async function getStopStats(
  id: string,
  range: DateRange,
  revalidate: number,
): Promise<StopStats | null> {
  // Resolved outside the cached callback, where its own Data Cache read would be
  // skipped, and beside the window's state check that cachedForRange makes first.
  const [group] = await Promise.all([resolveStopGroup(id), rangeIsFinal(range)]);
  if (!group) return null;
  return cachedForRange(
    async (classified) => {
      // Hours only mean something within one day: a week's 8am is seven of them.
      const oneDay = serviceDatesInRange(range).length === 1;

      const visits = {
        stopId: { $in: group.ids },
        scheduledAt: scheduledAtWindow(padScanRange(range)),
        serviceDate: { $in: serviceDatesInRange(range) },
      };
      // Which routes a rider can board at each platform. Read apart from the figures below, which
      // leave out a trip's departure from its first stop and count its arrival at its last: judged on
      // those, a route seems to leave from the platform it ends at and not from the one it starts at.
      const boardable =
        group.platforms.length < 2
          ? Promise.resolve([])
          : aggregateRows<PlatformRoute>("ArrivalEvent", [
              {
                $match: {
                  ...visits,
                  ...realDeviationMatchFor(classified, { departures: true }),
                  lastStop: { $ne: true },
                },
              },
              {
                $group: { _id: { stop: "$stopId", route: "$routeId" }, departures: { $sum: 1 } },
              },
              {
                $lookup: {
                  from: "Route",
                  localField: "_id.route",
                  foreignField: "_id",
                  as: "route",
                },
              },
              { $unwind: "$route" },
              {
                $project: {
                  _id: 0,
                  stop_id: { $toString: "$_id.stop" },
                  id: { $toString: "$_id.route" },
                  name: "$route.shortName",
                  colour: "$route.colour",
                  mode: "$route.mode",
                  departures: 1,
                },
              },
            ]);

      const figures = aggregateRows<StopStatsFacet>("ArrivalEvent", [
        { $match: { ...visits, ...realDeviationMatchFor(classified) } },
        scoreLastStopStage(),
        { $lookup: { from: "Route", localField: "routeId", foreignField: "_id", as: "route" } },
        { $unwind: "$route" },
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  events: { $sum: 1 },
                  avg_delay_sec: { $avg: "$deviationSec" },
                  avg_abs_delay_sec: { $avg: { $abs: "$deviationSec" } },
                  on_time_count: onTimePerEventSum(),
                  late_count: lateSum(),
                },
              },
              // Every event is exactly one of early/on-time/late, so early is
              // the remainder - no separate mode-aware early accumulator needed.
              {
                $addFields: {
                  early_count: {
                    $subtract: ["$events", { $add: ["$on_time_count", "$late_count"] }],
                  },
                },
              },
              {
                $addFields: {
                  on_time_pct: { $multiply: [{ $divide: ["$on_time_count", "$events"] }, 100] },
                  early_pct: { $multiply: [{ $divide: ["$early_count", "$events"] }, 100] },
                  late_pct: { $multiply: [{ $divide: ["$late_count", "$events"] }, 100] },
                },
              },
              {
                $project: {
                  _id: 0,
                  events: 1,
                  avg_delay_sec: { $round: ["$avg_delay_sec", 1] },
                  avg_abs_delay_sec: { $round: ["$avg_abs_delay_sec", 1] },
                  on_time_pct: { $round: ["$on_time_pct", 1] },
                  early_pct: { $round: ["$early_pct", 1] },
                  late_pct: { $round: ["$late_pct", 1] },
                },
              },
            ],
            routes: [
              {
                $group: {
                  _id: "$routeId",
                  events: { $sum: 1 },
                  avg_delay_sec: { $avg: "$deviationSec" },
                  avg_abs_delay_sec: { $avg: { $abs: "$deviationSec" } },
                  on_time_count: onTimePerEventSum(),
                  shortName: { $first: "$route.shortName" },
                  longName: { $first: "$route.longName" },
                  colour: { $first: "$route.colour" },
                  mode: { $first: "$route.mode" },
                },
              },
              {
                $addFields: {
                  on_time_pct: { $multiply: [{ $divide: ["$on_time_count", "$events"] }, 100] },
                },
              },
              { $sort: { avg_abs_delay_sec: -1 as const } },
              { $limit: 12 },
              {
                $project: {
                  _id: 0,
                  routeId: { $toString: "$_id" },
                  shortName: 1,
                  longName: 1,
                  colour: 1,
                  mode: 1,
                  events: 1,
                  avg_delay_sec: { $round: ["$avg_delay_sec", 1] },
                  avg_abs_delay_sec: { $round: ["$avg_abs_delay_sec", 1] },
                  on_time_pct: { $round: ["$on_time_pct", 1] },
                },
              },
            ],
            // Per platform, for the breakdown a station page shows when its
            // platforms disagree (see platformBreakdown). It rides in this
            // facet rather than its own query: the scan is already paid for,
            // and a plain stop returns a single row the gate discards.
            platforms: [
              {
                $group: {
                  _id: "$stopId",
                  events: { $sum: 1 },
                  avg_delay_sec: { $avg: "$deviationSec" },
                  avg_abs_delay_sec: { $avg: { $abs: "$deviationSec" } },
                  on_time_count: onTimePerEventSum(),
                  // Not an arbitrary pick from the group: all 311 platforms
                  // that recorded arrivals on a measured day served exactly
                  // one mode, since a bay is buses and a pier is ferries.
                  // It decides the early tolerance behind the row colour.
                  mode: { $first: "$route.mode" },
                },
              },
              {
                $addFields: {
                  on_time_pct: { $multiply: [{ $divide: ["$on_time_count", "$events"] }, 100] },
                },
              },
              {
                $project: {
                  _id: 0,
                  stop_id: { $toString: "$_id" },
                  events: 1,
                  mode: 1,
                  avg_delay_sec: { $round: ["$avg_delay_sec", 1] },
                  avg_abs_delay_sec: { $round: ["$avg_abs_delay_sec", 1] },
                  on_time_pct: { $round: ["$on_time_pct", 1] },
                },
              },
            ],
            routeCount: [{ $group: { _id: "$routeId" } }, { $count: "n" }],
            ...(oneDay
              ? {
                  hours: [
                    {
                      $group: {
                        _id: serviceHourExpr(range),
                        events: { $sum: 1 },
                        avg_delay_sec: { $avg: "$deviationSec" },
                        avg_abs_delay_sec: { $avg: { $abs: "$deviationSec" } },
                      },
                    },
                    {
                      $project: {
                        _id: 0,
                        hour: "$_id",
                        events: 1,
                        avg_delay_sec: { $round: ["$avg_delay_sec", 1] },
                        avg_abs_delay_sec: { $round: ["$avg_abs_delay_sec", 1] },
                      },
                    },
                  ],
                }
              : {}),
          },
        },
      ]);

      const [res, boarding] = await Promise.all([figures, boardable]);
      const facet = res[0];
      const measured = new Map((facet?.platforms ?? []).map((p) => [p.stop_id, p]));
      const seen = new Set([...measured.keys(), ...boarding.map((r) => r.stop_id)]);
      return {
        stop: { stop_id: group.id, name: group.name, lat: group.lat, lon: group.lon },
        platform_ids: group.ids,
        platform_labels: group.platforms.map((p) => p.label),
        schedule_stop_id: group.scheduleId,
        summary: facet?.summary[0] ?? null,
        routes: facet?.routes ?? [],
        routes_count: facet?.routeCount[0]?.n ?? 0,
        hours: (facet?.hours ?? []).toSorted((a, b) => byServiceHour(a.hour, b.hour)),
        idle_platforms: group.platforms.flatMap(({ id: stopId, label }) =>
          seen.has(stopId) ? [] : [{ stop_id: stopId, label }],
        ),
        platforms: platformBreakdown(
          group.platforms.flatMap(({ id: stopId, label }) => {
            const own = measured.get(stopId);
            const leaving = boarding.filter((r) => r.stop_id === stopId);
            // A platform's one mode, from whichever read saw it.
            const mode = own?.mode ?? leaving[0]?.mode;
            if (mode === undefined) return [];
            return [
              {
                stop_id: stopId,
                label,
                mode,
                events: own?.events ?? 0,
                avg_delay_sec: own?.avg_delay_sec ?? null,
                avg_abs_delay_sec: own?.avg_abs_delay_sec ?? null,
                on_time_pct: own?.on_time_pct ?? null,
                departures: leaving.reduce((n, r) => n + r.departures, 0),
                // By the name a rider uses, not the feed id: two feed versions of one route are one
                // route to whoever is waiting.
                routes: leaving.flatMap((r) => (r.name === null ? [] : [r.name])),
                route_slugs: slugsByName(leaving),
                route_colours: Object.fromEntries(
                  leaving.flatMap(({ name, colour }) => (name && colour ? [[name, colour]] : [])),
                ),
              },
            ];
          }),
        ),
      };
    },
    ["stop-stats-v11", id, range.start.toISOString(), range.end.toISOString()],
    range,
    revalidate,
  );
}
