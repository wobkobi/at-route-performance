// src/lib/data/network-lines.ts
// The road geometry the live map draws under its vehicle dots: coarse polylines
// per route, so a dot sits on the road its run follows rather than floating on
// the basemap.
//
// One line per route, not per direction: the two directions drive the same
// road, and drawn together they only thicken it. A single route's map offsets
// them either side because there the direction is the subject; here the subject
// is where the network goes. A route with branches or a long tail draws each
// once (src/lib/map/route-branches.ts), and routes of different colours on one
// road are set side by side (src/lib/map/shared-roads.ts).

import { aggregateRows } from "@/lib/data/raw";
import { HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { type DirectoryRoute, readDirectoryRoutes } from "@/lib/data/routes";
import { readAllShapes } from "@/lib/data/shapes";
import { getSetting, setSetting } from "@/lib/feed/gtfs-settings";
import { type RouteShape, routePaths } from "@/lib/map/route-branches";
import { dropSpurs } from "@/lib/map/route-geo";
import { type LaneRun, laneRuns } from "@/lib/map/shared-roads";
import { unstable_cache } from "@/lib/mem-cache";
import { routeColour } from "@/lib/route/colour";
import { lineName } from "@/lib/route/line-name";
import { routeSlug } from "@/lib/route/slug";
import type { NetworkLine } from "@/types/api";

/**
 * The `setting` row holding the built lines. Change the key when {@link NetworkLine} changes shape,
 * so a new release never sends the browser lines it cannot read; the map then has no lines until
 * the next nightly run.
 */
export const NETWORK_LINES_SETTING = "network-lines-v1";

/**
 * How far from the line a bend may sit before the overlay drops it, in metres.
 * Each route's stretches are thinned on their own, so two routes on one road
 * can be drawn up to this far apart; at street zoom anything much over 2 m
 * splits a shared road into strands. 2 m costs about 150 KB gzipped for the
 * whole network.
 */
const OVERVIEW_TOLERANCE_M = 2;

/** The longest stop-bay spur dropped from a path, in metres (see dropSpurs). */
const SPUR_REACH_M = 30;

/** Rounding factor for the wire: five decimal places, about a metre. */
const WIRE_SCALE = 1e5;

/** Draw order, bottom first: the many bus roads under the few rail and ferry lines. */
const MODE_ORDER: Record<NetworkLine["mode"], number> = { BUS: 0, FERRY: 1, TRAIN: 2 };

/**
 * What a map says of a route's line: its name, mode and colour.
 * @param route - The route, off the directory.
 * @returns The fields a {@link NetworkLine} takes from it.
 */
export function lineLabel(route: DirectoryRoute): Pick<NetworkLine, "name" | "mode" | "colour"> {
  // Many long names are only the code again ("125"), which the popup already shows.
  const name = lineName(route.mode, route.shortName) ?? route.longName;
  return {
    name: name && name !== routeSlug(route.routeId) ? name : null,
    mode: route.mode,
    colour: routeColour(route.mode, route.colour, route.shortName),
  };
}

/**
 * Lane stretches as the browser takes them, flat and rounded.
 * @param runs - The stretches of one route.
 * @returns The route's `runs`.
 */
export function wireRuns(runs: readonly LaneRun[]): NetworkLine["runs"] {
  return runs.map((run) => ({
    slot: run.slot,
    path: run.points.flatMap(([lat, lon]) => [
      Math.round(lat * WIRE_SCALE) / WIRE_SCALE,
      Math.round(lon * WIRE_SCALE) / WIRE_SCALE,
    ]),
  }));
}

/**
 * Lines in draw order, bottom first: buses under the few rail and ferry lines.
 * @param lines - The lines.
 * @returns A sorted copy.
 */
export function inDrawOrder(lines: readonly NetworkLine[]): NetworkLine[] {
  return [...lines].sort((a, b) => MODE_ORDER[a.mode] - MODE_ORDER[b.mode]);
}

/** How many published trips of one route follow one shape. */
interface RouteShapeTrips {
  _id: { routeId: string; shapeId: string };
  trips: number;
}

/** A route slug's stored shape and how many trips follow it. */
interface HeldShape {
  shapeId: string;
  trips: number;
}

/** The line held for a route slug while its shapes are gathered. */
interface HeldLine {
  shapes: HeldShape[];
  /** The busiest single shape's trips so far, which picks the name and colour. */
  top: number;
  name: string | null;
  mode: NetworkLine["mode"];
  colour: string;
}

/**
 * Trip counts per route and shape. A route publishes several shapes (short-working, diversion,
 * branch) that together draw it, so every pair comes back: a shape the sync never stored leaves the
 * route to its others rather than off the map. Grouped in the database because the trip metadata
 * holds tens of thousands of rows.
 * @returns One row per route and shape, with its trip count.
 */
async function tripsPerRouteShape(): Promise<RouteShapeTrips[]> {
  const res = await aggregateRows<RouteShapeTrips>("tripMeta", [
    { $match: { shapeId: { $type: "string" }, routeId: { $type: "string" } } },
    { $group: { _id: { routeId: "$routeId", shapeId: "$shapeId" }, trips: { $sum: 1 } } },
  ]);
  return res;
}

/**
 * Route slugs the timetable publishes but the realtime feed never reports, so their pages would stay
 * empty. MEX's operator is outside AT's trip updates and EVNT runs only on event days; the stored GTFS
 * cannot tell either apart from a running route. A list rather than an arrival test, because the
 * underlay is built once a night and a test run before the first train would drop every rail line.
 */
export const NO_REALTIME_SLUGS: ReadonlySet<string> = new Set(["MEX", "EVNT"]);

/**
 * Every route's road paths, thinned for a whole-network overlay and tagged with its mode and line
 * colour. Building them takes hundreds of megabytes for a few seconds, so only the collector's
 * nightly job does it ({@link storeNetworkLines}); the website reads the result.
 *
 * Feed-version republishes fold to one line per slug, its shapes becoming paths through
 * {@link routePaths}. School routes and {@link NO_REALTIME_SLUGS} draw no line; every other route with
 * a shaped trip draws whether or not it has run.
 * @returns One {@link NetworkLine} per route, buses first so rail and ferry draw on top.
 */
export async function buildNetworkLines(): Promise<NetworkLine[]> {
  const [pairs, routes, shapes] = await Promise.all([
    tripsPerRouteShape(),
    // Current routes only: a retired line still has trip rows, and would draw
    // over its successor on the same rails.
    readDirectoryRoutes(),
    // The whole collection, as the off-route step reads it: about a thousand
    // documents, against several hundred ids in a filter.
    readAllShapes(),
  ]);
  const routeById = new Map(routes.map((r) => [r.routeId, r]));
  const pointsById = new Map(shapes.map((s) => [s.id, s.points]));

  // Gather every stored shape per slug, only where the route's mode is known:
  // a line the mode filter cannot place is a line the map cannot hide. The
  // name and colour come from the version carrying the busiest shape.
  const bySlug = new Map<string, HeldLine>();
  for (const { _id, trips } of pairs) {
    const route = routeById.get(_id.routeId);
    if (route === undefined || !pointsById.has(_id.shapeId)) continue;
    const slug = routeSlug(_id.routeId);
    if (NO_REALTIME_SLUGS.has(slug)) continue;
    let held = bySlug.get(slug);
    if (held === undefined || trips > held.top) {
      held = { shapes: held?.shapes ?? [], top: trips, ...lineLabel(route) };
      bySlug.set(slug, held);
    }
    // Two feed versions can publish one shape; their trips add up.
    const same = held.shapes.find((s) => s.shapeId === _id.shapeId);
    if (same) same.trips += trips;
    else held.shapes.push({ shapeId: _id.shapeId, trips });
  }

  /**
   * A shape's points as `[lat, lon]`, or none when malformed. Shapes are
   * stored `[lon, lat]` (GeoJSON order), and `points` is a Json column, so
   * its shape is checked rather than trusted: one malformed document would
   * otherwise cost the whole underlay.
   * @param s - The held shape.
   * @returns The route shape, with no points when malformed.
   */
  const toRouteShape = (s: HeldShape): RouteShape => {
    const stored = pointsById.get(s.shapeId) as [number, number][] | null;
    const points = Array.isArray(stored)
      ? stored.map(([lon, lat]): [number, number] => [lat, lon])
      : [];
    return { points, trips: s.trips };
  };

  // Rail and ferry first, then by slug: the first route along a road decides
  // which side of it is left, so a fixed order keeps the lanes from swapping
  // sides between one day's build and the next.
  const held = [...bySlug]
    .map(([slug, h]) => ({ slug, ...h, paths: routePaths(h.shapes.map(toRouteShape)) }))
    .filter((h) => h.paths.length > 0)
    .sort((a, b) => MODE_ORDER[b.mode] - MODE_ORDER[a.mode] || a.slug.localeCompare(b.slug));

  // Lanes are found on the full-detail paths and each stretch thinned after,
  // since two routes on one road can thin to paths a street's width apart.
  // Each path goes in on its own, and its runs come back to its route.
  const inputs = held.flatMap((h) =>
    h.paths.map((points) => ({
      colour: h.colour,
      mode: h.mode,
      points: dropSpurs(points, OVERVIEW_TOLERANCE_M, SPUR_REACH_M),
    })),
  );
  const lanes = laneRuns(inputs, OVERVIEW_TOLERANCE_M);
  let next = 0;
  const lines: NetworkLine[] = held.map((h) => {
    const runs = lanes.slice(next, next + h.paths.length).flat();
    next += h.paths.length;
    return {
      slug: h.slug,
      name: h.name,
      mode: h.mode,
      colour: h.colour,
      runs: wireRuns(runs),
    };
  });
  return inDrawOrder(lines.filter((l) => l.runs.length > 0));
}

/**
 * Build the lines and store them for the website. A build with no lines at all means the shapes or
 * trips could not be matched, so it throws and leaves the stored ones in use.
 * @returns How many routes were stored.
 * @throws {Error} When there is nothing to draw, or a read or the write fails.
 */
export async function storeNetworkLines(): Promise<number> {
  const lines = await buildNetworkLines();
  if (lines.length === 0) throw new Error("no route has a line to draw");
  await setSetting(NETWORK_LINES_SETTING, JSON.stringify(lines));
  return lines.length;
}

/**
 * The stored lines, as the JSON array of {@link NetworkLine} they were saved as: they go to the
 * browser untouched, so nothing here parses them. Held for an hour, then served once more while a
 * fresh copy is read, which also keeps the map's lines up while the database is down. An absent row is read again each time, so the first nightly
 * run shows at once.
 * @returns The JSON, or null before the first nightly run.
 */
export async function getNetworkLinesJson(): Promise<string | null> {
  const held = await unstable_cache(
    () => getSetting(NETWORK_LINES_SETTING),
    [NETWORK_LINES_SETTING],
    { revalidate: HOUR_REVALIDATE },
  )();
  return held ?? getSetting(NETWORK_LINES_SETTING);
}
