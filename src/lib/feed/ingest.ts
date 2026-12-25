// src/lib/feed/ingest.ts
// Bulk-upsert routes, stops, shapes and trips from the AT static and GTFS feeds.
// Writes go through the raw Mongo `update` command in batches rather than
// per-document `prisma.upsert`: far fewer round-trips, and each update is atomic
// on its own, so it sidesteps the multi-document transactions a replica set would
// otherwise demand. Batches stay well under Mongo's 1000-op cap and run unordered
// so one bad row does not abort the rest.
import { prisma, throwOnWriteErrors } from "@/lib/db";
import { fetchRoutes, fetchStops, mapRouteType, type RouteAttr } from "@/lib/feed/at-static";
import {
  AGENCIES_SETTING,
  mergeAgencies,
  parseStoredAgencies,
  type AgencyRecord,
} from "@/lib/feed/gtfs-agencies";
import { getSetting, setSetting } from "@/lib/feed/gtfs-settings";
import { fetchShapes } from "@/lib/feed/gtfs-shapes";
import {
  fetchRouteTrips,
  fetchTripsAndAgencies,
  routesMissingFromZip,
  type PatternRecord,
  type TripRecord,
} from "@/lib/feed/gtfs-trips";

/** Max update operations per bulk `update` command (well under Mongo's 1000 cap). */
const BATCH = 500;

/** A single bulk upsert operation: match by `_id`, set fields, insert if absent. */
export interface UpsertOp {
  q: { _id: string };
  u: { $set: Record<string, unknown> };
}

/**
 * Apply upserts to a collection in bulk via the Mongo `update` command, atomic per update so no
 * transaction is needed. An unordered `update` answers ok even when entries failed, so each reply's
 * `writeErrors` is checked; every batch still runs and the failures are thrown together at the end.
 * @param collection - Target collection name.
 * @param ops - Upsert operations keyed by `_id`.
 */
export async function bulkUpsert(collection: string, ops: UpsertOp[]): Promise<void> {
  const failures: string[] = [];
  for (let i = 0; i < ops.length; i += BATCH) {
    const updates = ops.slice(i, i + BATCH).map((o) => ({ ...o, upsert: true, multi: false }));
    try {
      const reply = await prisma.$runCommandRaw({
        update: collection,
        updates: updates as never,
        ordered: false,
      });
      throwOnWriteErrors(reply, [], `${collection} upsert, batch ${i / BATCH + 1}`);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (failures.length > 0) {
    const batches = Math.ceil(ops.length / BATCH);
    throw new Error(
      `${collection} upsert partial: ${failures.length} of ${batches} batch(es) failed; ${failures.join("; ")}`,
    );
  }
}

/**
 * Build the Route upsert ops for one sync run, every row stamped with `seenAt`.
 *
 * The stamp goes through extended JSON (`{ $date }`) rather than a `Date`:
 * `$runCommandRaw` JSON-serialises its arguments, so a bare `Date` lands in the
 * collection as an ISO string, which Prisma then refuses to read as `DateTime`
 * (P2023) and which no date comparison ever matches.
 * @param routes - Routes as AT publishes them.
 * @param seenAt - The instant this sync ran.
 * @returns One upsert op per publishable route (id and long name present).
 */
export function routeUpsertOps(routes: RouteAttr[], seenAt: Date): UpsertOp[] {
  return routes
    .filter((r) => r.route_id && r.route_long_name)
    .map((r) => ({
      q: { _id: r.route_id },
      u: {
        $set: {
          shortName: r.route_short_name ?? null,
          longName: r.route_long_name,
          mode: mapRouteType(r.route_type),
          colour: r.route_color ? r.route_color.replace(/^#/, "") : null,
          textColour: r.route_text_color ? r.route_text_color.replace(/^#/, "") : null,
          agencyId: r.agency_id || null,
          lastSeenAt: { $date: seenAt.toISOString() },
        },
      },
    }));
}

/**
 * Fetch GTFS routes from AT and upsert them into the Route collection, stamping each with `lastSeenAt`.
 * Routes are never deleted, since a retired one holds retained summaries and its URL must keep
 * resolving; the stamp lets a directory list only the routes that currently run.
 * @returns Count of routes upserted.
 */
export async function syncRoutes(): Promise<{ upserted: number }> {
  const ops = routeUpsertOps(await fetchRoutes(), new Date());
  await bulkUpsert("Route", ops);
  return { upserted: ops.length };
}

/**
 * Fetch GTFS stops from AT and upsert them into the Stop collection. Only boardable stops are kept:
 * the ~140 `location_type: 1` parent stations would show as phantom duplicates in the stop directory.
 * `parent_station` and `platform_code` let station collapsing key off the feed, not renamable stop names.
 * @param date - Optional service date (YYYY-MM-DD); defaults to the AT default.
 * @returns Count of stops upserted.
 */
export async function syncStops(date?: string): Promise<{ upserted: number }> {
  const stops = await fetchStops(date);
  const ops: UpsertOp[] = stops
    .filter(
      (s) =>
        s.stop_id &&
        s.stop_name &&
        Number.isFinite(s.stop_lat) &&
        Number.isFinite(s.stop_lon) &&
        (s.location_type ?? 0) === 0,
    )
    .map((s) => ({
      q: { _id: s.stop_id },
      u: {
        $set: {
          name: s.stop_name,
          code: s.stop_code ?? null,
          lat: s.stop_lat,
          lon: s.stop_lon,
          parentStation: s.parent_station ?? null,
          platformCode: s.platform_code ?? null,
        },
      },
    }));

  await bulkUpsert("Stop", ops);
  return { upserted: ops.length };
}

/**
 * Fetch GTFS shape geometry from AT's full feed and upsert it into the Shape
 * collection (simplified `[lon, lat]` paths keyed by shape_id).
 * @returns Count of shapes upserted.
 */
export async function syncShapes(): Promise<{ upserted: number }> {
  const shapes = await fetchShapes();
  const ops: UpsertOp[] = shapes.map((s) => ({
    q: { _id: s.id },
    u: { $set: { points: s.points } },
  }));

  await bulkUpsert("Shape", ops);
  return { upserted: ops.length };
}

/**
 * Fetch GTFS trip metadata from AT's full feed and upsert it into the `tripMeta` collection, keyed by
 * trip_id. The zip omits school routes, so each route the API lists with no zip trip is filled from the
 * API. The same zip carries the operators ({@link syncAgencies}) and each route's stopping patterns,
 * stored in `routePattern` (API-filled routes have none; the route page asks for them itself).
 * @returns Trips upserted, the ones that came from the API, the routes whose
 *   API call failed, the patterns stored and the operators AT currently lists.
 */
export async function syncTripMeta(): Promise<{
  upserted: number;
  fromApi: TripRecord[];
  failedRoutes: number;
  patterns: number;
  agencies: number;
}> {
  const [{ trips: zipTrips, patterns, agencies }, routes] = await Promise.all([
    fetchTripsAndAgencies(),
    fetchRoutes(),
  ]);
  const missing = routesMissingFromZip(
    zipTrips,
    routes.map((r) => r.route_id),
  );
  const api = await fetchRouteTrips(missing);
  const trips = [...zipTrips, ...api.trips];
  const ops: UpsertOp[] = trips.map((t) => ({
    q: { _id: t.id },
    u: {
      $set: {
        routeId: t.routeId,
        headsign: t.headsign,
        directionId: t.directionId,
        shapeId: t.shapeId,
        // API-filled trips carry no stop times, so they leave any stored ends alone. A zip trip
        // writes all three end times, null where it has none, so a time a trip no longer has
        // does not linger.
        ...(t.startStopIds && t.lastStopId
          ? {
              startStopIds: t.startStopIds,
              lastStopId: t.lastStopId,
              lastStopSec: t.lastStopSec ?? null,
              lastStopEarlierSec: t.lastStopEarlierSec ?? null,
              firstStopLaterSec: t.firstStopLaterSec ?? null,
            }
          : {}),
      },
    },
  }));

  await bulkUpsert("tripMeta", ops);
  const patternOps = patternUpsertOps(patterns, new Date());
  await bulkUpsert("routePattern", patternOps);
  await syncAgencies(agencies);
  return {
    upserted: ops.length,
    fromApi: api.trips,
    failedRoutes: api.failed,
    patterns: patternOps.length,
    agencies: agencies.length,
  };
}

/**
 * Build the `routePattern` upsert ops for one sync run. A route the zip no longer
 * carries keeps its last row: patterns are keyed by versioned route id, and the
 * route page reads only the newest version's.
 * @param patterns - Each zip route's variants, from the sync's read of the zip.
 * @param syncedAt - The instant this sync ran, in extended JSON (see {@link routeUpsertOps}).
 * @returns One upsert op per route with a usable variant.
 */
export function patternUpsertOps(patterns: readonly PatternRecord[], syncedAt: Date): UpsertOp[] {
  return patterns
    .filter((p) => p.variants.length > 0)
    .map((p) => ({
      q: { _id: p.routeId },
      u: { $set: { variants: p.variants, syncedAt: { $date: syncedAt.toISOString() } } },
    }));
}

/**
 * Merge the operators in the latest `agency.txt` into the stored list
 * ({@link mergeAgencies}). An empty feed leaves the list alone: a zip that
 * lost the file would otherwise mark every operator dropped.
 * @param feed - The rows of the latest `agency.txt`.
 */
export async function syncAgencies(feed: readonly AgencyRecord[]): Promise<void> {
  if (feed.length === 0) return;
  const stored = parseStoredAgencies(await getSetting(AGENCIES_SETTING));
  await setSetting(AGENCIES_SETTING, JSON.stringify(mergeAgencies(stored, feed)));
}
