// src/lib/feed/at-stop-trips.ts
// Finds scheduled departures at a stop for a service date: from the stored timetable
// when it covers the date, else from AT's GTFS v3 feed. Says which of four things
// happened, because on AT's endpoint they
// are not distinguishable from the response alone: a 404 is returned alike for a
// stop that does not exist, a stop with nothing scheduled in the window, and a
// date AT no longer publishes a timetable for.

import { SIX_HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { readStoredDepartures } from "@/lib/data/timetable";
import { readFallback } from "@/lib/db";
import { AtHttpError, getJson } from "@/lib/feed/at-static";
import { type FeedWindow, getFeedWindow, insideFeedWindow } from "@/lib/feed/at-versions";
import { unstable_cache } from "@/lib/mem-cache";
import { gtfsServiceSeconds, nzServiceDayString, SERVICE_START_HOUR } from "@/lib/time/service-day";

// Raw GTFS attributes from AT v3 /stops/{id}/stoptrips. The key set is exactly
// this on every row.
export interface StopTripAttr {
  trip_id: string;
  route_id: string;
  stop_id: string;
  trip_headsign?: string | null;
  /** AT's own words for where this departure goes, shouted in caps on buses. */
  stop_headsign?: string | null;
  direction_id?: number | null;
  /** 0 when a rider can board here; 1 when the vehicle only sets down. */
  pickup_type?: number | null;
  drop_off_type?: number | null;
  // "HH:MM:SS"; may exceed 23:59:59 for post-midnight GTFS extended times.
  departure_time?: string | null;
  [key: string]: unknown;
}

/** One boardable departure from a stop, as the board renders it. */
export interface ScheduledDeparture {
  tripId: string;
  routeId: string;
  /** The platform it leaves from, since a station is fetched in one call. */
  stopId: string;
  /** `trip_headsign`: the spelled-out "<origin> To <destination> Via <road>". */
  headsign: string | null;
  /** `stop_headsign`: AT's short form, the fallback for a loop or Link service. */
  stopHeadsign: string | null;
  directionId: number | null;
  departureTime: string | null;
}

/**
 * What a departures lookup produced. The three failures are separate states
 * rather than an empty list because they mean different things to a reader, and
 * AT answers all of them with the same 404 body.
 */
export type StopDepartures =
  | {
      status: "ok";
      departures: ScheduledDeparture[];
      /** Routes that call here whose times could not be read, as versioned route ids. */
      missingRoutes?: string[];
    }
  | { status: "no-service" }
  | { status: "outside-feed"; window: FeedWindow }
  | { status: "unavailable" };

/** How long today's timetable at a stop is held, in seconds. */
const HALF_HOUR_SEC = 1800;

/** AT's own bounds on the stoptrips hour filters: both are 1 to 30 inclusive. */
const MIN_START_HOUR = 1;
const MAX_HOUR_RANGE = 30;

/**
 * The stoptrips window covering one whole service day, in GTFS extended hours. The range is AT's
 * maximum, not a measured tail: a 24-hour window drops genuine 28:00:00 departures. The `Math.max`
 * guards against AT rejecting `start_hour=0` with a 400.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The date and hour filters for one stoptrips call.
 */
export function serviceDayWindow(date: string): {
  date: string;
  startHour: number;
  hourRange: number;
} {
  return {
    date,
    startHour: Math.max(MIN_START_HOUR, SERVICE_START_HOUR),
    hourRange: MAX_HOUR_RANGE,
  };
}

/**
 * Order departures through the service day, 4am first: by
 * {@link gtfsServiceSeconds}, so a post-midnight "00:30:00" follows "23:50:00"
 * rather than opening the list. Departures with no time go last.
 *
 * AT returns the rows already in this order, including across every platform of
 * a station, but that is measured rather than promised, so the sort stays.
 * @param a - One departure.
 * @param b - The other.
 * @returns Negative, zero or positive, for `Array.prototype.sort`.
 */
export function byServiceDeparture(a: ScheduledDeparture, b: ScheduledDeparture): number {
  const at = a.departureTime ? gtfsServiceSeconds(a.departureTime) : null;
  const bt = b.departureTime ? gtfsServiceSeconds(b.departureTime) : null;
  if (at === null) return bt === null ? 0 : 1;
  if (bt === null) return -1;
  return at - bt;
}

/**
 * Fetch a stop's boardable departures for a service date. The id must be AT's full versioned id (the
 * base id answers 404); a parent station id answers for every platform under it. Set-down-only rows
 * are dropped, which also removes the only reason a trip appeared twice.
 * @param stopId - AT stop id, with its version suffix.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The boardable departures, or "no-service" when AT has none.
 * @throws {Error} When AT cannot be reached or answers anything but 404.
 */
async function queryStopTrips(
  stopId: string,
  date: string,
): Promise<ScheduledDeparture[] | "no-service"> {
  const window = serviceDayWindow(date);
  let page;
  try {
    page = await getJson<StopTripAttr>(`/stops/${encodeURIComponent(stopId)}/stoptrips`, {
      "filter[date]": window.date,
      "filter[start_hour]": String(window.startHour),
      "filter[hour_range]": String(window.hourRange),
    });
  } catch (err) {
    // Read the status, not the message: the message carries the URL, so a stop
    // id such as "1404" made every failure there look like an empty schedule.
    if (err instanceof AtHttpError && err.status === 404) return "no-service";
    throw err;
  }
  if (!page) return "no-service";

  return page.data
    .filter((d) => d.attributes.pickup_type === 0)
    .map((d) => ({
      tripId: d.attributes.trip_id,
      routeId: d.attributes.route_id,
      stopId: d.attributes.stop_id,
      headsign: d.attributes.trip_headsign ?? null,
      stopHeadsign: d.attributes.stop_headsign ?? null,
      directionId: d.attributes.direction_id ?? null,
      departureTime: d.attributes.departure_time ?? null,
    }))
    .sort(byServiceDeparture);
}

/**
 * Cache TTL for a stop's departures on a service date: thirty minutes while the date is today or later,
 * six hours once past. This is the printed timetable, not live times, so it can be held that long, and
 * each stop opened costs one AT call per TTL. "Today" is the NZ service date, not the UTC date, which differs from midnight UTC
 * to 4am NZ.
 * @param date - Service date as `YYYY-MM-DD`.
 * @param now - The current instant (injectable for tests).
 * @returns The TTL in seconds.
 */
export function stopTripsTtl(date: string, now: Date = new Date()): number {
  return date >= nzServiceDayString(now) ? HALF_HOUR_SEC : SIX_HOUR_REVALIDATE;
}

/**
 * AT's own answer for a stop's departures, and which of the four states applies. A date outside AT's
 * published window is answered without calling AT, since the 404 would read as "nothing runs here".
 * Only a real answer is cached; a failure throws through the cache so it retries on the next render.
 * @param stopId - AT stop id, with its version suffix.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The departures, or the state that stopped them being read.
 */
async function askForDepartures(stopId: string, date: string): Promise<StopDepartures> {
  const window = await getFeedWindow();
  if (window !== null && !insideFeedWindow(window, date)) {
    return { status: "outside-feed", window };
  }
  try {
    const result = await unstable_cache(
      () => queryStopTrips(stopId, date),
      ["stop-trips-v2", stopId, date],
      { revalidate: stopTripsTtl(date) },
    )();
    return result === "no-service"
      ? { status: "no-service" }
      : { status: "ok", departures: result };
  } catch {
    // Deliberately not logged through the database marker: an AT outage is an
    // ordinary state the page renders, and logging it there would bury the
    // signal that marker exists for.
    return { status: "unavailable" };
  }
}

/**
 * A stop's departures for a service date, and which of the four states applies. The stored
 * timetable answers first. AT is asked only when it does not cover the date, or when a route it
 * leaves out (a school route) calls here; if AT cannot answer then, the stored
 * departures stand and the routes they lack are named.
 * @param stopId - AT stop id, with its version suffix.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The departures, or the state that stopped them being read.
 */
export async function getStopDepartures(stopId: string, date: string): Promise<StopDepartures> {
  const stored = await unstable_cache(
    async () => {
      const found = await readStoredDepartures(stopId, date);
      return found && { ...found, departures: found.departures.sort(byServiceDeparture) };
    },
    ["stored-departures-v1", stopId, date],
    { revalidate: stopTripsTtl(date) },
  )().catch(readFallback("stored-departures", null));
  if (!stored) return askForDepartures(stopId, date);
  const { departures, missingRoutes } = stored;
  if (missingRoutes.length === 0) return { status: "ok", departures };
  const asked = await askForDepartures(stopId, date);
  if (asked.status === "ok") return asked;
  if (asked.status === "no-service") return { status: "ok", departures };
  // With nothing else to show, "no departures" would be a claim the missing routes may break.
  return departures.length === 0
    ? { status: "unavailable" }
    : { status: "ok", departures, missingRoutes };
}
