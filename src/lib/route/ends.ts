// A route's two end points ("Britomart - Botany"), read from its trip headsigns:
// AT's route long names are codes ("S033"), so the headsigns are the only place
// the ends are named.

/** The parts of a stopping pattern the end points are read from. */
export interface EndsVariant {
  headsign: string | null;
  tripCount: number;
}

/**
 * Split "Origin To Destination Via Somewhere" into its two ends. The lazy origin
 * stops at the first " to ", and the via tail is dropped, so "Britomart To
 * Waikowhai Via Mt Eden Rd And Hillsborough Rd" reads Britomart and Waikowhai.
 */
const ENDS_RE = /^(.+?)\s+to\s+(.+?)(?:\s+via\s+.+)?$/i;

/**
 * What AT's train headsigns add to a station's name: a loop direction ("Newmarket
 * 2 Anti Clockwise"), then a platform number ("Swanson 1"). Stripped in that
 * order, so the direction comes off before the number it follows. One or two
 * digits only, so a street number in a bus destination is left alone, and never
 * after "Pier": a ferry pier's number is part of its name ("Downtown Pier 5").
 */
const DIRECTION_RE = /\s+(?:anti[\s-]?)?clockwise$/i;
const PLATFORM_RE = /(?<!\bpier)\s+\d{1,2}$/i;

/**
 * One end as a reader names it: the station without its platform or loop
 * direction, and without the stray quote marks some headsigns carry.
 * @param end - One side of a headsign's "to".
 * @returns The cleaned place name.
 */
function cleanEnd(end: string): string {
  return end.replaceAll('"', "").trim().replace(DIRECTION_RE, "").replace(PLATFORM_RE, "").trim();
}

/**
 * One headsign's two ends, or null when it names no "to" (a loop such as "Royal
 * Heights Loop") or starts and ends at the same place.
 * @param headsign - The trip headsign.
 * @returns The origin and destination, or null.
 */
export function headsignEnds(headsign: string | null): { from: string; to: string } | null {
  const m = headsign ? ENDS_RE.exec(headsign.trim()) : null;
  if (!m) return null;
  const [, rawFrom, rawTo] = m as unknown as [string, string, string];
  const from = cleanEnd(rawFrom);
  const to = cleanEnd(rawTo);
  if (!from || !to) return null;
  return from.toLowerCase() === to.toLowerCase() ? null : { from, to };
}

/**
 * A route's end points from its busiest pattern whose headsign names two places,
 * in the order that headsign runs.
 * @param variants - The route's stopping patterns, any direction.
 * @returns "Origin - Destination", or null when no headsign names two places.
 */
export function routeEnds(variants: readonly EndsVariant[]): string | null {
  const ranked = variants.toSorted((a, b) => b.tripCount - a.tripCount);
  for (const v of ranked) {
    const ends = headsignEnds(v.headsign);
    if (ends) return `${ends.from} - ${ends.to}`;
  }
  return null;
}
