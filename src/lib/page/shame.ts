// src/lib/page/shame.ts
// Shared filters, cache settings and query helpers for the shame
// board pages. Parses the mode/school query params into the filter every board
// shares and the derived view state (week flag, preserved nav params, subtitle).
// A worst entry is only crowned when its average absolute deviation clears the
// on-time late bound, so quiet days where everything sits within the window
// crown nothing.
import { type Mode, MODE_NOUN, parseMode } from "@/lib/mode";
import { ON_TIME_LATE_SEC } from "@/lib/on-time";
import { SECTION_PARAMS } from "@/lib/page/filter-params";
import { parseRangeWindow, type RangeWindow } from "@/lib/page/range";
import { type DelayDirection, parseDelayDirection } from "@/lib/rankings";
import { parseSchoolFilter, type SchoolFilter, schoolFilterParam } from "@/lib/school-bus";
import { SERVICE_START_HOUR } from "@/lib/time/service-day";
import {
  type HourRange,
  hourRangeLabel,
  hourRangeParam,
  parseHourRange,
  singleHourRange,
} from "@/lib/time/time-of-day";
import { buildHref } from "@/lib/utils";

/**
 * Rows per column the day-board skeleton draws. The real board lists every
 * started hour of the service day, so a past day fills 12 rows per column.
 */
export const ITEMS_PER_COL = 12;

/**
 * Active filter shared by every shame board query. `direction` is read by the
 * stop board alone; the trip and route boards take the same object and ignore it.
 */
export interface ShameFilter {
  mode: Mode | null;
  schools: SchoolFilter;
  direction: DelayDirection;
}

/** Query params accepted by every shame board page. */
export interface ShameSearchParams {
  day?: string;
  mode?: string;
  school?: string;
  window?: string;
  period?: string;
  dir?: string;
  /**
   * Part of the day to rank on the day board (`7-9`, see src/lib/time/time-of-day.ts),
   * or `all` for the whole service day.
   */
  hours?: string;
}

/**
 * Every param the boards read in common, so `/shame` can carry exactly these across and leave a
 * previous page's sort and search behind. Keep in step with {@link ShameSearchParams}. `dir` is left out
 * on purpose: the trips board ranks whole runs and has no direction to narrow.
 */
export const SHAME_PARAMS = [...SECTION_PARAMS, "hours"] as const satisfies ReadonlyArray<
  keyof ShameSearchParams
>;

/**
 * Human label for an active direction filter, for the subtitle. "Only" is the
 * word that does the work: without it the subtitle would read as a description
 * of what the board found rather than of what it was asked for.
 */
export const DIRECTION_LABEL: Record<"late" | "early", string> = {
  late: "Late only",
  early: "Early only",
};

/**
 * Append the active direction to a board's subtitle. Only the board carrying the
 * switch calls this: the trips and routes boards read the same params through
 * {@link parseShameParams} but rank whole runs and whole routes, so naming a
 * direction there would describe a narrowing that was never applied.
 * @param subtitle - The subtitle {@link parseShameParams} composed.
 * @param direction - The active direction, or null for both.
 * @returns The subtitle, with the direction named when one is set.
 */
export function subtitleWithDirection(subtitle: string, direction: DelayDirection): string {
  return direction ? `${subtitle} · ${DIRECTION_LABEL[direction]}` : subtitle;
}

/** The `hours` param naming the whole service day on a day board. */
export const WHOLE_DAY_PARAM = "all";

/**
 * The whole 4am-to-4am service day as a range, for the ranked list a week or
 * month row opens. The route page and the time-of-day filters refuse a range
 * with the same hour at both ends, so this lives here, behind its own `all`
 * param, and never reaches them.
 */
export const WHOLE_DAY: HourRange = { from: SERVICE_START_HOUR, to: SERVICE_START_HOUR };

/**
 * Whether a range is {@link WHOLE_DAY}.
 * @param hours - The range.
 * @returns True for the whole service day.
 */
export function isWholeDay(hours: HourRange): boolean {
  return hours.from === hours.to;
}

/**
 * The `hours` param for a board link, `all` for {@link WHOLE_DAY}.
 * @param hours - The range, or null for the hourly board.
 * @returns The param value, or undefined to leave it off.
 */
export function shameHoursParam(hours: HourRange | null): string | undefined {
  return hours && isWholeDay(hours) ? WHOLE_DAY_PARAM : hourRangeParam(hours);
}

/**
 * A ranked list's part of the day in a heading: "8am hour", "Morning peak" or
 * "whole day".
 * @param hours - The range.
 * @returns The label.
 */
export function shameHoursLabel(hours: HourRange): string {
  return isWholeDay(hours) ? "whole day" : hourRangeLabel(hours);
}

/** Parsed shame-page params: the active filter plus its derived view state. */
export interface ParsedShameParams {
  mode: Mode | null;
  schools: SchoolFilter;
  direction: DelayDirection;
  filter: ShameFilter;
  view: RangeWindow;
  /**
   * The part of the day the day board ranks, or null for its hourly board;
   * {@link WHOLE_DAY} for a day opened from a week or month row. Always null off
   * the day view: the week and month boards have no hours.
   */
  hours: HourRange | null;
  /** Subtitle describing the active filter ("Buses" / "All services" / …). */
  subtitle: string;
}

/**
 * Parse and validate the shame-page query params into the active filter and the
 * derived view state shared by all three boards. The subtitle names every active
 * narrowing, so a reader who arrives on a filtered link can see what is being
 * left out without reading the URL.
 * @param sp - The raw search params.
 * @returns The filter, active view, and subtitle.
 */
export function parseShameParams(sp: ShameSearchParams): ParsedShameParams {
  const mode = parseMode(sp.mode);
  const schools = parseSchoolFilter(sp.school);
  const direction = parseDelayDirection(sp.dir);
  const subtitle =
    schools === "only"
      ? "School buses"
      : mode
        ? MODE_NOUN[mode]
        : schools === "include"
          ? "All services"
          : "Buses, trains and ferries";
  const view = parseRangeWindow(sp.window);
  const hours =
    view !== "day" ? null : sp.hours === WHOLE_DAY_PARAM ? WHOLE_DAY : parseHourRange(sp.hours);
  return {
    mode,
    schools,
    direction,
    filter: { mode, schools, direction },
    view,
    hours,
    subtitle,
  };
}

/**
 * Build a shame-board URL, preserving the active mode/school filter params.
 * @param base - Base path (e.g. "/shame/trip").
 * @param nav - Window/period/day params to include.
 * @param nav.window - `week` when in week view.
 * @param nav.period - ISO week-start date when `window` is `week`.
 * @param nav.day - ISO service date for past-day day-view links.
 * @param nav.hours - Part of the day the day board ranks, or null/undefined for every hour.
 * @param filter - Active mode/school filter.
 * @param extra - Further params for the one board that reads them (the stop
 *   board's `dir`); undefined values are left off.
 * @returns The href.
 */
export function buildShameHref(
  base: string,
  nav: { window?: string; period?: string; day?: string; hours?: HourRange | null },
  filter: ShameFilter,
  extra: Record<string, string | undefined> = {},
): string {
  return buildHref(base, {
    ...extra,
    window: nav.window,
    period: nav.period,
    day: nav.day,
    hours: shameHoursParam(nav.hours ?? null),
    mode: filter.mode,
    school: schoolFilterParam(filter.schools),
  });
}

/**
 * How a ranked board's copy names its part of the day, after "trips starting".
 * @param hours - The part of the day.
 * @returns "in this hour" for a single hour, "that day" for the whole day, else "in these hours".
 */
export function hoursNoun(hours: HourRange): string {
  if (isWholeDay(hours)) return "that day";
  return (hours.from + 1) % 24 === hours.to ? "in this hour" : "in these hours";
}

/**
 * A ranked board's empty state when none of its hours has started yet today.
 * @param hours - The part of the day.
 * @returns The message.
 */
export function notStartedMessage(hours: HourRange): string {
  if (isWholeDay(hours)) return "This day has not started yet.";
  return hoursNoun(hours) === "in this hour"
    ? "This hour has not started yet."
    : "These hours have not started yet.";
}

/**
 * The link an hourly board's hour opens: the same board, ranked in full for that hour.
 * @param base - The board's path.
 * @param day - The shown day's param, or undefined for today.
 * @param hour - Auckland clock hour, 0-23.
 * @param filter - Active mode/school filter.
 * @param extra - Further params the board reads (see {@link buildShameHref}).
 * @returns The href.
 */
export function shameHourHref(
  base: string,
  day: string | undefined,
  hour: number,
  filter: ShameFilter,
  extra: Record<string, string | undefined> = {},
): string {
  return buildShameHref(base, { day, hours: singleHourRange(hour) }, filter, extra);
}

/**
 * The link a week or month board's day opens: the same board's day view, ranked
 * over that whole day.
 * @param base - The board's path.
 * @param day - The day's param, or undefined for today.
 * @param filter - Active mode/school filter.
 * @param extra - Further params the board reads (see {@link buildShameHref}).
 * @returns The href.
 */
export function shameDayListHref(
  base: string,
  day: string | undefined,
  filter: ShameFilter,
  extra: Record<string, string | undefined> = {},
): string {
  return buildShameHref(base, { day, hours: WHOLE_DAY }, filter, extra);
}

/**
 * The most off-schedule entry of a list (highest average absolute deviation). A row ranked on the
 * overnight minimum can rest on one trip, so it is passed over.
 * @param rows - The candidate rows (hours or days).
 * @returns The worst row, or null when the list has none to pick from.
 */
export function pickWorst<H extends { avg_abs_delay_sec: number; night?: boolean }>(
  rows: H[],
): H | null {
  return rows
    .filter((r) => !r.night)
    .reduce<H | null>(
      (worst, row) =>
        worst == null || row.avg_abs_delay_sec > worst.avg_abs_delay_sec ? row : worst,
      null,
    );
}

/**
 * Whether a row's average is off schedule by at least the on-time late bound, on the rounded
 * seconds the page prints.
 * @param row - The row.
 * @param row.avg_abs_delay_sec - Its average absolute deviation, seconds.
 * @returns True when the row clears the bound.
 */
export function isNotablyOff(row: { avg_abs_delay_sec: number }): boolean {
  return Math.round(row.avg_abs_delay_sec) >= ON_TIME_LATE_SEC;
}

/**
 * Whether the worst row is bad enough to crown - its average absolute deviation
 * reaches the on-time late bound, on the rounded seconds the page prints. On quiet days every entry is within the
 * on-time window, so nothing is crowned. A row ranked on the overnight minimum never is.
 * @param worst - The worst row, or null.
 * @returns True when the row clears the on-time late threshold.
 */
export function isCrownable(worst: { avg_abs_delay_sec: number; night?: boolean } | null): boolean {
  return worst != null && !worst.night && isNotablyOff(worst);
}

/** What a board crowns, for the home card that names the same thing. */
export interface CrownedRow<T> {
  /** The crowned row, or null when nothing was bad enough to crown. */
  row: T | null;
  /**
   * Whether the board ranked anything it could crown, which keeps "nothing was bad" and
   * "nothing recorded" apart on the card. Overnight rows cannot be crowned, so a view of them
   * alone is not called clear, however late they ran.
   */
  ranked: boolean;
}

/**
 * The row a day board crowns, from the rows it shows: its worst, and only when
 * that clears the late bound, which is the test the board's own badge uses. A
 * home card takes its subject from here so it never names a run, route or stop
 * the board it opens does not crown.
 * @param rows - The rows the board shows (past `filterLiveHours` on a live day).
 * @returns The crowned row and whether anything ranked.
 */
export function crownedRow<T extends { avg_abs_delay_sec: number; night?: boolean }>(
  rows: T[],
): CrownedRow<T> {
  const worst = pickWorst(rows);
  return { row: isCrownable(worst) ? worst : null, ranked: rows.some((r) => !r.night) };
}

/**
 * The row a part-of-day board crowns, from its ranked list: the first row, which
 * the query sorted worst first, and only when it clears the late bound. The
 * boards test `rows[0]` rather than re-picking, so a tie on the rounded figure
 * crowns the same row here as there.
 * @param rows - The board's ranked rows, worst first.
 * @returns The crowned row and whether anything ranked.
 */
export function crownedTop<T extends { avg_abs_delay_sec: number; night?: boolean }>(
  rows: T[],
): CrownedRow<T> {
  const top = rows[0] ?? null;
  return { row: isCrownable(top) ? top : null, ranked: rows.some((r) => !r.night) };
}
