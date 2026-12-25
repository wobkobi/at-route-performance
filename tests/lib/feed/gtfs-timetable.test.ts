// tests/lib/feed/gtfs-timetable.test.ts
// Tests reading the whole timetable out of AT's GTFS zip.
import { parseServices, readTimetable, runsOn, TimetableReader } from "@/lib/feed/gtfs-timetable";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

const HEADER =
  "trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type";
const CALENDAR_HEADER =
  "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date";

describe("TimetableReader", () => {
  it("gives the same trips however the file is cut into chunks", () => {
    const text = [
      HEADER,
      "t1,07:00:00,07:00:00,a,1,CITY,0",
      "t1,07:05:00,07:06:00,b,2,CITY,1",
      "t2,24:30:00,24:30:00,b,1,,0",
    ].join("\r\n");
    for (const size of [1, 7, 40, text.length]) {
      const reader = new TimetableReader();
      for (let i = 0; i < text.length; i += size) reader.push(text.slice(i, i + size));
      reader.end();
      expect([...reader.byTrip()]).toEqual([
        {
          tripId: "t1",
          stopIds: ["a", "b"],
          departs: [25_200, 25_560],
          pickups: [0, 1],
          stopHeadsigns: ["CITY", "CITY"],
        },
        { tripId: "t2", stopIds: ["b"], departs: [88_200], pickups: [0], stopHeadsigns: [""] },
      ]);
    }
  });

  it("puts out-of-order rows back in stop order and keeps a repeated stop", () => {
    const reader = new TimetableReader();
    reader.push(
      [
        HEADER,
        "loop,08:00:00,08:00:00,a,1,,0",
        "other,08:00:00,08:00:00,z,1,,0",
        "loop,08:20:00,08:20:00,a,3,,1",
        "loop,08:10:00,,b,2,,0",
      ].join("\n"),
    );
    reader.end();
    const [loop] = [...reader.byTrip()];
    expect(loop?.stopIds).toEqual(["a", "b", "a"]);
    // The blank departure at b falls back to its arrival.
    expect(loop?.departs).toEqual([28_800, 29_400, 30_000]);
  });

  it("holds more rows than the columns start with room for", () => {
    const reader = new TimetableReader();
    reader.push(HEADER + "\n");
    const rows = 70_000;
    for (let i = 0; i < rows; i++) reader.push(`t,07:00:00,07:00:00,s${i},${i},,0\n`);
    reader.end();
    const [trip] = [...reader.byTrip()];
    expect(trip?.stopIds).toHaveLength(rows);
    expect(trip?.stopIds.at(-1)).toBe(`s${rows - 1}`);
  });

  it("refuses a file without the columns a departure needs", () => {
    const reader = new TimetableReader();
    expect(() => reader.push("trip_id,stop_id\n")).toThrow(/missing expected columns/);
  });
});

describe("runsOn", () => {
  const [weekday, special] = parseServices(
    `${CALENDAR_HEADER}\nWD,1,1,1,1,1,0,0,20261210,20270328\n`,
    "service_id,date,exception_type\nWD,20261225,2\nWD,20261226,1\nXMAS,20261225,1\n",
  );

  it("follows the weekdays inside the dates", () => {
    expect(runsOn(weekday!, "2026-12-24")).toBe(true);
    expect(runsOn(weekday!, "2026-12-27")).toBe(false);
    expect(runsOn(weekday!, "2026-12-09")).toBe(false);
    expect(runsOn(weekday!, "2027-03-29")).toBe(false);
  });

  it("lets a listed exception outrank the weekday", () => {
    expect(runsOn(weekday!, "2026-12-25")).toBe(false);
    expect(runsOn(weekday!, "2026-12-26")).toBe(true);
  });

  it("runs a service named only in the exceptions on those dates alone", () => {
    expect(runsOn(special!, "2026-12-25")).toBe(true);
    expect(runsOn(special!, "2026-12-24")).toBe(false);
  });
});

describe("readTimetable", () => {
  const files = {
    "feed_info.txt": "feed_start_date,feed_end_date,feed_version\n20261210,20270328,V1\n",
    "calendar.txt": `${CALENDAR_HEADER}\nWD,1,1,1,1,1,0,0,20261210,20270328\n`,
    "calendar_dates.txt": "service_id,date,exception_type\n",
    "trips.txt": "route_id,service_id,trip_id,trip_headsign,direction_id\nR-1,WD,t1,City,0\n",
  };

  /**
   * Zip the files given.
   * @param entries - File name to contents.
   * @returns The zip.
   */
  const zip = (entries: Record<string, string>): Uint8Array =>
    zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])));

  it("reads the version, dates, services and trips", () => {
    const t = readTimetable(zip(files));
    expect(t).toMatchObject({ version: "V1", start: "2026-12-10", end: "2027-03-28" });
    expect(t.services.map((s) => s.id)).toEqual(["WD"]);
    expect(t.trips.get("t1")).toEqual({
      id: "t1",
      routeId: "R-1",
      serviceId: "WD",
      headsign: "City",
      directionId: 0,
    });
  });

  it("gives a changed zip another feed key, though its version is the same", () => {
    const changed = {
      ...files,
      "calendar_dates.txt": "service_id,date,exception_type\nWD,20261225,2\n",
    };
    expect(readTimetable(zip(changed)).feed).not.toBe(readTimetable(zip(files)).feed);
  });

  it("throws when a file is missing", () => {
    const rest = Object.fromEntries(
      Object.entries(files).filter(([name]) => name !== "calendar.txt"),
    );
    expect(() => readTimetable(zip(rest))).toThrow(/calendar.txt not found/);
  });
});
