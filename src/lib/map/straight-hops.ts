// src/lib/map/straight-hops.ts
// Which parts of a route variant with no road path still need drawing as straight
// lines between its stops.

/**
 * The stretches of a stop order that no drawn path covers. A hop counts as
 * covered when one drawn variant calls at both its stops: that variant's real
 * path joins them, and a straight line beside it reads as a second road cutting
 * across country.
 * @param stopIds - The stops of the variant with no path, in order.
 * @param drawn - The stop orders of the variants drawn on a real path.
 * @returns The uncovered stretches, each of two or more stops, in order.
 */
export function uncoveredStretches(
  stopIds: readonly string[],
  drawn: readonly (readonly string[])[],
): string[][] {
  const sets = drawn.map((ids) => new Set(ids));
  const out: string[][] = [];
  let open: string[] | null = null;
  for (const [i, to] of stopIds.entries()) {
    const from = stopIds[i - 1];
    if (from === undefined) continue;
    if (sets.some((s) => s.has(from) && s.has(to))) {
      open = null;
    } else if (open) {
      open.push(to);
    } else {
      open = [from, to];
      out.push(open);
    }
  }
  return out;
}
