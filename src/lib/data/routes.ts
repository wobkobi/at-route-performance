// src/lib/data/routes.ts
// Route identity: slugs to ids, lineage-aware id sets, the CRL successor gate and the directory.
import { groupBy } from "@/lib/collections";
import { aggregateRows } from "@/lib/data/raw";
import { DAY_REVALIDATE, HOUR_REVALIDATE, TEN_MINUTE_REVALIDATE } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import { memCache, unstable_cache } from "@/lib/mem-cache";
import type { Mode } from "@/lib/mode";
import { directoryLineageRows, predecessorSlugs, successorSlug } from "@/lib/route/lineage";
import { routeDisplayName, routeSlug, routeVersion, type RouteDisplay } from "@/lib/route/slug";
import { MS_PER_DAY } from "@/lib/time/service-day";

/**
 * Every route id grouped by slug, newest version first, from one read of the small Route
 * table per process every ten minutes. Held in memory rather than the Data Cache: the reads
 * that resolve dozens of slugs (the rider-wait penalties, once per day of a window) run
 * inside another `unstable_cache` callback, where a nested `unstable_cache` skips its read,
 * so a per-slug entry there would cost a query for every slug on every day. The short life
 * bounds how long a version published by a GTFS sync stays out of its slug's ids.
 * @returns Slug to its route ids, newest version first.
 */
function routeIdsBySlug(): Promise<Map<string, string[]>> {
  return memCache("route-ids-by-slug", TEN_MINUTE_REVALIDATE, async () => {
    const routes = await prisma.route.findMany({ select: { id: true } });
    const bySlug = groupBy(
      routes.map((r) => r.id),
      routeSlug,
    );
    for (const ids of bySlug.values()) ids.sort((a, b) => routeVersion(b) - routeVersion(a));
    return bySlug;
  });
}

/**
 * Every AT route id sharing one slug - the same route across feed-version
 * republishes (see {@link routeSlug}) - newest version first, or empty when the
 * slug matches nothing. Answered from {@link routeIdsBySlug} alone, with no read or
 * cache entry of its own: a slug the table does not hold is a full route id (whose
 * slug never equals itself, so it matched nothing even when queried) or junk from a
 * URL, and keying a Data Cache entry on that let a crawler mint one per path. A slug
 * first published by a GTFS sync shows up when the table refreshes, within ten minutes.
 * @param slug - A version-stripped route slug (or a full route id).
 * @returns Matching route ids, newest version first.
 */
async function routeIdsMatching(slug: string): Promise<string[]> {
  // A copy, so a caller's push or sort cannot reach the shared table.
  return [...((await routeIdsBySlug()).get(slug) ?? [])];
}

/**
 * A route's own ids across feed-version republishes, newest first, without the
 * ids of any line it replaced. Falls back to the input when nothing matches, so
 * a full id still works and callers can always read `[0]`.
 * @param slug - A version-stripped route slug (or a full route id).
 * @returns The route's own ids, newest version first (or `[slug]` when none).
 */
export async function ownRouteIds(slug: string): Promise<string[]> {
  const ids = await routeIdsMatching(slug);
  return ids.length > 0 ? ids : [slug];
}

/**
 * A route's own ids (see {@link ownRouteIds}) followed by the ids of any line it
 * replaced (see {@link predecessorSlugs}). Lets route queries aggregate over all
 * versions (so history doesn't fragment when AT bumps the suffix) and across the
 * CRL rename (so a renamed line keeps its archive), and resolve a slug URL to a
 * concrete id.
 *
 * The requested slug's own ids always come first: callers read `[0]` as the
 * newest id for schedule and metadata lookups, which must never resolve to a
 * retired line.
 * @param slug - A version-stripped route slug (or a full route id).
 * @returns Matching route ids, newest version first (or `[slug]` when none).
 */
export async function routeIdsForSlug(slug: string): Promise<string[]> {
  const [own, ...predecessors] = await Promise.all([
    ownRouteIds(slug),
    ...predecessorSlugs(slug).map(routeIdsMatching),
  ]);
  return [...own, ...predecessors.flat()];
}

/** How far back {@link routeHasTraffic} looks for an arrival on a line's own ids. */
const TRAFFIC_LOOKBACK_MS = 7 * MS_PER_DAY;

/**
 * Whether a route has recorded any arrival on its own ids in the last week. A
 * single indexed point read (`routeId, scheduledAt`), cached for ten minutes so
 * the answer flips within that long of a line's first train.
 * @param slug - A version-stripped route slug.
 * @returns True once an arrival event exists for the route in the lookback.
 */
export async function routeHasTraffic(slug: string): Promise<boolean> {
  return unstable_cache(
    async () => {
      const ids = await ownRouteIds(slug);
      const since = new Date(Date.now() - TRAFFIC_LOOKBACK_MS);
      const hit = await prisma.arrivalEvent.findFirst({
        where: { routeId: { in: ids }, scheduledAt: { gte: since } },
        select: { id: true },
      });
      return hit !== null;
    },
    ["route-has-traffic", slug],
    { revalidate: TEN_MINUTE_REVALIDATE },
  )();
}

/**
 * Find the canonical version-stripped slug for a route, case-insensitively.
 * Returns the exact slug when it exists, the slug of a full route id
 * ("70-203" > "70"), or the slug a wrong-case URL means (/route/nx1 > /route/NX1),
 * else null. Resolved from {@link routeIdsBySlug}, which holds every row a retired
 * line included, so an old train slug still resolves and then redirects; an
 * unknown path costs no query and leaves no cache entry behind.
 * @param slug - A version-stripped route slug (or a full route id) to look up.
 * @returns The canonical slug, or null when unknown.
 */
export async function findCanonicalRouteSlug(slug: string): Promise<string | null> {
  const table = await routeIdsBySlug();
  if (table.has(slug)) return slug;
  const lower = slug.toLowerCase();
  const lowerSlug = routeSlug(lower);
  for (const [known, ids] of table) {
    const k = known.toLowerCase();
    if (k === lower) return known;
    if (k === lowerSlug && ids.some((id) => id.toLowerCase() === lower)) return known;
  }
  return null;
}

/**
 * The live slug a retired train line's URL should move to. Retired lines keep
 * their Route row forever (the GTFS sync only upserts), so a stale link resolves
 * rather than 404s - this is what turns it into a redirect instead. Redirects
 * whenever the successor's row exists: the CRL cutover is past, and a traffic
 * gate would send the URL back to the retired page in any week the successor
 * went without a recorded arrival (an ingest outage).
 * @param slug - A canonical route slug.
 * @returns The successor's canonical slug, or null when the line was not retired.
 */
export async function findSuccessorRouteSlug(slug: string): Promise<string | null> {
  const candidate = successorSlug(slug);
  if (candidate === null) return null;
  return findCanonicalRouteSlug(candidate);
}

/** A route as listed in the directory. */
export interface DirectoryRoute extends RouteDisplay {
  colour: string | null;
}

/**
 * The Route filter for rows the most recent GTFS sync published. Every row one
 * sync writes carries the same `lastSeenAt` instant (see routeUpsertOps), so
 * "current" is an exact match on the newest stamp: a row the last sync left out
 * keeps an older one. A tolerance window instead kept a retired route listed
 * for as long as the window after the sync that dropped it. With no stamp at all
 * (a database no sync has ever stamped) every row counts.
 *
 * The filter fits only questions about what runs today. Slug resolution, the
 * route table, names and operators deliberately read every row: a route's
 * history spans its retired feed versions and the CRL lines it replaced, and
 * their ids still need names, modes and working URLs.
 * @param newest - The newest `lastSeenAt` on any Route row, or null when none has one.
 * @returns A Prisma `where` matching the current rows.
 */
export function currentRouteWhere(newest: Date | null): { lastSeenAt?: Date } {
  return newest ? { lastSeenAt: newest } : {};
}

/**
 * Routes AT's most recent GTFS sync still published, for the route directory.
 *
 * Retired routes keep their row - they hold years of retained summaries, and
 * their URLs still redirect - so listing every row would show lines that no
 * longer run (see {@link currentRouteWhere}). Should the feed carry a retired
 * line and its successor at once, the retired one is dropped (see
 * {@link directoryLineageRows}); that check reads only the rows themselves, so
 * the whole answer sits in the hourly cache.
 * @returns Current routes, ordered by short name.
 */
export async function getDirectoryRoutes(): Promise<DirectoryRoute[]> {
  return unstable_cache(
    async () => {
      const newest = await prisma.route.findFirst({
        where: { lastSeenAt: { not: null } },
        orderBy: { lastSeenAt: "desc" },
        select: { lastSeenAt: true },
      });
      const routes = await prisma.route.findMany({
        where: currentRouteWhere(newest?.lastSeenAt ?? null),
        select: { id: true, shortName: true, longName: true, mode: true, colour: true },
        orderBy: { shortName: "asc" },
      });
      return directoryLineageRows(routes.map(({ id, ...route }) => ({ routeId: id, ...route })));
    },
    ["directory-routes"],
    { revalidate: HOUR_REVALIDATE },
  )();
}

/**
 * The two fields that name a line: its short name and its mode, off the newest
 * version of the route (see {@link routeIdsForSlug}).
 *
 * This is what a page title or a share card needs, and it is all they need, so
 * it is read on its own rather than off a full summary - a title has no use for
 * arrivals, and a summary would cost a seven-day aggregation and a window to
 * aggregate over, which is a clock read the prerendered head cannot make.
 * @param slug - A version-stripped route slug (or a full route id).
 * @returns The route's short name and mode, or null when the slug matches nothing.
 */
export async function getRouteLabel(
  slug: string,
): Promise<{ shortName: string | null; longName: string; mode: string } | null> {
  // Never empty (it falls back to the slug), but read with one so the newest id
  // is a plain string for the cache key.
  const newest = (await routeIdsForSlug(slug))[0] ?? slug;
  return unstable_cache(
    async () =>
      prisma.route.findUnique({
        where: { id: newest },
        select: { shortName: true, longName: true, mode: true },
      }),
    ["route-label", newest],
    { revalidate: HOUR_REVALIDATE },
  )();
}

/** One Route row as {@link routeTable} holds it. */
export interface RouteTableRow {
  id: string;
  shortName: string | null;
  longName: string | null;
  mode: string;
  colour: string | null;
}

/**
 * Every route's id, names, mode and colour: a few hundred rows that only change on the GTFS
 * sync. Held in process for ten minutes in front of an hourly Data Cache entry, because
 * the per-day board reads ask for the mode map and the school filter's ids inside their
 * own `unstable_cache` callbacks, where a nested Data Cache read is skipped and would
 * query the table again for every day of a window.
 * @returns Every route row.
 */
export function routeTable(): Promise<RouteTableRow[]> {
  return memCache("route-table", TEN_MINUTE_REVALIDATE, () =>
    unstable_cache(
      () =>
        prisma.route.findMany({
          select: { id: true, shortName: true, longName: true, mode: true, colour: true },
        }),
      ["route-table"],
      { revalidate: HOUR_REVALIDATE },
    )(),
  );
}

/**
 * All routes as a `routeId > mode` map, built from {@link routeTable}. Used to resolve
 * dominant mode per stop.
 * @returns Map from route id to its mode.
 */
export async function getRouteModeMap(): Promise<Map<string, Mode>> {
  return new Map((await routeTable()).map((r) => [r.id, r.mode as Mode]));
}

/**
 * Every route's operator code by slug. A slug spans every feed version of one
 * route, and a new contract can hand a route to another operator, so the newest
 * version's code wins. Routes with no code yet (synced before the field
 * existed) are left out. Cached for an hour, as {@link getRouteModeMap}.
 * @returns Route slug to AT agency code.
 */
export async function getRouteOperators(): Promise<Record<string, string>> {
  return unstable_cache(
    async () => {
      const rows = await prisma.route.findMany({
        where: { agencyId: { not: null } },
        select: { id: true, agencyId: true },
      });
      const out: Record<string, string> = {};
      const version: Record<string, number> = {};
      for (const r of rows) {
        const slug = routeSlug(r.id);
        const v = routeVersion(r.id);
        if (r.agencyId && (version[slug] === undefined || v > version[slug])) {
          out[slug] = r.agencyId;
          version[slug] = v;
        }
      }
      return out;
    },
    ["route-operators"],
    { revalidate: HOUR_REVALIDATE },
  )();
}

/**
 * Look up short names for a set of route ids. Returns a map of id to shortName,
 * falling back to the raw id when the route has no shortName set.
 * @param routeIds - Route ids to look up.
 * @returns Record mapping each id to its display name.
 */
export async function getRouteNames(routeIds: string[]): Promise<Record<string, string>> {
  if (routeIds.length === 0) return {};
  const all = await allRouteNames();
  const out: Record<string, string> = {};
  for (const id of routeIds) {
    const name = all[id];
    if (name !== undefined) out[id] = name;
  }
  return out;
}

/**
 * Every route's display name by id, under a single cache key.
 *
 * Caching the requested subset instead keyed on the set of ids asked for, so a
 * board showing a different set of routes per mode, sort, page and day almost
 * never met a warm entry and minted a new one each time - an unbounded number of
 * entries for a table that is only a few hundred rows whole. One key holds for a
 * day, as {@link getRouteModeMap} does over the same collection.
 * @returns Map from route id to its short name, falling back to the id.
 */
async function allRouteNames(): Promise<Record<string, string>> {
  return unstable_cache(
    async () => {
      const rows = await prisma.route.findMany({ select: { id: true, shortName: true } });
      return Object.fromEntries(rows.map((r) => [r.id, routeDisplayName({ ...r, routeId: r.id })]));
    },
    ["route-names-all"],
    { revalidate: DAY_REVALIDATE },
  )();
}

/**
 * Thrown inside the busiest-slugs Data Cache entry when the week holds no
 * summaries. A throw stores nothing, so an empty answer (a fresh database, an
 * aggregate outage) is never held for the entry's whole day.
 */
class NoBusiestRoutesError extends Error {
  override name = "NoBusiestRoutesError";
}

/** Seconds an empty busiest-slugs answer is held in process before it is read again. */
const EMPTY_BUSIEST_TTL_SEC = 60;

/**
 * The slugs of the routes with the most arrivals over the last week, busiest
 * first. Read from `DailyRouteSummary`, which is already aggregated per route
 * per day, so this never scans `ArrivalEvent`.
 *
 * Used to pick which route pages are prerendered at build. Arrivals are the
 * right ranking for that: a route needs `MIN_BOARD_EVENTS` before any board
 * will list it, so the busiest routes are the ones the boards link to and
 * therefore the ones a reader's browser prefetches.
 *
 * Slugs rather than ids, because that is what a route URL carries - and two
 * feed versions of one route share a slug, so the list is deduplicated after
 * stripping and can come back shorter than `limit`.
 *
 * An empty answer is never cached for the day (see {@link NoBusiestRoutesError}):
 * a build that ran against an empty week would otherwise prerender nothing until
 * the entry expired. It is held in process for a minute instead, so a burst of
 * callers does not each run the aggregation.
 * @param limit - How many slugs to return.
 * @returns Version-stripped slugs, busiest first.
 */
export async function getBusiestRouteSlugs(limit: number): Promise<string[]> {
  return memCache(
    `busiest-route-slugs:${limit}`,
    (slugs) => (slugs.length > 0 ? DAY_REVALIDATE : EMPTY_BUSIEST_TTL_SEC),
    () => readBusiestRouteSlugs(limit),
  );
}

/**
 * The Data Cache read behind {@link getBusiestRouteSlugs}.
 * @param limit - How many slugs to return.
 * @returns Version-stripped slugs, busiest first; empty when the week has no summaries.
 */
async function readBusiestRouteSlugs(limit: number): Promise<string[]> {
  try {
    return await unstable_cache(
      async () => {
        const since = new Date(Date.now() - 7 * MS_PER_DAY);
        const result = await aggregateRows<{ _id: string }>(
          "DailyRouteSummary",
          [
            { $match: { date: { $gte: { $date: since.toISOString() } } } },
            { $group: { _id: "$routeId", events: { $sum: "$events" } } },
            { $sort: { events: -1 } },
            // Room for the slug fold below to collapse republished versions.
            { $limit: limit * 2 },
          ],
          1000,
        );
        const slugs: string[] = [];
        for (const row of result) {
          const slug = routeSlug(row._id);
          if (!slugs.includes(slug)) slugs.push(slug);
          if (slugs.length === limit) break;
        }
        if (slugs.length === 0) throw new NoBusiestRoutesError();
        return slugs;
      },
      ["busiest-route-slugs", String(limit)],
      { revalidate: DAY_REVALIDATE },
    )();
  } catch (err) {
    if (err instanceof NoBusiestRoutesError) return [];
    throw err;
  }
}
