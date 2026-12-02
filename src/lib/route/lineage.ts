// src/lib/route/lineage.ts
// The City Rail Link train lines that replaced the retired ones, so an old link
// to a retired line (/route/STH) redirects to the line that runs in its place.
// next.config.ts redirects the exact retired slugs with the same pairs; this
// table catches the rest (any case, any query).

/** One retired line set and the line that runs in its place. */
interface LineSuccession {
  /** The current slug. AT publishes the ids as "S-C-201", "E-W-201", "O-W-201". */
  readonly to: string;
  /** Retired slugs whose links move to it. */
  readonly from: readonly string[];
}

/** The three CRL line successions. The Eastern and Western lines merge into one. */
const CRL_SUCCESSION: readonly LineSuccession[] = [
  { to: "S-C", from: ["STH"] },
  { to: "E-W", from: ["EAST", "WEST"] },
  { to: "O-W", from: ["ONE"] },
];

/**
 * The slug a retired line's URL moves to.
 * @param slug - A route slug (any case).
 * @returns The successor slug, or null when the line is not retired by the CRL.
 */
export function successorSlug(slug: string): string | null {
  const key = slug.toUpperCase();
  return CRL_SUCCESSION.find((s) => s.from.includes(key))?.to ?? null;
}
