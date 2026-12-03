// src/lib/time/run-day.ts
// The service date one run belongs to. Every reading of a run must carry one
// day, even when the run crosses the boundary hour, so the day is derived once
// per run at ingest and stamped on every row. Pure: no database, no clock.
import { groupBy } from "@/lib/collections";
import type { Trip } from "@/lib/feed/at";
import {
  dashedDate,
  isRealDate,
  MS_PER_DAY,
  MS_PER_HOUR,
  nzServiceDayRange,
  nzServiceDayString,
  RUN_TAIL_HOURS,
  SEC_PER_DAY,
  SERVICE_START_HOUR,
  serviceDayClockInstant,
  shiftDays,
} from "@/lib/time/service-day";
import { gtfsTimeSeconds, tripIdStartSeconds } from "@/lib/trip/id";

/**
 * AT's own `start_date` as a service date, accepted only when it is eight
 * digits and a real calendar date: `Date.UTC` would silently normalise
 * "20260931" onto 1 October.
 * @param startDate - The trip descriptor's `start_date`.
 * @returns The date as `YYYY-MM-DD`, or null when absent or malformed.
 */
export function parseStartDate(startDate: string | undefined): string | null {
  const ymd = dashedDate(startDate);
  return ymd !== null && isRealDate(ymd) ? ymd : null;
}

/**
 * The site's service date for a run AT dates itself: the departure instant
 * (AT's calendar date plus the start clock, which may pass 24:00) put through
 * the boundary-hour rule. AT files an 02:05 run under the calendar date it
 * leaves on, while the site's day runs 04:00 to 04:00, so that run belongs to
 * the previous service date. Shared by {@link runServiceDate} and
 * {@link cancelledServiceDate}, so a run's readings and its cancellation land
 * on the same day.
 * @param declared - AT's `start_date` as `YYYY-MM-DD`.
 * @param sec - The run's start in seconds past that date's midnight.
 * @param startHour - The boundary hour the answer is expressed in.
 * @returns The service date as `YYYY-MM-DD`.
 */
function declaredRunServiceDate(declared: string, sec: number, startHour: number): string {
  // Start hour 0 makes the range start the plain Auckland midnight of the date.
  const departure = new Date(nzServiceDayRange(declared, 0).start.getTime() + sec * 1000);
  return nzServiceDayString(departure, startHour);
}

/**
 * The NZ service date a run belongs to. AT's own `start_date` anchors it: when
 * AT reuses a trip id against a later block it still dates that block itself,
 * so the readings file under the day AT is reporting rather than the day the
 * schedule times suggest. The run's start (`start_time`, else the trip id's
 * start seconds) is placed on that date and put through the boundary-hour rule,
 * so an 00:00-03:59 run AT dates on the calendar day it leaves joins the
 * previous service day, as a `24:xx` run on the previous date already does.
 * With no start to place, AT's date stands. Without `start_date`, fall back to
 * the service day of the run's earliest scheduled stop.
 * @param trip - The GTFS-RT trip descriptor.
 * @param runStart - The earliest `scheduledAt` among the run's stop rows.
 * @param startHour - The service day's boundary hour.
 * @returns The service date as `YYYY-MM-DD`.
 */
export function runServiceDate(
  trip: Trip,
  runStart: Date,
  startHour: number = SERVICE_START_HOUR,
): string {
  const declared = parseStartDate(trip.start_date);
  if (declared === null) return nzServiceDayString(runStart, startHour);
  const sec = gtfsTimeSeconds(trip.start_time) ?? tripIdStartSeconds(trip.trip_id);
  return sec === null ? declared : declaredRunServiceDate(declared, sec, startHour);
}

/**
 * Last-resort service date for a row with no run to group it with. The trip
 * id's third segment is the run's scheduled start in seconds past the GTFS
 * reference, so `floor(sec / 86400)` is how many calendar days that start sits
 * past its service date; {@link tripIdStartSeconds} caps at 48 h, so the offset
 * is only ever 0 or 1. Only the migrations need this: ingest always has the
 * run's own rows.
 * @param tripId - AT GTFS trip id.
 * @param at - An instant inside the run.
 * @returns The service date as `YYYY-MM-DD`, or null when the id has another shape.
 */
export function tripIdServiceDate(tripId: string, at: Date): string | null {
  const sec = tripIdStartSeconds(tripId);
  if (sec === null) return null;
  // Start hour 0 gives the plain Auckland calendar date of the instant.
  return shiftDays(nzServiceDayString(at, 0), -Math.floor(sec / SEC_PER_DAY));
}

/** One stored row, for the straddler fold. */
export interface RunRowDate {
  id: string;
  tripId: string;
  scheduledAt: Date;
  /** The date the plain per-row rule gave it. */
  serviceDate: string;
}

/**
 * Fold a run's readings onto the date of its earliest reading, so a run that
 * crosses the boundary hour carries one day. Rows further than `tailHours` from
 * the run's own minimum keep their own date: a reused trip id must not drag a
 * whole day's readings onto one date. On clean data that guard never fires - no
 * run in the whole of 15 September spanned more than 104 minutes across 15,364
 * runs - which is exactly why the caller should log loudly when it does.
 * @param rows - Every stored row of one or more runs, in any order.
 * @param tailHours - How far past a run's first reading still belongs to it.
 * @returns Row id to corrected service date, for the rows that need changing.
 */
export function foldRunDates(
  rows: readonly RunRowDate[],
  tailHours: number = RUN_TAIL_HOURS,
): Map<string, string> {
  const byTrip = groupBy(rows, (r) => r.tripId);
  const out = new Map<string, string>();
  for (const list of byTrip.values()) {
    const first = list.reduce((a, b) => (a.scheduledAt <= b.scheduledAt ? a : b));
    const tailEnd = first.scheduledAt.getTime() + tailHours * MS_PER_HOUR;
    for (const row of list) {
      if (row.serviceDate === first.serviceDate) continue;
      if (row.scheduledAt.getTime() > tailEnd) continue;
      out.set(row.id, first.serviceDate);
    }
  }
  return out;
}

/**
 * How long after its own departure a cancellation flag can still be raised
 * against that run. The two directions need different tolerances, because AT
 * flags a run well before it leaves and sometimes hours after it should have:
 * across the stored flags a genuine late flag trails its departure by at most
 * 6h45m, the longest lead on a run later the same day is 12h40m, and the
 * earliest flags for the next day's run trail by 12h50m. Ten hours separates
 * those two populations with over an hour of clear air on either side. A
 * symmetric half-day window does not separate them at all: the leads run
 * unbroken from 11h to 12h40m, so a twelve-hour cut falls inside a cluster and
 * files every run above it a day early.
 */
const MAX_FLAG_LAG_MS = 10 * MS_PER_HOUR;

/** A cancelled run, as ingest sees it live and as the restamp reads it back. */
export interface CancelledRun {
  tripId: string;
  /** GTFS-RT `start_time` (`HH:MM:SS`), null when ingest captured none. */
  startTime: string | null;
  /** GTFS-RT `start_date` (`YYYYMMDD`), when the feed sends one. */
  startDate?: string | undefined;
  /** When ingest first saw the flag. */
  detectedAt: Date;
}

/**
 * The service date a cancelled run belongs to. When AT sends `start_date`, the
 * run's departure (that date plus the start time, or the trip id's start
 * seconds) goes through the boundary-hour rule, so an 02:05 run AT dates 3 Dec
 * counts towards 2 Dec like the rest of that night; with no start to place it,
 * AT's date stands. Without `start_date` there are no rows to take a run start
 * from: the anchor is when the flag was seen. AT raises a flag anywhere from half a day before a run to
 * several hours after it should have left, so the service day in progress at
 * detection is only the first guess; the captured start time (or the start
 * seconds in the trip id) then moves the run to the neighbouring day whenever
 * the gap to that day's departure places it there.
 *
 * Deliberately blind to any service date already stored against the run: that
 * stamp is the boundary-hour label of `detectedAt` and so says nothing new,
 * while reading it would make a second pass of the restamp disagree with the
 * first.
 * @param flag - The cancelled run.
 * @param startHour - The boundary hour the answer is expressed in.
 * @returns The service date as `YYYY-MM-DD`.
 */
export function cancelledServiceDate(
  flag: CancelledRun,
  startHour: number = SERVICE_START_HOUR,
): string {
  const sec = gtfsTimeSeconds(flag.startTime) ?? tripIdStartSeconds(flag.tripId);
  const declared = parseStartDate(flag.startDate);
  if (declared !== null) {
    return sec === null ? declared : declaredRunServiceDate(declared, sec, startHour);
  }
  const day = nzServiceDayString(flag.detectedAt, startHour);
  if (sec === null) return day;
  const departure = serviceDayClockInstant(nzServiceDayRange(day, startHour).start, sec, startHour);
  const ahead = departure.getTime() - flag.detectedAt.getTime();
  // The two edges sit a day apart, so exactly one service day can hold the run:
  // a departure further past than the lag allowance is the next day's run, and
  // one beyond the lead that allowance leaves over is the previous day's.
  if (ahead < -MAX_FLAG_LAG_MS) return shiftDays(day, 1);
  if (ahead >= MS_PER_DAY - MAX_FLAG_LAG_MS) return shiftDays(day, -1);
  return day;
}
