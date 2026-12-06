// A route's recorded stop closures and detours for one day, read back from StopClosure for the
// route diagram (lib/strip/marks.ts places them) and for rule 26's filter, which keeps arrivals
// timed at a stop while it was closed out of its figures: the route's own pages, the rankings
// and the nightly rollups. The rows are only ever read here; a
// closure recorded by mistake costs nothing once it is corrected.
import { pushTo } from "@/lib/collections";
import { cachedForRange } from "@/lib/data/cache";
import { LIVE_DAY_REVALIDATE } from "@/lib/data/revalidate";
import { routeIdsForSlug } from "@/lib/data/routes";
import { prisma, runCommand } from "@/lib/db";
import { stationId } from "@/lib/stop/station";
import { closesStops, type DayClosure } from "@/lib/strip/marks";
import type { DateRange } from "@/lib/time/service-day";
import type { Prisma, StopClosure } from "@prisma/client";

/**
 * A stored row as the diagram reads it for one day: instants in epoch ms, which survive the
 * cache's JSON, the runs counted inside the day, and a trend or a dispute only once it was one by
 * the day's end.
 * @param row - The Prisma row.
 * @param range - The day.
 * @returns The closure.
 */
export function toDayClosure(row: StopClosure, range: DateRange): DayClosure {
  const start = range.start.getTime();
  const end = range.end.getTime();
  /**
   * Whether an instant fell before the day ended.
   * @param d - The instant, or null.
   * @returns True when it is set and inside or before the day.
   */
  const byEnd = (d: Date | null): boolean => d != null && d.getTime() < end;
  return {
    kind: row.kind as DayClosure["kind"],
    source: row.source as DayClosure["source"],
    directionId: row.directionId,
    stopIds: row.stopIds,
    fromStopId: row.fromStopId,
    toStopId: row.toStopId,
    alert: row.alert,
    runs: row.runs.filter((r) => r.at.getTime() >= start && r.at.getTime() < end).length,
    confirmed: byEnd(row.confirmedAt),
    disputed: byEnd(row.disputedAt),
    from: row.from.getTime(),
    to: row.to?.getTime() ?? null,
  };
}

/**
 * Raw stop ids widened to every platform of the stations they belong to, so a closure shuts the
 * whole station the diagram marks.
 * @param stopIds - Raw stop ids.
 * @param rawToCanon - Raw stop id > the station id the diagram draws it as.
 * @returns The ids and their stations' other platforms.
 */
export function stationStopIds(
  stopIds: readonly string[],
  rawToCanon: ReadonlyMap<string, string>,
): Set<string> {
  const ids = new Set<string>();
  for (const id of stopIds) {
    const canon = rawToCanon.get(id) ?? id;
    ids.add(id);
    for (const [raw, c] of rawToCanon) if (c === canon) ids.add(raw);
  }
  return ids;
}

/**
 * The key one-way closures share their trip list under.
 * @param routeId - Feed route id.
 * @param directionId - GTFS direction.
 * @returns The key.
 */
function wayKey(routeId: string | null, directionId: number | null): string {
  return `${routeId ?? ""}|${directionId}`;
}

/**
 * The direction condition a route's own pipeline puts on a one-way closure: the field
 * {@link TRIP_DIRECTION_STAGES} joins on.
 * @param c - The closure.
 * @returns The condition, empty for a closure both ways.
 */
function joinedDirectionScope(c: DayClosure): Prisma.InputJsonObject {
  return c.directionId == null ? {} : { "meta.directionId": c.directionId };
}

/**
 * Rule 26's filter: a `$nor` over the arrivals timed at a stop while it was closed, each way it
 * was closed. A stop the diagram draws as one station (a train station's platforms, a busway
 * station's) closes as a whole, since the diagram marks the station, not the platform.
 * @param closures - The day's closures.
 * @param rawToCanon - Raw stop id > the station id the diagram draws it as.
 * @param scopeOf - Extra conditions for one closure's clause: by default its direction, through
 *   the joined trip; a network scan pins each clause to its route instead.
 * @returns A `$match` stage body, or null when nothing was closed.
 */
export function closedArrivalsMatch<C extends DayClosure>(
  closures: readonly C[],
  rawToCanon: ReadonlyMap<string, string>,
  scopeOf: (c: C) => Prisma.InputJsonObject = joinedDirectionScope,
): Prisma.InputJsonObject | null {
  const nor = closures.filter(closesStops).map((c) => {
    const ids = stationStopIds(c.stopIds, rawToCanon);
    const actualAt: Record<string, { $date: string }> = {
      $gte: { $date: new Date(c.from).toISOString() },
    };
    if (c.to != null) actualAt.$lt = { $date: new Date(c.to).toISOString() };
    return { stopId: { $in: [...ids] }, actualAt, ...scopeOf(c) };
  });
  return nor.length > 0 ? { $nor: nor } : null;
}

/**
 * The join from each reading to its run's direction, which a closure scoped to one direction
 * matches on as `meta.directionId`.
 */
export const TRIP_DIRECTION_STAGES: Prisma.InputJsonObject[] = [
  {
    $lookup: {
      from: "tripMeta",
      localField: "tripId",
      foreignField: "_id",
      as: "meta",
      pipeline: [{ $project: { directionId: 1 } }],
    },
  },
  { $set: { meta: { $first: "$meta" } } },
];

/**
 * Raw stop id > the station id a diagram draws it as, for some stops and every platform sharing
 * a parent station with one of them, so a pier or platform the pattern never named still folds
 * onto its station. Two indexed reads of a handful of stops.
 * @param stopIds - Raw stop ids.
 * @returns The map; a stop with no parent maps to itself.
 */
export async function platformCanonMap(stopIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (stopIds.length === 0) return out;
  const select = { id: true, name: true, parentStation: true, platformCode: true } as const;
  const own = await runCommand(() =>
    prisma.stop.findMany({ where: { id: { in: [...new Set(stopIds)] } }, select }),
  );
  const parents = [...new Set(own.flatMap((s) => (s.parentStation ? [s.parentStation] : [])))];
  const siblings =
    parents.length > 0
      ? await runCommand(() =>
          prisma.stop.findMany({ where: { parentStation: { in: parents } }, select }),
        )
      : [];
  for (const s of [...own, ...siblings]) out.set(s.id, stationId(s.id, s.name, s));
  return out;
}

/**
 * Rule 26's stages for a route's own pipeline over a window: the closures it recorded, matched
 * station-wide, with the direction join only when some closure needs it.
 * @param routeIds - Every version's feed route id.
 * @param range - The window.
 * @param known - Raw stop id > station id pairs the caller already holds, merged under the
 *   platforms read here.
 * @returns The stages to run after the reading match, empty when nothing was closed.
 */
export async function closedArrivalsStages(
  routeIds: string[],
  range: DateRange,
  known: ReadonlyMap<string, string> = new Map(),
): Promise<Prisma.InputJsonObject[]> {
  const closures = (await queryRouteClosures(routeIds, range)).filter(closesStops);
  if (closures.length === 0) return [];
  const read = await platformCanonMap(closures.flatMap((c) => c.stopIds));
  const closed = closedArrivalsMatch(closures, new Map([...known, ...read]));
  if (!closed) return [];
  const byDirection = closures.some((c) => c.directionId != null);
  return [...(byDirection ? TRIP_DIRECTION_STAGES : []), { $match: closed }];
}

/** A closure with the feed route id it was recorded against. */
type RoutedClosure = DayClosure & { routeId: string };

/**
 * Rule 26's filter for a scan across every route (the rankings and the nightly rollups): the
 * window's closures for all routes in one read, each `$nor` clause pinned to its own route. A
 * one-way closure names that direction's trips from tripMeta rather than joining every reading to
 * its trip as {@link closedArrivalsStages} does, so the scan gains no per-reading lookup. A
 * closure recorded without a route applies to none, as on the route pages.
 *
 * The `$nor` sits behind an `$or` whose first branch is "not at any closed stop". The engine
 * tests every `$nor` clause against every reading, with no short cut on the route, so the 67
 * clauses of 3 Dec 2026 took a day's rankings scan from about 105 ms to 460 ms; the gate settles
 * the many readings away from a closed stop on one set test, and the scan took about 125 ms.
 * @param range - The window.
 * @returns Fields to spread into the scan's reading `$match` (an `$or`, so the match must not
 *   carry its own), or nothing when no stop was closed.
 */
export async function networkClosedArrivalsMatch(
  range: DateRange,
): Promise<Prisma.InputJsonObject> {
  const rows = await runCommand(() =>
    prisma.stopClosure.findMany({
      where: {
        routeId: { not: null },
        from: { lt: range.end },
        OR: [{ to: null }, { to: { gt: range.start } }],
      },
    }),
  );
  const closures = rows.flatMap((r): RoutedClosure[] => {
    const c = toDayClosure(r, range);
    return r.routeId != null && closesStops(c) ? [{ ...c, routeId: r.routeId }] : [];
  });
  if (closures.length === 0) return {};

  const oneWay = closures.filter((c) => c.directionId != null);
  const tripsByWay = new Map<string, string[]>();
  if (oneWay.length > 0) {
    const ways = [...new Map(oneWay.map((c) => [wayKey(c.routeId, c.directionId), c])).values()];
    const metas = await runCommand(() =>
      prisma.tripMeta.findMany({
        where: { OR: ways.map((c) => ({ routeId: c.routeId, directionId: c.directionId })) },
        select: { id: true, routeId: true, directionId: true },
      }),
    );
    for (const m of metas) pushTo(tripsByWay, wayKey(m.routeId, m.directionId), m.id);
  }

  const rawToCanon = await platformCanonMap(closures.flatMap((c) => c.stopIds));
  const closed = closedArrivalsMatch(closures, rawToCanon, (c) => ({
    routeId: c.routeId,
    ...(c.directionId == null
      ? {}
      : { tripId: { $in: tripsByWay.get(wayKey(c.routeId, c.directionId)) ?? [] } }),
  }));
  if (!closed) return {};
  const closedStops = stationStopIds(
    closures.flatMap((c) => c.stopIds),
    rawToCanon,
  );
  return { $or: [{ stopId: { $nin: [...closedStops] } }, closed] };
}

/**
 * Read a route's closures that overlap a window, oldest first. Indexed on route and start, and a
 * route holds a handful a day.
 * @param routeIds - Every version's feed route id.
 * @param range - The window.
 * @returns The closures.
 */
export async function queryRouteClosures(
  routeIds: string[],
  range: DateRange,
): Promise<DayClosure[]> {
  const rows = await runCommand(() =>
    prisma.stopClosure.findMany({
      where: {
        routeId: { in: routeIds },
        from: { lt: range.end },
        OR: [{ to: null }, { to: { gt: range.start } }],
      },
      orderBy: { from: "asc" },
    }),
  );
  return rows.map((r) => toDayClosure(r, range));
}

/**
 * A route's closures for one day, cached like its other day figures: a finished day holds for a
 * week, today turns over with each ingest run.
 * @param slug - Route slug; every version's route id is read.
 * @param range - The day.
 * @returns The closures, for `stripMarks`.
 */
export function getRouteClosures(slug: string, range: DateRange): Promise<DayClosure[]> {
  return cachedForRange(
    async () => queryRouteClosures(await routeIdsForSlug(slug), range),
    ["route-closures", slug, range.start.toISOString(), range.end.toISOString()],
    range,
    LIVE_DAY_REVALIDATE,
  );
}
