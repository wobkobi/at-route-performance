// src/lib/stop/live-departures.ts
// What the stop page says about a departure in the next hour from the realtime
// feed: cancelled, or how far off the timetable it is running. Pure, so the
// wording and the source priority are testable without the feed or the database.

import type { ScheduledDeparture } from "@/lib/feed/at-stop-trips";
import { delayBand } from "@/lib/on-time";
import { gtfsServiceSeconds } from "@/lib/time/service-day";

/**
 * How far ahead the Live column reads. Past an hour the feed rarely knows
 * anything about a run yet, and a blank says that more honestly than "On time".
 */
export const LIVE_HORIZON_SEC = 60 * 60;

/** The most rows the "Next departures" list beside the map shows. */
export const NEXT_DEPARTURES_MAX = 5;

/** The fewest rows worth giving the list its own panel for. */
const NEXT_DEPARTURES_MIN = 2;

/**
 * Worst-routes rows that roughly fill the column beside the map on their own:
 * the map's minimum height is about six board rows, heading included.
 */
const BOARD_ROWS_FILLING_COLUMN = 6;

/** What the realtime feed says about one departure. */
export type LiveDepartureStatus =
  | { kind: "cancelled" }
  /** Signed seconds off the timetable: negative early, positive late. */
  | { kind: "delay"; delaySec: number };

/** How a live status is coloured: the on-time bands, plus plain ink and the cancelled red. */
export type LiveTone = "ontime" | "early" | "late" | "ink" | "cancelled";

/**
 * The departures still to come within {@link LIVE_HORIZON_SEC} of now, the only
 * ones the Live column fills in. A row with no time cannot be placed, so it is
 * left out rather than guessed into the window.
 * @param departures - The day's departures, in service order.
 * @param nowSeconds - Now on the day's GTFS clock (see `serviceClockNow`).
 * @param horizonSec - How far ahead to look.
 * @returns The departures from now to the horizon, in service order.
 */
export function departuresWithinHorizon(
  departures: readonly ScheduledDeparture[],
  nowSeconds: number,
  horizonSec: number = LIVE_HORIZON_SEC,
): ScheduledDeparture[] {
  return departures.filter((d) => {
    const at = d.departureTime === null ? null : gtfsServiceSeconds(d.departureTime);
    return at !== null && at >= nowSeconds && at <= nowSeconds + horizonSec;
  });
}

/**
 * Combine the three realtime sources into one status per trip. A cancellation
 * wins outright; then a prediction made for this stop itself, since the feed's
 * vehicle-level delay is read at the vehicle's next stop, which may be several
 * stops short of this one; then that vehicle delay. A trip none of them knows is
 * left out, so its Live cell stays blank.
 * @param tripIds - The trips to resolve.
 * @param sources - What each source knows.
 * @param sources.cancelled - Trips flagged cancelled on the service day.
 * @param sources.atStop - Trip id > predicted deviation at this stop, in seconds.
 * @param sources.vehicle - Trip id > the running vehicle's current deviation, in seconds.
 * @returns Trip id > status, for the trips some source knows about.
 */
export function mergeLiveStatus(
  tripIds: readonly string[],
  sources: {
    cancelled: ReadonlySet<string>;
    atStop: ReadonlyMap<string, number>;
    vehicle: ReadonlyMap<string, number>;
  },
): Map<string, LiveDepartureStatus> {
  const out = new Map<string, LiveDepartureStatus>();
  for (const id of tripIds) {
    if (sources.cancelled.has(id)) {
      out.set(id, { kind: "cancelled" });
      continue;
    }
    const delaySec = sources.atStop.get(id) ?? sources.vehicle.get(id);
    if (delaySec !== undefined) out.set(id, { kind: "delay", delaySec });
  }
  return out;
}

/**
 * A live status as a rider reads it: "Cancelled", "On time", "3 min late" or
 * "2 min early". The words count whole minutes, so anything under half a minute
 * either way reads "On time"; the colour follows the mode's on-time window, so a
 * run three minutes behind inside that window is plain ink rather than red or
 * green, which would contradict either the words or the site's own measure.
 * @param status - The departure's status.
 * @param mode - The route's mode, which sets the early tolerance.
 * @returns The text and its tone.
 */
export function liveStatusText(
  status: LiveDepartureStatus,
  mode: string,
): { text: string; tone: LiveTone } {
  if (status.kind === "cancelled") return { text: "Cancelled", tone: "cancelled" };
  const mins = Math.round(Math.abs(status.delaySec) / 60);
  const band = delayBand(status.delaySec, mode);
  if (mins === 0) return { text: "On time", tone: band === "ontime" ? "ontime" : band };
  const text = `${mins} min ${status.delaySec < 0 ? "early" : "late"}`;
  return { text, tone: band === "ontime" ? "ink" : band };
}

/** Text colour for each {@link LiveTone}. */
export const LIVE_TONE_CLASS: Record<LiveTone, string> = {
  ontime: "text-at-ontime",
  early: "text-at-early-strong",
  late: "text-at-late",
  ink: "text-at-ink",
  cancelled: "text-at-late",
};

/**
 * How many rows the "Next departures" list beside the map gets, given how long
 * the worst-routes board above it is. The list fills what the board leaves of
 * the map's height, so it shrinks as the board grows and is dropped once the
 * board fills the column itself. An estimate in rows rather than a measurement:
 * the page is rendered on the server, and a list that grows the column by a row
 * only stretches the map beside it.
 * @param boardRows - Rows on the worst-routes board (zero draws its empty note, about one row).
 * @returns The rows to show; zero hides the list.
 */
export function nextDeparturesCount(boardRows: number): number {
  const n = Math.min(NEXT_DEPARTURES_MAX, BOARD_ROWS_FILLING_COLUMN - Math.max(1, boardRows));
  return n >= NEXT_DEPARTURES_MIN ? n : 0;
}

/**
 * A platform's label as it reads under a column already headed with its noun:
 * "Platform 2" under "Platform" is "2", "Stop D" under "Stop" is "D". A label
 * that does not start with the noun is kept whole.
 * @param label - AT's label for the platform.
 * @param noun - The column's noun ("platform", "stop").
 * @returns The label to print.
 */
export function platformCellLabel(label: string, noun: string): string {
  const rest = label.slice(noun.length).trim();
  return label.toLowerCase().startsWith(`${noun.toLowerCase()} `) && rest ? rest : label;
}
