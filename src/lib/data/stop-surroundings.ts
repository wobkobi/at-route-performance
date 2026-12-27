// The route lines and nearby stops drawn around a stop on its own page. Read
// from the database alone, so it costs no calls to AT.
import { cachedForRange, scheduledAtWindow } from "@/lib/data/cache";
import { NO_REALTIME_SLUGS, inDrawOrder, lineLabel, wireRuns } from "@/lib/data/network-lines";
import { aggregateRows } from "@/lib/data/raw";
import { DAY_REVALIDATE } from "@/lib/data/revalidate";
import { getDirectoryRoutes, getRouteNames } from "@/lib/data/routes";
import { prisma } from "@/lib/db";
import { realDeviationMatchFor, scoreLastStopStage } from "@/lib/deviation";
import { M_PER_DEG } from "@/lib/geo/distance";
import { laneRuns } from "@/lib/map/shared-roads";
import { unstable_cache } from "@/lib/mem-cache";
import type { Mode } from "@/lib/mode";
import { onTimePerEventSum } from "@/lib/on-time";
import { stopMapColour } from "@/lib/route/colour";
import { compareRouteNumbers, routeSlug } from "@/lib/route/slug";
import { STATION_PREFIX, isLegacyStationId } from "@/lib/stop/station";
import {
  NEARBY_M,
  type NearbyFigures,
  type NearbyStop,
  type StopTally,
  figuresOf,
  nearestStops,
} from "@/lib/stop/surroundings";
import { type DateRange, padScanRange, serviceDatesInRange } from "@/lib/time/service-day";
import type { NetworkLine } from "@/types/api";
import { createHash } from "node:crypto";

/** How far a drawn line may stray from its path when thinned, in metres. */
const LINE_TOLERANCE_M = 2;

/** A nearby stop with what its popup says about it on any day. */
export interface NearbyStopInfo extends NearbyStop {
  /** The routes calling there, in number order. */
  routes: string[];
  /** Ferry for a pier only ferries use, which has wider on-time limits; bus otherwise. */
  mode: Mode;
}

/** What the stop page's map draws around the stop. */
export interface StopSurroundings {
  /** Each route calling here, end to end in travel order, in lanes on the roads they share. */
  lines: NetworkLine[];
  /** The names of the routes those lines belong to, in number order. */
  routes: string[];
  /** Other stops within a short walk, nearest first. */
  nearby: NearbyStopInfo[];
}

/** Drawn when the surroundings cannot be read: the stop on its own. */
export const NO_SURROUNDINGS: StopSurroundings = { lines: [], routes: [], nearby: [] };

/**
 * Route names in the order a rider reads them, so 33 comes before 362.
 * @param names - The names, repeats allowed.
 * @returns Each name once, in number order.
 */
function inNumberOrder(names: readonly string[]): string[] {
  return [...new Set(names)].sort((a, b) => a.localeCompare(b, "en-NZ", { numeric: true }));
}

/**
 * The lines calling at a stop and the other stops around it. School routes have
 * no stored pattern, so a stop only they serve gets no lines. A stop no current
 * pattern uses is left out of the nearby list, since AT's stop list keeps closed
 * and moved ones.
 * @param id - The canonical stop id, keying the cache.
 * @param lat - The stop's latitude.
 * @param lon - The stop's longitude.
 * @param stopIds - The raw stop ids behind the page: its own, or a station's platforms.
 * @returns The lines, their route names and the nearby stops.
 */
export async function getStopSurroundings(
  id: string,
  lat: number,
  lon: number,
  stopIds: string[],
): Promise<StopSurroundings> {
  return unstable_cache(
    async () => {
      const own = new Set(stopIds);
      const dLat = NEARBY_M / M_PER_DEG;
      const dLon = dLat / Math.cos((lat * Math.PI) / 180);
      const around = await prisma.stop.findMany({
        where: {
          lat: { gte: lat - dLat, lte: lat + dLat },
          lon: { gte: lon - dLon, lte: lon + dLon },
        },
        select: {
          id: true,
          name: true,
          lat: true,
          lon: true,
          parentStation: true,
          platformCode: true,
        },
      });
      const wanted = [...new Set([...stopIds, ...around.map((s) => s.id)])];
      // A sync stamps every pattern it writes with one instant and leaves the
      // rows of routes AT has dropped, so only the newest batch is running now.
      const newest = await prisma.routePattern.findFirst({
        orderBy: { syncedAt: "desc" },
        select: { syncedAt: true },
      });
      const patterns = await prisma.routePattern.findMany({
        where: {
          syncedAt: newest?.syncedAt,
          variants: { some: { stopIds: { hasSome: wanted } } },
        },
        select: { id: true, variants: { select: { stopIds: true, shapeId: true } } },
      });

      const served = new Set(patterns.flatMap((p) => p.variants.flatMap((v) => v.stopIds)));
      const shapeRoutes = new Map<string, Set<string>>();
      for (const { id: routeId, variants } of patterns) {
        for (const v of variants) {
          if (!v.shapeId || !v.stopIds.some((s) => own.has(s))) continue;
          const on = shapeRoutes.get(v.shapeId) ?? new Set();
          shapeRoutes.set(v.shapeId, on.add(routeId));
        }
      }
      const shapes =
        shapeRoutes.size > 0
          ? await prisma.shape.findMany({
              where: { id: { in: [...shapeRoutes.keys()] } },
              select: { id: true, points: true },
            })
          : [];

      // Each route's shapes gathered under its slug, so two feed versions of one
      // route draw as one line.
      const directory = new Map((await getDirectoryRoutes()).map((r) => [r.routeId, r]));
      const bySlug = new Map<string, Omit<NetworkLine, "runs"> & { paths: [number, number][][] }>();
      const drawn = new Set<string>();
      for (const shape of shapes) {
        // Shapes are stored `[lon, lat]` (GeoJSON order); a map wants `[lat, lon]`.
        const points = ((shape.points ?? []) as unknown as [number, number][]).map(
          ([x, y]): [number, number] => [y, x],
        );
        if (points.length < 2) continue;
        for (const routeId of shapeRoutes.get(shape.id) ?? []) {
          const route = directory.get(routeId);
          if (!route) continue;
          const slug = routeSlug(routeId);
          if (NO_REALTIME_SLUGS.has(slug)) continue;
          const held = bySlug.get(slug) ?? {
            slug,
            ...lineLabel(route),
            colour: stopMapColour(route.colour, route.shortName),
            paths: [],
          };
          held.paths.push(points);
          bySlug.set(slug, held);
          drawn.add(routeId);
        }
      }
      // In number order, since the first route along a road decides which side of
      // it is left, and the lanes should not swap sides from one day to the next.
      const held = [...bySlug.values()].sort((a, b) => compareRouteNumbers(a.slug, b.slug));
      const lanes = laneRuns(
        held.flatMap((h) => h.paths.map((points) => ({ colour: h.colour, mode: h.mode, points }))),
        LINE_TOLERANCE_M,
      );
      let next = 0;
      const lines = inDrawOrder(
        held.map(({ paths, ...line }): NetworkLine => {
          const runs = lanes.slice(next, next + paths.length).flat();
          next += paths.length;
          return { ...line, runs: wireRuns(runs) };
        }),
      );
      const nearest = nearestStops(
        around.filter((s) => own.has(s.id) || served.has(s.id)),
        [lat, lon],
        own,
      );
      // A station's figures cover every platform on its own page, so one outside
      // the search box, or on no stored pattern, still has to be counted here.
      const parents = nearest
        .filter((s) => s.id.startsWith(STATION_PREFIX) && !isLegacyStationId(s.id))
        .map((s) => s.id.slice(STATION_PREFIX.length));
      const [names, platforms] = await Promise.all([
        getRouteNames(patterns.map((p) => p.id)),
        parents.length > 0
          ? prisma.stop.findMany({
              where: { parentStation: { in: parents } },
              select: { id: true, parentStation: true },
            })
          : [],
      ]);
      /**
       * The display names of some routes.
       * @param ids - Route ids.
       * @returns Their names, in number order.
       */
      const namesOf = (ids: Iterable<string>): string[] =>
        inNumberOrder([...ids].flatMap((routeId) => names[routeId] ?? []));
      return {
        lines,
        routes: namesOf(drawn),
        nearby: nearest.map((s): NearbyStopInfo => {
          const members = platforms
            .filter((p) => `${STATION_PREFIX}${p.parentStation}` === s.id)
            .map((p) => p.id);
          const ids = members.length > 0 ? members : s.stopIds;
          const calling = patterns
            .filter((p) => p.variants.some((v) => v.stopIds.some((id) => ids.includes(id))))
            .map((p) => p.id);
          const ferries =
            calling.length > 0 && calling.every((r) => directory.get(r)?.mode === "FERRY");
          return {
            ...s,
            stopIds: ids,
            routes: namesOf(calling),
            mode: ferries ? "FERRY" : "BUS",
          };
        }),
      };
    },
    ["stop-surroundings-v10", id],
    { revalidate: DAY_REVALIDATE },
  )();
}

/**
 * How each nearby stop ran over the page's window, by the same rules as the
 * stop page's own figures, so a popup agrees with the page it links to.
 * @param id - The canonical id of the page's stop, keying the cache.
 * @param nearby - The stops to measure.
 * @param range - The window.
 * @param revalidate - Cache lifetime in seconds while the window can still change.
 * @returns Nearby stop id to its figures, without the stops nothing was recorded at.
 */
export async function getNearbyFigures(
  id: string,
  nearby: readonly NearbyStopInfo[],
  range: DateRange,
  revalidate: number,
): Promise<Record<string, NearbyFigures>> {
  if (nearby.length === 0) return {};
  // A finished window is kept for a week while the nearby list is redrawn daily,
  // so the key names the stops measured, hashed to keep it short.
  const stopIds = [...new Set(nearby.flatMap((s) => s.stopIds))].sort();
  const stopsHash = createHash("sha1").update(stopIds.join(",")).digest("base64url");
  const tallies = await cachedForRange(
    (classified) =>
      aggregateRows<StopTally>("ArrivalEvent", [
        {
          $match: {
            stopId: { $in: stopIds },
            scheduledAt: scheduledAtWindow(padScanRange(range)),
            serviceDate: { $in: serviceDatesInRange(range) },
            ...realDeviationMatchFor(classified),
          },
        },
        scoreLastStopStage(),
        { $lookup: { from: "Route", localField: "routeId", foreignField: "_id", as: "route" } },
        { $unwind: "$route" },
        {
          $group: {
            _id: "$stopId",
            events: { $sum: 1 },
            delaySum: { $sum: "$deviationSec" },
            absSum: { $sum: { $abs: "$deviationSec" } },
            onTime: onTimePerEventSum(),
          },
        },
        { $project: { _id: 0, stopId: "$_id", events: 1, delaySum: 1, absSum: 1, onTime: 1 } },
      ]),
    ["nearby-figures-v2", id, stopsHash, range.start.toISOString(), range.end.toISOString()],
    range,
    revalidate,
  );
  return Object.fromEntries(
    nearby.flatMap((s) => {
      const figures = figuresOf(tallies, s.stopIds);
      return figures ? [[s.id, figures]] : [];
    }),
  );
}
