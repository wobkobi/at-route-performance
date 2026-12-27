// src/lib/route/direction-label.ts
// The names on a route page's direction chips.

import { sentenceStart } from "@/lib/format";
import { boundFor } from "@/lib/trip/departure-label";
import type { RouteVariant } from "@/types/api";

/**
 * A direction chip's label, from the busiest variant's headsign read the way
 * every trip row reads one ({@link boundFor}): origin dropped, shouting undone,
 * "To Lincoln Rd via Henderson".
 * @param variants - The direction's variants.
 * @param dirId - The direction id (for the fallback label).
 * @param mode - The route's mode; a train's platform numbers are dropped.
 * @returns The label, or `Direction N` when no headsign names a place.
 */
export function directionLabel(variants: RouteVariant[], dirId: number, mode: string): string {
  const busiest = variants.reduce<RouteVariant | undefined>(
    (a, b) => (a === undefined || b.tripCount > a.tripCount ? b : a),
    undefined,
  );
  const bound = boundFor(busiest?.headsign, mode);
  return bound ? sentenceStart(bound) : `Direction ${dirId + 1}`;
}

/**
 * A direction chip's label cut to its destination: "To Lincoln Rd via
 * Henderson" reads "To Lincoln Rd", so two chips fit a phone's row. The full
 * label stays on the chip's title and accessible name.
 * @param label - The full label, from {@link directionLabel}.
 * @returns The label without its "via ..." tail, or the label unchanged.
 */
export function shortDirectionLabel(label: string): string {
  const short = label.replace(/\s+via\s+.*$/i, "");
  return short.length > 0 ? short : label;
}
