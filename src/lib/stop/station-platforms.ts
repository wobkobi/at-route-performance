import { addTo } from "@/lib/collections";
import { sentenceStart } from "@/lib/format";
// src/lib/stop/station-platforms.ts
// Whether a station page should break its figures down per platform, and in
// what order. Collapsing a parent's platforms into one stop fixed the navigation
// but it averages real differences away: measured over one completed service day
// (23 September 2026), Te Waihorotiu's Stop C ran 19% on time at four minutes
// early while its Stop A ran 92% at 45 seconds late, and the station's single
// on-time figure says neither. The breakdown gives that back - but only where
// there is something to give back, so a station whose platforms agree is not made
// to carry a table restating its own summary several times over.

/** One platform's figures inside a parent station. */
export interface PlatformStats {
  /** The platform's own GTFS stop id. */
  stop_id: string;
  /** AT's label for it: "Bay 8", "Stop C", "Pier 2", or a bare platform number. */
  label: string;
  /** Arrivals measured here; 0 at a platform trips only start from. */
  events: number;
  /** Visits by trips that carried on from here: every one but a trip's last stop. */
  departures: number;
  avg_delay_sec: number | null;
  avg_abs_delay_sec: number | null;
  on_time_pct: number | null;
  /** Every route a rider can board here, by the name they use for it; empty where trips only end. */
  routes: string[];
  /** Route name to its page slug, where the name picks out one route; for linking only. */
  route_slugs?: Record<string, string>;
  /** Route name to AT's colour for it, hex without `#`, where AT gives one. */
  route_colours?: Record<string, string>;
  /** The platform's mode, which decides the early tolerance behind its colour. */
  mode: string;
}

/** A platform by its id and AT's label for it. */
export type PlatformRef = Pick<PlatformStats, "stop_id" | "label">;

/**
 * Compare two platform labels, numbers by value.
 * @param a - One label.
 * @param b - The other.
 * @returns Negative when `a` comes first.
 */
function compareLabels(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Fewest arrivals a platform needs in the window before its figures are shown, so a bay with a
 * handful of arrivals does not read 75% or 100% on nothing. A platform with this many departures is
 * still listed without figures: trips starting there leave no arrival to measure. The exact value is not load-bearing; it
 * is set where it stops reading noise as a figure.
 */
export const MIN_PLATFORM_EVENTS = 10;

/**
 * How far apart the best and worst platform's on-time share must sit, in percentage points, before
 * the platforms count as genuinely differing. At 10 points a table stops being rows of the same
 * number.
 */
export const PLATFORM_SPREAD_PCT = 10;

/**
 * AT's own word for these poles, taken from the labels: "bay" at Manukau, "pier" at the Downtown
 * Ferry Terminal, "stop" at a bus interchange. Empty when the labels do not share one, which includes
 * stations AT numbers without a word ("Newmarket Train Station 1" gives the bare label "1").
 * @param labels - AT's label for each pole ("Stop C", "Pier 3", "1").
 * @returns The word, lowercased and singular, or "" when there is no shared one.
 */
function poleWord(labels: readonly string[]): string {
  const words = new Set(labels.map((l) => /^([A-Za-z]+)\s/.exec(l)?.[1]?.toLowerCase() ?? ""));
  return words.size === 1 ? ([...words][0] ?? "") : "";
}

/**
 * What to call this station's platforms in the breakdown's heading. AT's own word
 * where the labels carry one, and "platform" where they do not - which is a
 * generic the site supplies, not a word AT used, because a heading cannot read
 * "By 1".
 * @param rows - The platform rows being shown.
 * @returns The noun, lowercased and singular.
 */
export function platformNoun(rows: readonly { label: string }[]): string {
  const word = poleWord(rows.map((r) => r.label));
  return word === "" ? "platform" : word;
}

/**
 * Whether these platforms ran differently enough to count as disagreeing. Shared
 * by the gate below and by the page, so the sentence a reader is given names the
 * reason the table is actually there: 7 of the 63 stations that show one do so
 * only because a route leaves from a single platform, and telling those readers
 * the platforms ran differently would be untrue.
 * @param rows - Platforms already past the arrivals floor.
 * @returns True when the best and worst on-time share differ by at least
 *   {@link PLATFORM_SPREAD_PCT}.
 */
export function platformsDiffer(rows: readonly { on_time_pct: number | null }[]): boolean {
  const shares = rows.map((p) => p.on_time_pct).filter((v): v is number => v != null);
  return shares.length >= 2 && Math.max(...shares) - Math.min(...shares) >= PLATFORM_SPREAD_PCT;
}

/**
 * Decide whether a station's platforms earn a breakdown, and return the rows if they do. Either
 * reason is enough: the platforms differ by at least {@link PLATFORM_SPREAD_PCT}, so the station's
 * single figure averages unlike things; or a route leaves from one platform only, so a rider needs
 * the bay rather than the station average.
 * @param stats - Every platform of the station that recorded a visit.
 * @returns The rows to show, in label order, or empty to show none.
 */
export function platformBreakdown(stats: readonly PlatformStats[]): PlatformStats[] {
  const rows = stats
    .filter((p) => p.events >= MIN_PLATFORM_EVENTS || p.departures >= MIN_PLATFORM_EVENTS)
    .map((p) => ({
      ...p,
      routes: [...new Set(p.routes)].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true }),
      ),
      ...(p.events < MIN_PLATFORM_EVENTS && {
        avg_delay_sec: null,
        avg_abs_delay_sec: null,
        on_time_pct: null,
      }),
    }));
  if (rows.length < 2) return [];

  const platformsPerRoute = new Map<string, number>();
  for (const route of rows.flatMap((p) => p.routes)) addTo(platformsPerRoute, route);
  if (!platformsDiffer(rows) && ![...platformsPerRoute.values()].includes(1)) return [];

  // In label order, since a rider looks for the stop they are standing at. Numeric, so 10 follows 9;
  // the stop id settles two platforms AT gives one label.
  return rows.sort((a, b) => compareLabels(a.label, b.label) || a.stop_id.localeCompare(b.stop_id));
}

/**
 * Say which of a station's platforms no timetabled trip uses, so one missing from the table is
 * explained. A label a listed platform also carries is left out, as it would contradict the table.
 * @param idle - Platforms that recorded no visit in the window.
 * @param timetabled - Raw stop ids the current timetable calls at, or null when it cannot say.
 * @param rows - The platforms the table lists.
 * @returns The sentence, or null when there is nothing to say.
 */
export function unusedPlatformsNote(
  idle: readonly PlatformRef[],
  timetabled: readonly string[] | null,
  rows: readonly { label: string }[],
): string | null {
  if (timetabled === null) return null;
  const listed = new Set(rows.map((r) => r.label));
  const labels = [
    ...new Set(idle.filter((p) => !timetabled.includes(p.stop_id)).map((p) => p.label)),
  ]
    .filter((label) => !listed.has(label))
    .sort(compareLabels);
  if (labels.length === 0) return null;
  // One word for the lot ("Bays 1, 2 and 7"), since a big interchange can have a dozen.
  const own = poleWord(labels);
  const word = own || (labels.every((label) => /^\d/.test(label)) ? "platform" : "");
  const names = own ? labels.map((label) => label.slice(own.length + 1)) : labels;
  const many = names.length > 1;
  const list = many ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const subject = word ? sentenceStart(`${word}${many ? "s" : ""} ${list}`) : list;
  return `${subject} ${many ? "aren't" : "isn't"} in AT's current timetable.`;
}
