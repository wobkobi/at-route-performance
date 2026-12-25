// src/lib/feed/gtfs-timetable.ts
// Reads the whole timetable out of AT's GTFS zip: every trip's calls, and the days each trip
// runs. `stop_times.txt` is ~1.2 million rows, so its columns are held as numbers in typed
// arrays (about 20 bytes a row) and turned back into one trip's lists at a time.
import { csvRecords } from "@/lib/feed/csv";
import { LineReader, streamStopTimes } from "@/lib/feed/gtfs-stop-ends";
import { dashedDate, weekdayOf } from "@/lib/time/service-day";
import { gtfsTimeSeconds } from "@/lib/trip/id";
import { strFromU8, unzipSync } from "fflate";
import { createHash } from "node:crypto";

/** The days one GTFS service runs. */
export interface ServiceDays {
  id: string;
  /** Weekdays it runs, 0 for Sunday to 6 for Saturday, as `weekdayOf` numbers them. */
  weekdays: number[];
  /** First and last date the weekdays apply, `YYYY-MM-DD`; the added dates can fall outside. */
  start: string;
  end: string;
  /** Dates it runs beyond its weekdays, such as a holiday timetable. */
  added: string[];
  /** Dates it does not run although its weekday matches, such as a public holiday. */
  removed: string[];
}

/** One trip's calls in stop order; the four lists line up. */
export interface TripCalls {
  tripId: string;
  stopIds: string[];
  /** Scheduled departures, GTFS seconds; null for a stop with no time. */
  departs: (number | null)[];
  /** `pickup_type` per call: 0 when a rider can board there. */
  pickups: number[];
  /** `stop_headsign` per call, "" when blank. */
  stopHeadsigns: string[];
}

/** One trip's fixed details, from `trips.txt`. */
export interface TimetableTrip {
  id: string;
  routeId: string;
  serviceId: string;
  headsign: string | null;
  directionId: number | null;
}

/** A timetable without its calls, which {@link readCalls} reads. */
export interface Timetable {
  /**
   * Short hash of the zip. The version string alone would miss a file AT changed without
   * renaming the version, and it is long enough to swell an index it leads.
   */
  feed: string;
  /** AT's own version string. */
  version: string;
  /** First and last service date covered, `YYYY-MM-DD`. */
  start: string;
  end: string;
  services: ServiceDays[];
  trips: Map<string, TimetableTrip>;
}

/** GTFS weekday columns, indexed as `weekdayOf` numbers the days. */
const WEEKDAY_COLUMNS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** Stands for a blank departure time in the column of seconds. */
const NO_TIME = -1;

/** Rows the columns start with room for; they double when full. */
const FIRST_CAPACITY = 1 << 16;

/** Numbers standing for repeated strings, so a million rows hold each stop id once. */
class Names {
  readonly list: string[] = [];
  private readonly ids = new Map<string, number>();

  /**
   * The number for a string, giving it the next one when it is new.
   * @param name - The string.
   * @returns Its number, the index into {@link Names.list}.
   */
  idOf(name: string): number {
    let id = this.ids.get(name);
    if (id === undefined) {
      id = this.list.length;
      this.ids.set(name, id);
      this.list.push(name);
    }
    return id;
  }
}

/** Reads every row of `stop_times.txt` into number columns. */
export class TimetableReader extends LineReader {
  private cols: Record<"trip" | "stop" | "seq" | "dep" | "arr" | "pickup" | "sign", number> | null =
    null;
  private readonly tripNames = new Names();
  private readonly stopNames = new Names();
  private readonly signs = new Names();
  private size = 0;
  private trip = new Int32Array(FIRST_CAPACITY);
  private stop = new Int32Array(FIRST_CAPACITY);
  private seq = new Int32Array(FIRST_CAPACITY);
  private departs = new Int32Array(FIRST_CAPACITY);
  private sign = new Int32Array(FIRST_CAPACITY);
  private pickup = new Uint8Array(FIRST_CAPACITY);

  /**
   * Finish reading. Call once, before {@link TimetableReader.byTrip}.
   * @throws {Error} When the header lacks a column a departure needs.
   */
  end(): void {
    this.flush();
    if (!this.cols) throw new Error("stop_times.txt is missing expected columns");
  }

  /**
   * How many trips have calls.
   * @returns The count.
   */
  get tripCount(): number {
    return this.tripNames.list.length;
  }

  /**
   * Each trip's calls, one trip at a time so the lists of only one are held here. AT sorts the
   * file by trip and sequence bar the odd row, but nothing relies on it.
   * @yields {TripCalls} One trip's calls, in stop order.
   */
  *byTrip(): Generator<TripCalls> {
    // Counting sort by trip: `from[t]` to `from[t + 1]` is where trip t's rows land in `order`.
    const trips = this.tripCount;
    const from = new Int32Array(trips + 1);
    for (let i = 0; i < this.size; i++) from[this.trip[i]! + 1]!++;
    for (let t = 0; t < trips; t++) from[t + 1]! += from[t]!;
    const next = from.slice();
    const order = new Int32Array(this.size);
    for (let i = 0; i < this.size; i++) order[next[this.trip[i]!]!++] = i;

    for (let t = 0; t < trips; t++) {
      const rows = order.subarray(from[t], from[t + 1]).sort((a, b) => this.seq[a]! - this.seq[b]!);
      const calls: TripCalls = {
        tripId: this.tripNames.list[t]!,
        stopIds: [],
        departs: [],
        pickups: [],
        stopHeadsigns: [],
      };
      for (const i of rows) {
        const sec = this.departs[i]!;
        calls.stopIds.push(this.stopNames.list[this.stop[i]!]!);
        calls.departs.push(sec === NO_TIME ? null : sec);
        calls.pickups.push(this.pickup[i]!);
        calls.stopHeadsigns.push(this.signs.list[this.sign[i]!]!);
      }
      yield calls;
    }
  }

  /**
   * Read one line: the header on the first call, a stop visit after.
   * @param c - The line's cells.
   */
  protected line(c: string[]): void {
    if (!this.cols) {
      const header = c.map((h) => h.trim());
      const cols = {
        trip: header.indexOf("trip_id"),
        stop: header.indexOf("stop_id"),
        seq: header.indexOf("stop_sequence"),
        dep: header.indexOf("departure_time"),
        arr: header.indexOf("arrival_time"),
        pickup: header.indexOf("pickup_type"),
        sign: header.indexOf("stop_headsign"),
      };
      // GTFS makes the last two optional: no pickup_type means a rider can board anywhere.
      if ([cols.trip, cols.stop, cols.seq, cols.dep, cols.arr].some((i) => i < 0)) {
        throw new Error("stop_times.txt is missing expected columns");
      }
      this.cols = cols;
      return;
    }
    const trip = c[this.cols.trip]?.trim();
    const stop = c[this.cols.stop]?.trim();
    const seq = Number(c[this.cols.seq]);
    if (!trip || !stop || !Number.isFinite(seq)) return;
    if (this.size === this.trip.length) this.grow();
    const i = this.size++;
    this.trip[i] = this.tripNames.idOf(trip);
    this.stop[i] = this.stopNames.idOf(stop);
    this.seq[i] = seq;
    this.departs[i] =
      gtfsTimeSeconds(c[this.cols.dep]?.trim()) ??
      gtfsTimeSeconds(c[this.cols.arr]?.trim()) ??
      NO_TIME;
    this.pickup[i] = Number(c[this.cols.pickup]) || 0;
    this.sign[i] = this.signs.idOf(c[this.cols.sign]?.trim() ?? "");
  }

  /** Double the room in every column. */
  private grow(): void {
    /**
     * Copy a column into one twice as long.
     * @param old - The full column.
     * @returns The longer one.
     */
    const doubled = (old: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => {
      const out = new Int32Array(old.length * 2);
      out.set(old);
      return out;
    };
    this.trip = doubled(this.trip);
    this.stop = doubled(this.stop);
    this.seq = doubled(this.seq);
    this.departs = doubled(this.departs);
    this.sign = doubled(this.sign);
    const pickup = new Uint8Array(this.pickup.length * 2);
    pickup.set(this.pickup);
    this.pickup = pickup;
  }
}

/**
 * Read the days each service runs.
 * @param calendar - `calendar.txt`.
 * @param dates - `calendar_dates.txt`, the exceptions.
 * @returns One entry per service, including one named only in the exceptions.
 */
export function parseServices(calendar: string, dates: string): ServiceDays[] {
  const out = new Map<string, ServiceDays>();
  for (const r of csvRecords(calendar)) {
    const start = dashedDate(r.start_date);
    const end = dashedDate(r.end_date);
    if (!r.service_id || !start || !end) continue;
    out.set(r.service_id, {
      id: r.service_id,
      weekdays: WEEKDAY_COLUMNS.flatMap((name, day) => (r[name] === "1" ? [day] : [])),
      start,
      end,
      added: [],
      removed: [],
    });
  }
  for (const r of csvRecords(dates)) {
    const date = dashedDate(r.date);
    if (!r.service_id || !date) continue;
    let service = out.get(r.service_id);
    if (!service) {
      service = { id: r.service_id, weekdays: [], start: date, end: date, added: [], removed: [] };
      out.set(r.service_id, service);
    }
    if (r.exception_type === "1") service.added.push(date);
    else if (r.exception_type === "2") service.removed.push(date);
  }
  return [...out.values()];
}

/**
 * Whether a service runs on a date.
 * @param s - The service.
 * @param date - Service date as `YYYY-MM-DD`.
 * @returns True when it runs; a listed exception outranks the weekday.
 */
export function runsOn(s: ServiceDays, date: string): boolean {
  if (s.removed.includes(date)) return false;
  if (s.added.includes(date)) return true;
  return s.start <= date && date <= s.end && s.weekdays.includes(weekdayOf(date));
}

/**
 * Read a timetable's dates, services and trips out of a downloaded GTFS zip.
 * @param zip - The whole GTFS zip.
 * @returns The timetable.
 * @throws {Error} When a file it needs is absent, or `feed_info.txt` names no version or dates.
 */
export function readTimetable(zip: Uint8Array): Timetable {
  const wanted = ["trips.txt", "calendar.txt", "calendar_dates.txt", "feed_info.txt"];
  const files = unzipSync(zip, {
    /**
     * Unzip only the small files; {@link readCalls} streams `stop_times.txt`.
     * @param file - A zip entry being considered.
     * @returns True to decompress the entry.
     */
    filter: (file) => wanted.includes(file.name),
  });
  /**
   * One file's text.
   * @param name - The file.
   * @returns Its contents.
   */
  const text = (name: string): string => {
    const data = files[name];
    if (!data) throw new Error(`${name} not found in the GTFS zip`);
    return strFromU8(data);
  };
  const info = csvRecords(text("feed_info.txt"))[0];
  const start = dashedDate(info?.feed_start_date);
  const end = dashedDate(info?.feed_end_date);
  if (!info?.feed_version || !start || !end) {
    throw new Error("feed_info.txt has no version or dates");
  }
  const trips = new Map<string, TimetableTrip>();
  for (const r of csvRecords(text("trips.txt"))) {
    if (!r.trip_id || !r.route_id || !r.service_id) continue;
    const direction = parseInt(r.direction_id ?? "", 10);
    trips.set(r.trip_id, {
      id: r.trip_id,
      routeId: r.route_id,
      serviceId: r.service_id,
      headsign: r.trip_headsign || null,
      directionId: Number.isFinite(direction) ? direction : null,
    });
  }
  const services = parseServices(text("calendar.txt"), text("calendar_dates.txt"));
  return {
    feed: createHash("sha256").update(zip).digest("hex").slice(0, 12),
    version: info.feed_version,
    start,
    end,
    services,
    trips,
  };
}

/**
 * Read every trip's calls out of a downloaded GTFS zip. Takes a few hundred megabytes while it
 * runs, so the nightly sync calls it only for a timetable it does not hold.
 * @param zip - The whole GTFS zip.
 * @returns The finished reader.
 * @throws {Error} When the zip has no readable `stop_times.txt`.
 */
export function readCalls(zip: Uint8Array): TimetableReader {
  const calls = new TimetableReader();
  streamStopTimes(zip, calls);
  calls.end();
  return calls;
}
