// src/lib/data/timetable.ts
// Departures read from the stored timetable (src/lib/feed/timetable-sync.ts), at no cost in
// AT calls.
import { aggregateRows } from "@/lib/data/raw";
import { HOUR_REVALIDATE } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import type { ScheduledDeparture } from "@/lib/feed/at-stop-trips";
import { runsOn } from "@/lib/feed/gtfs-timetable";
import { getStoredTimetable, NO_DEPART, type StoredTimetable } from "@/lib/feed/timetable-sync";
import { unstable_cache } from "@/lib/mem-cache";
import { SEC_PER_HOUR, SERVICE_START_HOUR } from "@/lib/time/service-day";

/** Last hour a service day's departures run to, matching the 30 hours AT's own lookup covers. */
const LAST_HOUR = SERVICE_START_HOUR + 30;

/** A stop's departures on a day, from the stored timetable. */
export interface StoredDepartures {
  departures: ScheduledDeparture[];
  /** Routes known to call here that the timetable leaves out, as versioned route ids. */
  missingRoutes: string[];
}

/** One call of a stored trip. */
export interface StoredCall {
  stopId: string;
  /** "HH:MM:SS" on the GTFS clock, or null for a stop with no time. */
  departureTime: string | null;
}

/**
 * Write GTFS seconds as AT does.
 * @param sec - Seconds on the GTFS clock.
 * @returns "HH:MM:SS", with hours past 23 after midnight.
 */
export function gtfsTime(sec: number): string {
  const parts = [Math.floor(sec / SEC_PER_HOUR), Math.floor(sec / 60) % 60, sec % 60];
  return parts.map((n) => String(n).padStart(2, "0")).join(":");
}

/** The fields of a stored trip a departure is built from. */
interface TimetableRow {
  tripId: string;
  routeId: string;
  headsign: string | null;
  directionId: number | null;
  stopIds: string[];
  departs: number[];
  pickups: number[];
  stopHeadsigns: string[];
}

/**
 * The boardable departures a trip makes from a stop. A loop or a trip that comes back past the
 * stop gives one per call.
 * @param row - The stored trip.
 * @param stopIds - The stop's id, or every platform's for a station.
 * @returns Its departures there, in stop order.
 */
export function departuresOf(
  row: TimetableRow,
  stopIds: ReadonlySet<string>,
): ScheduledDeparture[] {
  return row.stopIds.flatMap((stopId, i) => {
    const sec = row.departs[i] ?? NO_DEPART;
    if (!stopIds.has(stopId) || row.pickups[i] !== 0) return [];
    if (sec < SERVICE_START_HOUR * SEC_PER_HOUR || sec >= LAST_HOUR * SEC_PER_HOUR) return [];
    return {
      tripId: row.tripId,
      routeId: row.routeId,
      stopId,
      headsign: row.headsign,
      stopHeadsign: row.stopHeadsigns[i] || null,
      directionId: row.directionId,
      departureTime: gtfsTime(sec),
    };
  });
}

/**
 * The routes a timetable leaves out that call at a stop, by the stops the nightly sync looked up
 * for them or by a bus recorded here.
 * @param timetable - The timetable in use.
 * @param stopIds - The stop's id, or every platform's for a station.
 * @returns Versioned route ids.
 */
async function missingRoutesAt(timetable: StoredTimetable, stopIds: string[]): Promise<string[]> {
  if (timetable.missingRoutes.length === 0) return [];
  // Grouped by the database: Prisma's `distinct` would fetch every arrival first.
  const [listed, recorded] = await Promise.all([
    aggregateRows<{ _id: string }>("LeftOutPattern", [
      { $match: { stopIds: { $in: stopIds }, routeId: { $in: timetable.missingRoutes } } },
      { $group: { _id: "$routeId" } },
    ]),
    aggregateRows<{ _id: string }>("ArrivalEvent", [
      { $match: { routeId: { $in: timetable.missingRoutes }, stopId: { $in: stopIds } } },
      { $group: { _id: "$routeId" } },
    ]),
  ]);
  return [...new Set([...listed, ...recorded].map((r) => r._id))];
}

/**
 * A stop's boardable departures for a service date from the stored timetable, in no order.
 * @param stopId - AT stop id with its version suffix; a parent station's covers its platforms.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The departures, or null when no stored timetable covers the date or the stop.
 */
export async function readStoredDepartures(
  stopId: string,
  date: string,
): Promise<StoredDepartures | null> {
  let timetable = await getStoredTimetable();
  // The nightly sync deletes the old timetable's rows once it has switched, so a read that
  // straddles the switch finds nothing under the old key and is made again under the new one.
  for (let tries = 0; timetable && tries < 3; tries++) {
    const found = await readFrom(timetable, stopId, date);
    const now = await getStoredTimetable();
    if (now?.feed === timetable.feed) return found;
    timetable = now;
  }
  return null;
}

/**
 * {@link readStoredDepartures} from one timetable.
 * @param timetable - The timetable to read.
 * @param stopId - AT stop id with its version suffix.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns The departures, or null when it does not cover the date or never calls at the stop.
 */
async function readFrom(
  timetable: StoredTimetable,
  stopId: string,
  date: string,
): Promise<StoredDepartures | null> {
  if (date < timetable.start || date > timetable.end) return null;
  const [platforms, services] = await Promise.all([
    prisma.stop.findMany({ where: { parentStation: stopId }, select: { id: true } }),
    prisma.timetableService.findMany({ where: { feed: timetable.feed } }),
  ]);
  const stopIds = [stopId, ...platforms.map((p) => p.id)];
  const running = services
    .filter((s) => runsOn({ ...s, id: s.serviceId }, date))
    .map((s) => s.serviceId);
  const [rows, missingRoutes] = await Promise.all([
    // Raw, because Prisma writes `hasSome` as an `$expr`, which cannot use the index on the list.
    aggregateRows<TimetableRow>("TripTimetable", [
      {
        $match: {
          feed: timetable.feed,
          stopIds: { $in: stopIds },
          serviceId: { $in: running },
        },
      },
      { $project: { _id: 0, feed: 0, serviceId: 0 } },
    ]),
    missingRoutesAt(timetable, stopIds),
  ]);
  if (rows.length === 0) {
    // A stop no trip ever calls at is one this timetable does not know (its id changed, or only
    // school buses use it), which must not read as a day with no service.
    const any = await aggregateRows(
      "TripTimetable",
      [
        { $match: { feed: timetable.feed, stopIds: { $in: stopIds } } },
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
      1,
    );
    if (any.length === 0) return null;
  }
  const wanted = new Set(stopIds);
  return { departures: rows.flatMap((row) => departuresOf(row, wanted)), missingRoutes };
}

/**
 * Which of some stops the timetable in use calls at, on any day it covers. Read from every trip,
 * since the stored route patterns keep only each route's commonest and miss a platform used by a
 * few. School routes are not in it, so the stops the nightly sync looked up for them count too.
 * @param stopIds - Raw stop ids.
 * @returns The ids a trip calls at, or null when no timetable is stored or it was swapped mid-read.
 */
export async function readTimetabledStops(stopIds: string[]): Promise<string[] | null> {
  const timetable = await getStoredTimetable();
  if (!timetable) return null;
  const [timed, leftOut] = await Promise.all([
    aggregateRows<{ _id: string }>("TripTimetable", [
      { $match: { feed: timetable.feed, stopIds: { $in: stopIds } } },
      { $project: { stopIds: { $setIntersection: ["$stopIds", stopIds] } } },
      { $unwind: "$stopIds" },
      { $group: { _id: "$stopIds" } },
    ]),
    aggregateRows<{ _id: string }>("LeftOutPattern", [
      { $match: { stopIds: { $in: stopIds } } },
      { $unwind: "$stopIds" },
      { $match: { stopIds: { $in: stopIds } } },
      { $group: { _id: "$stopIds" } },
    ]),
  ]);
  // The nightly sync deletes the old rows once it has switched, so a swap reads as no trips.
  if ((await getStoredTimetable())?.feed !== timetable.feed) return null;
  const called = new Set([...timed, ...leftOut].map((r) => r._id));
  return stopIds.filter((s) => called.has(s));
}

/**
 * {@link readTimetabledStops}, held for an hour.
 * @param id - Canonical station id, keying the cache with the stops asked about.
 * @param stopIds - Raw stop ids.
 * @returns The ids a trip calls at, or null when the timetable cannot say.
 */
export async function getTimetabledStops(id: string, stopIds: string[]): Promise<string[] | null> {
  return unstable_cache(
    () => readTimetabledStops(stopIds),
    ["timetabled-stops-v2", id, stopIds.join(",")],
    { revalidate: HOUR_REVALIDATE },
  )();
}

/**
 * A trip's calls from the stored timetable.
 * @param tripId - AT trip id.
 * @returns The calls in stop order, or null when the timetable does not hold the trip.
 */
export async function readStoredTrip(tripId: string): Promise<StoredCall[] | null> {
  const timetable = await getStoredTimetable();
  if (!timetable) return null;
  const row = await prisma.tripTimetable.findUnique({
    where: { id: `${timetable.feed}|${tripId}` },
    select: { stopIds: true, departs: true },
  });
  if (!row) return null;
  return row.stopIds.map((stopId, i) => {
    const sec = row.departs[i] ?? NO_DEPART;
    return { stopId, departureTime: sec === NO_DEPART ? null : gtfsTime(sec) };
  });
}

/**
 * Where a route's trips on a service date start and end, from the stored timetable.
 * @param routeIds - The route's versioned ids.
 * @param startStops - Stops its trips can start from, so the read uses the index on stops.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns Each distinct pair of first and last raw stop ids, or null when no stored timetable
 *   covers the date or the route.
 */
export async function readRouteTripEnds(
  routeIds: string[],
  startStops: string[],
  date: string,
): Promise<[string, string][] | null> {
  const timetable = await getStoredTimetable();
  if (!timetable || date < timetable.start || date > timetable.end) return null;
  // A route the zip leaves out has no trips stored, which must not read as none running.
  if (timetable.missingRoutes.some((id) => routeIds.includes(id))) return null;
  const services = await prisma.timetableService.findMany({ where: { feed: timetable.feed } });
  const running = services
    .filter((s) => runsOn({ ...s, id: s.serviceId }, date))
    .map((s) => s.serviceId);
  const rows = await aggregateRows<{ first: string; last: string }>("TripTimetable", [
    {
      $match: {
        feed: timetable.feed,
        stopIds: { $in: startStops },
        serviceId: { $in: running },
        routeId: { $in: routeIds },
      },
    },
    {
      $group: {
        _id: { first: { $first: "$stopIds" }, last: { $last: "$stopIds" } },
      },
    },
    { $project: { _id: 0, first: "$_id.first", last: "$_id.last" } },
  ]);
  // Nothing found is as likely a timetable swapped mid-read as a day with no service.
  return rows.length === 0 ? null : rows.map((r) => [r.first, r.last]);
}
