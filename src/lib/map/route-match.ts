// Matching for the live map's route box: what the reader has typed against the
// routes the page offers.

import { searchFold } from "@/lib/format";

/** A route the box can offer: its slug and the end points shown beside it. */
export interface RouteOption {
  slug: string;
  label: string;
}

/** How many suggestions the box lists at once. */
export const ROUTE_MATCH_LIMIT = 8;

/**
 * The routes that match the typed text, best first: the route with exactly that
 * number, then the numbers that start with it, then any whose end points name
 * it. A number is matched from its start only, so "7" offers 7 and 70 but not
 * S007A or 27. Ties keep the options' own order.
 * @param options - The routes on offer, in the order to list ties.
 * @param q - What the reader typed.
 * @param limit - The most matches to return.
 * @returns The matches; none for empty text.
 */
export function matchRouteOptions(
  options: readonly RouteOption[],
  q: string,
  limit: number = ROUTE_MATCH_LIMIT,
): RouteOption[] {
  const text = searchFold(q);
  if (!text) return [];
  /**
   * How well a route matches, lower first, or -1 for no match.
   * @param o - The option.
   * @returns The match tier.
   */
  const rank = (o: RouteOption): number => {
    const slug = searchFold(o.slug);
    if (slug === text) return 0;
    if (slug.startsWith(text)) return 1;
    return searchFold(o.label).includes(text) ? 2 : -1;
  };
  return options
    .map((o) => ({ o, score: rank(o) }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map(({ o }) => o);
}
