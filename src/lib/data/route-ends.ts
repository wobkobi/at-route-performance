// Every route's end points by slug, for the Routes table, read from the stopping
// patterns the GTFS sync stores (see {@link routeEnds} in lib/route/ends.ts).
import { findRows } from "@/lib/data/raw";
import { SIX_HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { memCache } from "@/lib/mem-cache";
import { type EndsVariant, routeEnds } from "@/lib/route/ends";
import { routeSlug } from "@/lib/route/slug";

/**
 * Each route's "Origin - Destination", keyed by version-stripped slug. One small
 * read of every pattern's headsigns and trip counts, cached for six hours since
 * the patterns change only with a GTFS sync. When two versions of a route are
 * stored, the first read wins; both name the same ends in practice.
 * @returns The ends by slug; a route whose headsigns name no two places is left out.
 */
export async function getRouteEndsBySlug(): Promise<Record<string, string>> {
  return memCache("route-ends", SIX_HOUR_REVALIDATE, async () => {
    const rows = await findRows<{ _id: string; variants?: EndsVariant[] }>(
      "routePattern",
      {},
      { "variants.headsign": 1, "variants.tripCount": 1 },
    );
    const out: Record<string, string> = {};
    for (const r of rows) {
      const slug = routeSlug(r._id);
      if (out[slug]) continue;
      const ends = routeEnds(r.variants ?? []);
      if (ends) out[slug] = ends;
    }
    return out;
  });
}
