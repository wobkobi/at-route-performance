// src/lib/data/stop-search.ts
// Find stops by name or AT stop code, for the compare page's picker. Returns
// canonical ids, so a station's platforms come back as the one station the
// stop page and the worst-stop boards already treat it as.

import { DAY_REVALIDATE } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import { unstable_cache } from "@/lib/mem-cache";
import { STATION_PREFIX, isLegacyStationId, stationId, stationName } from "@/lib/stop/station";

/** One stop a search found, by the id its page is keyed on. */
export interface StopMatch {
  /** Canonical id: a `station:` id for a station's platforms, else the stop id. */
  id: string;
  /** Display name: the station's name for a station, else the stop's. */
  name: string;
  /** AT's stop code, for a single stop; null for a station, which has several. */
  code: string | null;
}

/** Raw rows read per match tier, before platforms fold into their station. */
const SCAN_LIMIT = 80;

/**
 * How well a stop's name matches the search text: 0 equals it, 1 starts with
 * it, 2 has a word that starts with it, 3 only contains it.
 * @param name - The stop or station name.
 * @param q - The lower-cased search text.
 * @returns The tier, lower is better.
 */
function nameRank(name: string, q: string): number {
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  return ` ${n}`.includes(` ${q}`) ? 2 : 3;
}

/**
 * Thrown inside a search's Data Cache entry when it finds nothing. A throw
 * stores nothing, so text that matches no stop - most of what a typing rider or
 * a crawler sends - leaves no day-long entry behind per string.
 */
class NoStopMatchesError extends Error {
  override name = "NoStopMatchesError";
}

/**
 * Stops whose name contains `q` (any case) or whose AT stop code is `q`,
 * folded to one row per station. Codes are what riders read off the pole, so an
 * exact code comes first. The scan reads the closest name matches (starts with,
 * then word starts with) as their own indexed-size queries, so a common word
 * cannot push a station out of the {@link SCAN_LIMIT} rows before ranking. Cached for a day: stop names change with the GTFS
 * sync, not by the hour. Only a search that finds something is cached (see
 * {@link NoStopMatchesError}); one that finds nothing reads again each time.
 *
 * Two kinds of row need folding beyond what {@link stationId} does alone. A
 * station's own parent row ("Waitemata Train Station", code 133) carries no
 * parent fields, so it is spotted by having platforms that point at it. And
 * platform rows from older feeds, stored before the parent fields were, fold to
 * a name-keyed station id; that one is dropped when the parent-keyed station of
 * the same name is already in the list, so a station shows once.
 * @param q - The search text; under two characters finds nothing.
 * @param limit - Most matches to return.
 * @returns The matches: exact code first, then name equals, starts with, a word
 *   starts with and contains the text; stations before single stops within a
 *   tier, then by name.
 */
export async function searchStops(q: string, limit = 12): Promise<StopMatch[]> {
  const text = q.trim();
  if (text.length < 2) return [];
  const lower = text.toLowerCase();
  try {
    return await unstable_cache(
      async () => {
        const select = {
          id: true,
          name: true,
          code: true,
          parentStation: true,
          platformCode: true,
        } as const;
        const tiers = await Promise.all([
          prisma.stop.findMany({
            where: {
              OR: [{ code: text }, { name: { startsWith: text, mode: "insensitive" } }],
            },
            select,
            orderBy: { name: "asc" },
            take: SCAN_LIMIT,
          }),
          prisma.stop.findMany({
            where: { name: { contains: ` ${text}`, mode: "insensitive" } },
            select,
            orderBy: { name: "asc" },
            take: SCAN_LIMIT,
          }),
          prisma.stop.findMany({
            where: { name: { contains: text, mode: "insensitive" } },
            select,
            take: SCAN_LIMIT,
          }),
        ]);
        // Tiers overlap; the first (closest) read of a row wins
        const seen = new Set<string>();
        const rows = tiers.flat().filter((r) => !seen.has(r.id) && seen.add(r.id));
        const loose = rows.filter((r) => !r.parentStation).map((r) => r.id);
        const parents = new Set(
          loose.length === 0
            ? []
            : (
                await prisma.stop.findMany({
                  where: { parentStation: { in: loose } },
                  select: { parentStation: true },
                  distinct: ["parentStation"],
                })
              ).map((p) => p.parentStation),
        );
        const byId = new Map<string, StopMatch & { exact: boolean }>();
        for (const r of rows) {
          const parts = { parentStation: r.parentStation, platformCode: r.platformCode };
          const id = parents.has(r.id)
            ? `${STATION_PREFIX}${r.id}`
            : stationId(r.id, r.name, parts);
          const station = id !== r.id;
          const prev = byId.get(id);
          const exact = r.code === text;
          if (prev) {
            prev.exact ||= exact;
            continue;
          }
          byId.set(id, {
            id,
            name: station ? stationName(r.name, parts) : r.name,
            code: station ? null : r.code,
            exact,
          });
        }
        const keyedNames = new Set(
          [...byId.values()]
            .filter((m) => m.id.startsWith(STATION_PREFIX) && !isLegacyStationId(m.id))
            .map((m) => m.name.toLowerCase()),
        );
        const matches = [...byId.values()]
          .filter((m) => !isLegacyStationId(m.id) || !keyedNames.has(m.name.toLowerCase()))
          .sort(
            (a, b) =>
              Number(b.exact) - Number(a.exact) ||
              nameRank(a.name, lower) - nameRank(b.name, lower) ||
              Number(b.id.startsWith(STATION_PREFIX)) - Number(a.id.startsWith(STATION_PREFIX)) ||
              a.name.localeCompare(b.name, "en-NZ"),
          )
          .slice(0, limit)
          .map((m) => ({ id: m.id, name: m.name, code: m.code }));
        if (matches.length === 0) throw new NoStopMatchesError();
        return matches;
      },
      ["stop-search-v3", lower, String(limit)],
      { revalidate: DAY_REVALIDATE },
    )();
  } catch (err) {
    if (err instanceof NoStopMatchesError) return [];
    throw err;
  }
}

/** One row of the stop directory. */
export interface StopListing {
  id: string;
  name: string;
  code: string | null;
  lat: number;
  lon: number;
}

/** One page of the stop directory, with the size of the whole. */
export interface StopPage {
  stops: StopListing[];
  total: number;
}

/**
 * One page of the stop directory, ordered by name. Cached for a day like
 * {@link searchStops}: the directory only changes on the daily GTFS sync.
 * @param limit - Rows in the page.
 * @param offset - Rows skipped before it.
 * @returns The page and the directory's total row count.
 */
export function listStops(limit: number, offset: number): Promise<StopPage> {
  return unstable_cache(
    async () => {
      const [stops, total] = await Promise.all([
        prisma.stop.findMany({
          orderBy: { name: "asc" },
          skip: offset,
          take: limit,
          select: { id: true, name: true, code: true, lat: true, lon: true },
        }),
        prisma.stop.count(),
      ]);
      return { stops, total };
    },
    ["stop-list", String(limit), String(offset)],
    { revalidate: DAY_REVALIDATE },
  )();
}
