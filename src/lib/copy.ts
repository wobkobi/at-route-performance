// src/lib/copy.ts
// Strings that appear on more than one surface. A name or a caveat with several
// copies drifts, and the drift reaches a reader before it reaches a reviewer.
// Glossary: one scheduled journey is a "trip" in all user copy, never a "run" or a "service".

import { ON_TIME_LATE_SEC, earlyToleranceFor } from "@/lib/on-time";
import { MIN_BOARD_EVENTS } from "@/lib/rankings";

/**
 * The site's name, for the masthead, the footer lockup, the tab title and the
 * share cards.
 *
 * "AT" stays abbreviated on purpose. The data is Auckland Transport's and the
 * abbreviation credits it, but the site is not theirs - the footer says as much -
 * so expanding it here would claim more than is true.
 */
export const SITE_NAME = "AT Route Performance";

/** The site's one-line description: the layout's default and the home page's tab and card. */
export const SITE_DESCRIPTION =
  "How close Auckland's buses, trains and ferries run to their timetable, measured every day.";

/**
 * Who chose the on-time window, for every surface that states its bounds.
 *
 * Auckland Transport publishes the schedule; the window a run is judged against
 * is this site's own. Stated bare, under an AT logo and a "Data (c) Auckland
 * Transport" footer, it reads as AT's own standard, which would put a number
 * in AT's mouth that AT never said. README.md has always drawn the line; no
 * surface a reader sees ever did.
 */
export const ON_TIME_WINDOW_NOTE = "That window is this site's choice, not AT's.";

/**
 * The on-time window's edges in whole minutes.
 * @param mode - The mode whose window applies; omitted, the bus and train window.
 * @returns How early and how late a run can be and still count as on time.
 */
export function onTimeWindowMinutes(mode?: string): { early: number; late: number } {
  return {
    early: Math.round(earlyToleranceFor(mode ?? "") / 60),
    late: Math.round(ON_TIME_LATE_SEC / 60),
  };
}

/**
 * The on-time window as words.
 * @param mode - The mode whose window applies. Omit it on a surface that mixes
 *   modes: it then takes the bus and train window, which is the tighter one.
 * @returns "1 min early to 5 min late", or "5 min either way" when the mode's
 *   window is symmetric.
 */
export function onTimeWindowPhrase(mode?: string): string {
  const { early, late } = onTimeWindowMinutes(mode);
  return early === late ? `${late} min either way` : `${early} min early to ${late} min late`;
}

/**
 * The window, what sits outside it and whose choice it is, for every surface
 * that states the bounds - a board caption and the on-time popover said the
 * same thing in two wordings, and a reader who met both had to work out whether
 * they meant the same window.
 * @param mode - The mode whose window applies, or undefined on a surface that
 *   mixes modes, which names the ferry window as an aside.
 * @returns The sentence.
 */
export function onTimeWindowSentence(mode?: string): string {
  const ferries = mode === undefined ? ` (ferries: ${onTimeWindowPhrase("FERRY")})` : "";
  return `On time means ${onTimeWindowPhrase(mode)}${ferries}. Early and late are both off schedule. ${ON_TIME_WINDOW_NOTE}`;
}

/**
 * The caption under a board ranked on how far off schedule a route ran. Its
 * colours report direction only, so it says so before naming the window the
 * reliable board beside it counts against.
 */
export const OFF_SCHEDULE_CAPTION = `Ranked by average time off the timetable, either way; the colour shows which way. ${onTimeWindowSentence()}`;

/**
 * Caption for the reliable board, whose column is the on-time share itself.
 * Names the window rather than pointing at the other board's caption, so it
 * still reads on a phone, where the two boards are stacked rather than paired.
 */
export const ON_TIME_SHARE_CAPTION = "Share of arrivals inside the on-time window";

/**
 * The note beside an Arrivals figure whose on-time and average figures also
 * count the stops cancelled trips missed. Arrivals itself counts only what was
 * read, so the note says what else the figures beside it take in.
 * @param missed - Missed stops counted as waits.
 * @returns The note, or null when no stop was missed.
 */
export function missedStopsNote(missed: number | undefined): string | null {
  if (!missed) return null;
  const n = missed.toLocaleString("en-NZ");
  return `+${n} missed ${missed === 1 ? "stop" : "stops"} counted as waits`;
}

/**
 * The note under an arrivals count too thin to rank, naming the bar the boards
 * hold a route to, so a figure off a handful of readings is read as one.
 * @param measured - The arrivals measured.
 * @returns "Small sample, under 100 arrivals", or null at or over the bar or with none.
 */
export function smallSampleNote(measured: number): string | null {
  return measured > 0 && measured < MIN_BOARD_EVENTS
    ? `Small sample, under ${MIN_BOARD_EVENTS} arrivals`
    : null;
}

/**
 * Footnote for a table whose Arrivals column counts measured readings while its
 * on-time and average columns also take in the stops cancelled trips missed.
 */
export const MEASURED_ARRIVALS_COPY =
  "Arrivals counts the readings measured; the on-time and average figures also count each stop a cancelled trip missed.";

/**
 * The trailing clause of a page description, naming whose schedule and whose
 * threshold in the one breath that used to name only the schedule.
 *
 * Pairs with {@link ON_TIME_WINDOW_NOTE}: this is the short form for metadata,
 * where a description is also the share card's subtitle and a search snippet.
 */
export const MEASURED_AGAINST =
  "against AT's published schedule, on this site's own on-time window.";

/**
 * What a "day" means on every page that shows one.
 *
 * The 4am boundary decides which day a 1am run is counted in, which is the
 * difference between a late-night service reading as tonight's failure or
 * yesterday's. It was explained only in the day stepper's `title`, so a phone -
 * where there is no hover at all - had no way to ask. Stated in the footer,
 * which is on every page; the stepper keeps its own dated version for a reader
 * who does hover.
 */
export const SERVICE_DAY_NOTE =
  "A service day runs 4am to 4am, so a trip after midnight counts towards the day before.";
