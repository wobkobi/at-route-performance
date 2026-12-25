// src/lib/feed/gtfs-stop-ends.ts
// Each trip's opening stops and last stop from the GTFS feed's `stop_times.txt`, for judging a
// trip AT's way: off the first stop on time, into the last stop on time, plus the whole stop
// order of the few trips that represent each route's stopping patterns. The file is ~100MB
// uncompressed, so it is inflated in chunks and read line by line, never held whole.
import { csvFields } from "@/lib/feed/csv";
import { gtfsTimeSeconds } from "@/lib/trip/id";
import { Unzip, UnzipInflate } from "fflate";

/**
 * Opening stops kept per trip. AT's bus feed mostly carries only the latest stop passed, so a
 * two-minute poll often misses a bus leaving its first stop; the next two stand in for it.
 */
export const START_STOPS = 3;

/** One trip's ends, in stop order. */
export interface StopEnds {
  /** The first {@link START_STOPS} stops before the last (fewer on a shorter trip). */
  startStopIds: string[];
  lastStopId: string;
  /** Scheduled arrival of the final call, GTFS seconds; absent when the row has no time. */
  lastStopSec?: number;
  /**
   * Scheduled arrival of the latest earlier call at the last stop, GTFS seconds. Set on a trip
   * that passes its last stop partway through (route 128 at Helensville) and on a loop, whose
   * start is an earlier call at the same stop.
   */
  lastStopEarlierSec?: number;
  /**
   * Scheduled departure of the earliest later call at the first stop, GTFS seconds. Set on a trip
   * that comes back past its first stop (routes 984 and HOBS) and on a loop, whose end is a later
   * call at the same stop.
   */
  firstStopLaterSec?: number;
}

/** The time fields of {@link StopEnds}, from the second pass over the file. */
export type StopEndTimes = Pick<
  StopEnds,
  "lastStopSec" | "lastStopEarlierSec" | "firstStopLaterSec"
>;

/** A stop and its place in the trip, while the file is still being read. */
interface SeqStop {
  seq: number;
  stopId: string;
}

/** What is held per trip while reading: the lowest few sequences and the highest. */
interface Tally {
  starts: SeqStop[];
  last: SeqStop;
}

/** A trip's first and last call, by sequence: what the time pass matches rows against. */
export interface TripBounds {
  first: SeqStop;
  last: SeqStop;
}

/** Anything that takes `stop_times.txt` text a chunk at a time. */
interface ChunkSink {
  push(text: string): void;
}

/**
 * Splits `stop_times.txt` text pushed in arbitrary chunks into lines, holding a line split across
 * two chunks until it completes, and hands each line to {@link LineReader.line}.
 */
export abstract class LineReader implements ChunkSink {
  private partial = "";

  /**
   * Feed the next piece of text; a line split across two pieces is held until it completes.
   * @param text - The next chunk.
   */
  push(text: string): void {
    const lines = (this.partial + text).split("\n");
    this.partial = lines.pop() ?? "";
    for (const raw of lines) this.readRaw(raw);
  }

  /** Read whatever is left after the last newline: the file need not end in one. */
  protected flush(): void {
    if (this.partial) this.readRaw(this.partial);
    this.partial = "";
  }

  /**
   * Strip a trailing `\r` and skip blank lines.
   * @param raw - The line as split.
   */
  private readRaw(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // The plain split is worth keeping for a million lines, which so far hold no quotes.
    if (line) this.line(line.includes('"') ? csvFields(line) : line.split(","));
  }

  /**
   * Read one non-blank line: the header on the first call, a stop visit after.
   * @param cells - The line's comma-separated cells.
   */
  protected abstract line(cells: string[]): void;
}

/**
 * Line reader over `stop_times.txt` text pushed in arbitrary chunks. The file is sorted by trip
 * and sequence in practice, but nothing here relies on it: each trip keeps its lowest
 * {@link START_STOPS} sequences and its highest, whatever order the rows arrive in.
 */
export class StopEndsReader extends LineReader {
  private cols: { trip: number; stop: number; seq: number } | null = null;
  private readonly trips = new Map<string, Tally>();
  private readonly full = new Map<string, SeqStop[]>();

  /**
   * Start a reader that also keeps the whole stop order of the trips named.
   * @param keepFull - Trips whose every stop is kept, for {@link StopEndsReader.sequences}.
   *   Only a pattern's representative trips: holding every trip's stops would hold the file.
   */
  constructor(private readonly keepFull: ReadonlySet<string> = new Set()) {
    super();
  }

  /**
   * Finish reading and return every trip's ends.
   * @returns Stop ends keyed by trip id.
   * @throws {Error} When the header lacks `trip_id`, `stop_id` or `stop_sequence`.
   */
  end(): Map<string, StopEnds> {
    this.flush();
    if (!this.cols) throw new Error("stop_times.txt is missing expected columns");
    const out = new Map<string, StopEnds>();
    for (const [trip, t] of this.trips) {
      // The final visit is never an opening stop, so a three-stop trip departs
      // from its first two only, and a one-stop row has none to depart from.
      const starts = t.starts.filter((s) => s.seq < t.last.seq).map((s) => s.stopId);
      out.set(trip, { startStopIds: starts, lastStopId: t.last.stopId });
    }
    return out;
  }

  /**
   * The whole stop order of each kept trip. Call after {@link StopEndsReader.end}, which
   * reads the last line.
   * @returns Stop ids in sequence order, keyed by trip id; only trips in `keepFull`.
   */
  sequences(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [trip, visits] of this.full) {
      out.set(
        trip,
        visits.toSorted((a, b) => a.seq - b.seq).map((v) => v.stopId),
      );
    }
    return out;
  }

  /**
   * Each trip's first and last call. Call after {@link StopEndsReader.end}, which reads the last
   * line.
   * @returns First and last call keyed by trip id.
   */
  bounds(): Map<string, TripBounds> {
    const out = new Map<string, TripBounds>();
    for (const [trip, t] of this.trips) out.set(trip, { first: t.starts[0]!, last: t.last });
    return out;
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
      };
      if (cols.trip < 0 || cols.stop < 0 || cols.seq < 0) {
        throw new Error("stop_times.txt is missing expected columns");
      }
      this.cols = cols;
      return;
    }
    const trip = c[this.cols.trip]?.trim();
    const stopId = c[this.cols.stop]?.trim();
    const seq = Number(c[this.cols.seq]);
    if (!trip || !stopId || !Number.isFinite(seq)) return;
    const visit = { seq, stopId };
    if (this.keepFull.has(trip)) {
      const kept = this.full.get(trip);
      if (kept) kept.push(visit);
      else this.full.set(trip, [visit]);
    }
    const t = this.trips.get(trip);
    if (!t) {
      this.trips.set(trip, { starts: [visit], last: visit });
      return;
    }
    if (seq > t.last.seq) t.last = visit;
    // Insertion into a list of at most START_STOPS, kept in sequence order.
    if (t.starts.length < START_STOPS || seq < t.starts[t.starts.length - 1]!.seq) {
      const at = t.starts.findIndex((s) => s.seq > seq);
      t.starts.splice(at < 0 ? t.starts.length : at, 0, visit);
      if (t.starts.length > START_STOPS) t.starts.pop();
    }
  }
}

/**
 * Read every trip's ends out of an already-downloaded GTFS zip.
 * @param zip - The whole GTFS zip.
 * @returns Stop ends keyed by trip id.
 * @throws {Error} When the zip has no `stop_times.txt` or it cannot be read.
 */
export function readStopEnds(zip: Uint8Array): Map<string, StopEnds> {
  return readStopTimes(zip).ends;
}

/** A call at one of a trip's ends: its sequence and scheduled time, null when blank. */
interface TimedCall {
  seq: number;
  sec: number | null;
}

/** The calls held per trip by the time pass. */
interface CallTimes {
  final?: TimedCall;
  earlier?: TimedCall;
  later?: TimedCall;
}

/**
 * Second pass over `stop_times.txt`, once each trip's first and last call are known: the scheduled
 * times of the trip's final call, the latest earlier call at its last stop and the earliest later
 * call at its first stop. Those let ingest tell a trip's real arrival at its last stop from a call
 * at the same stop partway through, and its real departure from a call back at its first stop.
 *
 * A call at the last stop is timed by `arrival_time`, since it is judged as an arrival; a later
 * call at the first stop by `departure_time`, falling back to `arrival_time`, since it is judged
 * against the departure. Only up to three calls are held per trip, so memory stays small.
 */
export class StopEndTimesReader extends LineReader {
  private cols: { trip: number; stop: number; seq: number; arr: number; dep: number } | null = null;
  private readonly calls = new Map<string, CallTimes>();

  /**
   * Start a reader matching rows against each trip's ends.
   * @param bounds - Each trip's first and last call, from {@link StopEndsReader.bounds}.
   */
  constructor(private readonly bounds: ReadonlyMap<string, TripBounds>) {
    super();
  }

  /**
   * Finish reading and return each trip's end times. A blank time on the call that matters leaves
   * its field absent rather than letting a further call stand in for it.
   * @returns End times keyed by trip id; a trip with none of them is left out.
   * @throws {Error} When the header lacks a column the pass needs.
   */
  end(): Map<string, StopEndTimes> {
    this.flush();
    if (!this.cols) throw new Error("stop_times.txt is missing expected columns");
    const out = new Map<string, StopEndTimes>();
    for (const [trip, c] of this.calls) {
      const times: StopEndTimes = {};
      if (c.final?.sec != null) times.lastStopSec = c.final.sec;
      if (c.earlier?.sec != null) times.lastStopEarlierSec = c.earlier.sec;
      if (c.later?.sec != null) times.firstStopLaterSec = c.later.sec;
      if (Object.keys(times).length > 0) out.set(trip, times);
    }
    return out;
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
        arr: header.indexOf("arrival_time"),
        dep: header.indexOf("departure_time"),
      };
      if (Object.values(cols).some((i) => i < 0)) {
        throw new Error("stop_times.txt is missing expected columns");
      }
      this.cols = cols;
      return;
    }
    const trip = c[this.cols.trip]?.trim();
    const b = trip ? this.bounds.get(trip) : undefined;
    if (!trip || !b) return;
    const stopId = c[this.cols.stop]?.trim();
    const seq = Number(c[this.cols.seq]);
    if (!Number.isFinite(seq)) return;
    const atLast = stopId === b.last.stopId && seq <= b.last.seq;
    // A loop's last stop is also its first, so one row can be both an earlier call at the
    // last stop and a later call at the first.
    const atFirst = stopId === b.first.stopId && seq > b.first.seq;
    if (!atLast && !atFirst) return;
    const arr = gtfsTimeSeconds(c[this.cols.arr]?.trim());
    const dep = gtfsTimeSeconds(c[this.cols.dep]?.trim());
    let held = this.calls.get(trip);
    if (!held) {
      held = {};
      this.calls.set(trip, held);
    }
    if (atLast) {
      const call = { seq, sec: arr ?? dep };
      if (seq === b.last.seq) held.final = call;
      else if (!held.earlier || seq > held.earlier.seq) held.earlier = call;
    }
    if (atFirst && (!held.later || seq < held.later.seq)) held.later = { seq, sec: dep ?? arr };
  }
}

/**
 * Inflate `stop_times.txt` out of a GTFS zip a chunk at a time into a reader.
 * @param zip - The whole GTFS zip.
 * @param sink - The reader each decoded chunk is pushed to.
 * @throws {Error} When the zip has no `stop_times.txt`, it cannot be inflated, or the reader
 *   throws.
 */
export function streamStopTimes(zip: Uint8Array, sink: ChunkSink): void {
  const decoder = new TextDecoder();
  let found = false;
  // A list rather than a nullable `let`: TypeScript cannot see the callback assign it.
  const failures: Error[] = [];
  /**
   * Read one inflated chunk, holding any failure for after the push.
   * @param err - Inflate error, if any.
   * @param chunk - The inflated bytes.
   * @param final - True on the file's last chunk.
   */
  const onChunk = (err: Error | null, chunk: Uint8Array, final: boolean): void => {
    if (failures.length > 0) return;
    if (err) failures.push(err);
    else {
      try {
        sink.push(decoder.decode(chunk, { stream: !final }));
      } catch (e) {
        failures.push(e instanceof Error ? e : new Error(String(e)));
      }
    }
  };
  const unzip = new Unzip((file) => {
    if (file.name !== "stop_times.txt") return;
    found = true;
    // UnzipInflate is synchronous, so every chunk lands inside `push` below.
    file.ondata = onChunk;
    file.start();
  });
  unzip.register(UnzipInflate);
  unzip.push(zip, true);
  if (failures[0]) throw failures[0];
  if (!found) throw new Error("stop_times.txt not found in the GTFS zip");
}

/**
 * Read every trip's ends, with the times of its end calls, and the whole stop order of the trips
 * asked for, out of an already-downloaded GTFS zip. `stop_times.txt` is inflated twice, a chunk at
 * a time: the first pass finds each trip's ends, the second ({@link StopEndTimesReader}) times
 * the calls at them, which cannot be told apart until the first pass has seen every row.
 * @param zip - The whole GTFS zip.
 * @param keepFull - Trips to keep every stop of.
 * @returns Stop ends keyed by trip id, and the kept trips' stop orders.
 * @throws {Error} When the zip has no `stop_times.txt` or it cannot be read.
 */
export function readStopTimes(
  zip: Uint8Array,
  keepFull: ReadonlySet<string> = new Set(),
): { ends: Map<string, StopEnds>; sequences: Map<string, string[]> } {
  const reader = new StopEndsReader(keepFull);
  streamStopTimes(zip, reader);
  const ends = reader.end();
  const timer = new StopEndTimesReader(reader.bounds());
  streamStopTimes(zip, timer);
  for (const [trip, times] of timer.end()) {
    const e = ends.get(trip);
    if (e) Object.assign(e, times);
  }
  return { ends, sequences: reader.sequences() };
}
