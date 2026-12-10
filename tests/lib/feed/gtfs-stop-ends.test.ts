// tests/lib/feed/gtfs-stop-ends.test.ts
// Tests the streamed stop_times.txt reader behind each trip's opening and last stops, and the
// whole stop orders it keeps for pattern representatives.
import {
  readStopEnds,
  readStopTimes,
  StopEndsReader,
  StopEndTimesReader,
} from "@/lib/feed/gtfs-stop-ends";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

const HEADER = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint";

/**
 * A stop_times row with the columns the reader ignores filled in.
 * @param trip - Trip id.
 * @param stop - Stop id.
 * @param seq - Stop sequence.
 * @returns The CSV line.
 */
function row(trip: string, stop: string, seq: number): string {
  return `${trip},07:00:00,07:00:00,${stop},${seq},1`;
}

/**
 * A stop_times row with its own arrival and departure times.
 * @param trip - Trip id.
 * @param stop - Stop id.
 * @param seq - Stop sequence.
 * @param arr - Arrival time, `HH:MM:SS`.
 * @param dep - Departure time, `HH:MM:SS`; the arrival when omitted.
 * @returns The CSV line.
 */
function timed(trip: string, stop: string, seq: number, arr: string, dep = arr): string {
  return `${trip},${arr},${dep},${stop},${seq},1`;
}

/**
 * Run both passes over a file, as {@link readStopTimes} does over the zip.
 * @param lines - The file's rows, header included.
 * @returns Each trip's end times.
 */
function readTimes(lines: string[]): ReturnType<StopEndTimesReader["end"]> {
  const text = lines.join("\n");
  const ends = new StopEndsReader();
  ends.push(text);
  ends.end();
  const times = new StopEndTimesReader(ends.bounds());
  times.push(text);
  return times.end();
}

/**
 * Read a whole file through the reader in one push.
 * @param text - The file.
 * @returns The reader's result.
 */
function readAll(text: string): ReturnType<StopEndsReader["end"]> {
  const reader = new StopEndsReader();
  reader.push(text);
  return reader.end();
}

describe("StopEndsReader", () => {
  it("keeps the first three stops and the last", () => {
    const text = [HEADER, ...[1, 2, 3, 4, 5].map((s) => row("t1", `s${s}`, s))].join("\n");
    expect(readAll(text).get("t1")).toEqual({
      startStopIds: ["s1", "s2", "s3"],
      lastStopId: "s5",
    });
  });

  it("orders by stop_sequence, not by row order", () => {
    const text = [
      HEADER,
      row("t1", "c", 30),
      row("t1", "a", 10),
      row("t1", "d", 40),
      row("t1", "b", 20),
    ].join("\n");
    expect(readAll(text).get("t1")).toEqual({ startStopIds: ["a", "b", "c"], lastStopId: "d" });
  });

  it("never counts the final stop as an opening stop", () => {
    const three = [HEADER, row("t1", "a", 1), row("t1", "b", 2), row("t1", "c", 3)].join("\n");
    expect(readAll(three).get("t1")).toEqual({ startStopIds: ["a", "b"], lastStopId: "c" });
    const two = [HEADER, row("t1", "a", 1), row("t1", "b", 2)].join("\n");
    expect(readAll(two).get("t1")).toEqual({ startStopIds: ["a"], lastStopId: "b" });
  });

  it("keeps a loop's first and last stop apart by sequence", () => {
    const text = [HEADER, row("t1", "a", 1), row("t1", "b", 2), row("t1", "a", 3)].join("\n");
    expect(readAll(text).get("t1")).toEqual({ startStopIds: ["a", "b"], lastStopId: "a" });
  });

  it("joins a line split across pushes, and reads CRLF and a missing final newline", () => {
    const text = [HEADER, row("t1", "a", 1), row("t1", "b", 2), row("t2", "x", 1)].join("\r\n");
    const reader = new StopEndsReader();
    for (let i = 0; i < text.length; i += 7) reader.push(text.slice(i, i + 7));
    const ends = reader.end();
    expect(ends.get("t1")).toEqual({ startStopIds: ["a"], lastStopId: "b" });
    expect(ends.get("t2")).toEqual({ startStopIds: [], lastStopId: "x" });
  });

  it("refuses a header without the columns it needs", () => {
    expect(() => readAll("trip_id,stop_id\nt1,a")).toThrow(/missing expected columns/);
  });

  it("keeps every stop, in sequence order, of the trips asked for and no others", () => {
    const text = [
      HEADER,
      row("t1", "c", 3),
      row("t1", "a", 1),
      row("t2", "x", 1),
      row("t1", "b", 2),
      row("t1", "d", 4),
    ].join("\n");
    const reader = new StopEndsReader(new Set(["t1"]));
    reader.push(text);
    reader.end();
    expect(reader.sequences()).toEqual(new Map([["t1", ["a", "b", "c", "d"]]]));
  });
});

describe("StopEndTimesReader", () => {
  it("times the final call of a plain trip and nothing else", () => {
    const lines = [
      HEADER,
      timed("t1", "a", 1, "07:00:00"),
      timed("t1", "b", 2, "07:10:00"),
      timed("t1", "c", 3, "07:20:00"),
    ];
    expect(readTimes(lines).get("t1")).toEqual({ lastStopSec: 7 * 3600 + 20 * 60 });
  });

  it("times a call at the last stop partway through, as route 128 makes at Helensville", () => {
    const lines = [
      HEADER,
      timed("t1", "orewa", 1, "07:00:00"),
      timed("t1", "helensville", 5, "07:40:00", "07:41:00"),
      timed("t1", "parakai", 6, "07:45:00"),
      timed("t1", "helensville", 9, "07:55:00", "07:56:00"),
    ];
    expect(readTimes(lines).get("t1")).toEqual({
      lastStopSec: 7 * 3600 + 55 * 60,
      lastStopEarlierSec: 7 * 3600 + 40 * 60,
    });
  });

  it("keeps the latest earlier call when the last stop comes up more than once", () => {
    const lines = [
      HEADER,
      timed("t1", "z", 1, "07:00:00"),
      timed("t1", "a", 2, "07:05:00"),
      timed("t1", "z", 4, "07:20:00"),
      timed("t1", "z", 3, "07:10:00"),
      timed("t1", "b", 5, "07:25:00"),
      timed("t1", "z", 6, "07:30:00"),
    ];
    expect(readTimes(lines).get("t1")?.lastStopEarlierSec).toBe(7 * 3600 + 20 * 60);
  });

  it("times a later call back at the first stop by its departure, as on routes 984 and HOBS", () => {
    const lines = [
      HEADER,
      timed("t1", "a", 1, "07:00:00"),
      timed("t1", "b", 2, "07:10:00"),
      timed("t1", "a", 3, "07:20:00", "07:22:00"),
      timed("t1", "a", 5, "07:50:00"),
      timed("t1", "c", 6, "08:00:00"),
    ];
    expect(readTimes(lines).get("t1")).toEqual({
      lastStopSec: 8 * 3600,
      firstStopLaterSec: 7 * 3600 + 22 * 60,
    });
  });

  it("on a loop, times the start as the earlier call and the end as the later one", () => {
    const lines = [
      HEADER,
      timed("t1", "a", 1, "07:00:00", "07:02:00"),
      timed("t1", "b", 2, "07:15:00"),
      timed("t1", "a", 3, "07:30:00"),
    ];
    expect(readTimes(lines).get("t1")).toEqual({
      lastStopSec: 7 * 3600 + 30 * 60,
      lastStopEarlierSec: 7 * 3600,
      firstStopLaterSec: 7 * 3600 + 30 * 60,
    });
  });

  it("leaves a field out when its call has no time, rather than taking another call", () => {
    const lines = [
      HEADER,
      timed("t1", "z", 1, "07:00:00"),
      timed("t1", "z", 2, ""),
      timed("t1", "b", 3, "07:20:00"),
      timed("t1", "z", 4, "07:30:00"),
    ];
    expect(readTimes(lines).get("t1")).toEqual({ lastStopSec: 7 * 3600 + 30 * 60 });
  });

  it("refuses a header without the time columns", () => {
    const reader = new StopEndTimesReader(new Map());
    expect(() => reader.push("trip_id,stop_id,stop_sequence\nt1,a,1")).toThrow(
      /missing expected columns/,
    );
  });
});

describe("readStopEnds", () => {
  it("reads stop_times.txt out of a zip and leaves the other files alone", () => {
    const zip = zipSync({
      "trips.txt": strToU8("trip_id,route_id\nt1,70"),
      "stop_times.txt": strToU8([HEADER, row("t1", "a", 1), row("t1", "b", 2)].join("\n")),
    });
    expect(readStopEnds(zip)).toEqual(
      new Map([["t1", { startStopIds: ["a"], lastStopId: "b", lastStopSec: 7 * 3600 }]]),
    );
  });

  it("throws when the zip has no stop_times.txt", () => {
    expect(() => readStopEnds(zipSync({ "trips.txt": strToU8("trip_id\n") }))).toThrow(/not found/);
  });
});

describe("readStopTimes", () => {
  it("returns the ends of every trip and the whole order of the kept ones", () => {
    const t1 = [row("t1", "a", 1), row("t1", "b", 2)];
    const lines = [HEADER, ...t1, row("t2", "x", 1), row("t2", "y", 2)];
    const zip = zipSync({ "stop_times.txt": strToU8(lines.join("\n")) });
    const { ends, sequences } = readStopTimes(zip, new Set(["t2"]));
    expect([...ends.keys()]).toEqual(["t1", "t2"]);
    expect(sequences).toEqual(new Map([["t2", ["x", "y"]]]));
  });

  it("adds the end times from the second pass to each trip's ends", () => {
    const lines = [
      HEADER,
      timed("t1", "a", 1, "07:00:00"),
      timed("t1", "z", 2, "07:10:00"),
      timed("t1", "b", 3, "07:20:00"),
      timed("t1", "z", 4, "07:30:00"),
    ];
    const zip = zipSync({ "stop_times.txt": strToU8(lines.join("\n")) });
    expect(readStopTimes(zip).ends.get("t1")).toEqual({
      startStopIds: ["a", "z", "b"],
      lastStopId: "z",
      lastStopSec: 7 * 3600 + 30 * 60,
      lastStopEarlierSec: 7 * 3600 + 10 * 60,
    });
  });
});
