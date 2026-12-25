// tests/lib/feed/timetable-sync.test.ts
// Guards the switch between timetables: pages stay on the old one until every row of the new
// one is written.
import { AtCallHeldError } from "@/lib/feed/at-calls";
import type { TripRecord } from "@/lib/feed/gtfs-trips";
import {
  LEFT_OUT_LOOKUPS,
  parseStoredTimetable,
  syncLeftOutPatterns,
  syncTimetable,
} from "@/lib/feed/timetable-sync";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runCommandRaw, getSetting, setSetting, findFirst, findMany, patterns, fetchAll } =
  vi.hoisted(() => ({
    runCommandRaw: vi.fn(),
    getSetting: vi.fn(),
    setSetting: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    patterns: { findMany: vi.fn(), deleteMany: vi.fn() },
    fetchAll: vi.fn(),
  }));
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  prisma: {
    $runCommandRaw: runCommandRaw,
    route: { findFirst, findMany },
    leftOutPattern: patterns,
  },
}));
vi.mock("@/lib/feed/at-static", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feed/at-static")>()),
  fetchAll,
}));
vi.mock("@/lib/feed/gtfs-settings", () => ({ getSetting, setSetting }));

const NOW = new Date("2026-12-24T13:10:00Z"); // 2:10am on the 25th, so still the 24th's service day
const OLD = {
  feed: "old",
  version: "V0",
  start: "2026-09-01",
  end: "2026-12-31",
  missingRoutes: [],
};

/**
 * Serve a one-trip timetable from AT's address.
 * @param start - Its first date, `YYYYMMDD`.
 */
function serve(start = "20261210"): void {
  const files = {
    "feed_info.txt": `feed_start_date,feed_end_date,feed_version\n${start},20270328,V1\n`,
    "calendar.txt":
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n" +
      `WD,1,1,1,1,1,0,0,${start},20270328\n`,
    "calendar_dates.txt": "service_id,date,exception_type\n",
    "trips.txt": "route_id,service_id,trip_id,trip_headsign,direction_id\nR-1,WD,t1,City,0\n",
    "stop_times.txt":
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nt1,07:00:00,07:00:00,a,1\n",
  };
  const zip = zipSync(
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])),
    // A fixed date, so the same files give the same bytes.
    { mtime: "2026-12-17" },
  );
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(zip)));
}

/**
 * The database commands sent, by name and collection.
 * @returns "update TripTimetable" and so on, in order.
 */
const commands = (): string[] =>
  runCommandRaw.mock.calls.map(([c]) => Object.entries(c as object)[0]!.join(" "));

beforeEach(() => {
  vi.clearAllMocks();
  runCommandRaw.mockResolvedValue({ ok: 1 });
  getSetting.mockResolvedValue(JSON.stringify(OLD));
  findFirst.mockResolvedValue({ lastSeenAt: NOW });
  findMany.mockResolvedValue([{ id: "R-1" }, { id: "S454-202" }]);
  serve();
});
afterEach(() => vi.unstubAllGlobals());

describe("syncTimetable", () => {
  it("writes every row, then switches, then deletes the old timetable", async () => {
    const order: string[] = [];
    runCommandRaw.mockImplementation((c: object) => {
      order.push(Object.entries(c)[0]!.join(" "));
      return Promise.resolve({ ok: 1 });
    });
    setSetting.mockImplementation(() => {
      order.push("switch");
      return Promise.resolve();
    });
    expect(await syncTimetable(NOW)).toEqual({ outcome: "stored", trips: 1 });
    expect(order).toEqual([
      "createIndexes TripTimetable",
      "createIndexes TimetableService",
      "createIndexes LeftOutPattern",
      "update TripTimetable",
      "update TimetableService",
      "switch",
      "delete TripTimetable",
      "delete TimetableService",
    ]);
    const saved = parseStoredTimetable(setSetting.mock.calls[0]![1] as string);
    expect(saved).toMatchObject({ version: "V1", missingRoutes: ["S454-202"] });
  });

  it("leaves the old timetable in use when a write fails", async () => {
    runCommandRaw.mockImplementation((c: { update?: string }) =>
      c.update === "TimetableService"
        ? Promise.reject(new Error("disk full"))
        : Promise.resolve({ ok: 1 }),
    );
    await expect(syncTimetable(NOW)).rejects.toThrow(/disk full/);
    expect(setSetting).not.toHaveBeenCalled();
    expect(commands().some((c) => c.startsWith("delete"))).toBe(false);
  });

  it("writes no trips when the timetable has not changed", async () => {
    await syncTimetable(NOW);
    getSetting.mockResolvedValue(setSetting.mock.calls[0]![1]);
    runCommandRaw.mockClear();
    expect(await syncTimetable(NOW)).toEqual({ outcome: "unchanged", trips: 0 });
    expect(commands().some((c) => c.startsWith("update"))).toBe(false);
  });

  it("waits for a timetable published before its first day", async () => {
    serve("20261226");
    expect(await syncTimetable(NOW)).toEqual({ outcome: "not-yet", trips: 0 });
    expect(runCommandRaw).not.toHaveBeenCalled();
    serve("20261225");
    expect((await syncTimetable(NOW)).outcome).toBe("stored");
  });
});

describe("syncLeftOutPatterns", () => {
  /**
   * A trip of a left-out route.
   * @param id - Trip id.
   * @param routeId - Its route.
   * @param shapeId - Its shape, which with the direction makes the pattern.
   * @returns The trip.
   */
  const trip = (id: string, routeId: string, shapeId: string): TripRecord => ({
    id,
    routeId,
    shapeId,
    headsign: null,
    directionId: 0,
  });

  beforeEach(() => {
    patterns.findMany.mockResolvedValue([]);
    patterns.deleteMany.mockResolvedValue({ count: 0 });
    fetchAll.mockResolvedValue([{ stop_id: "a" }, { stop_id: "b" }, { stop_id: "a" }]);
  });

  it("asks once per pattern it does not know yet", async () => {
    patterns.findMany.mockResolvedValue([{ id: "S1-202|0|old" }]);
    const trips = [
      trip("t1", "S1-202", "old"),
      trip("t2", "S2-202", "x"),
      trip("t3", "S2-202", "x"),
    ];
    expect(await syncLeftOutPatterns(trips, true)).toEqual({ stored: 1, left: 0 });
    expect(fetchAll).toHaveBeenCalledTimes(1);
    expect(runCommandRaw.mock.calls[0]![0]).toMatchObject({
      update: "LeftOutPattern",
      updates: [
        { q: { _id: "S2-202|0|x" }, u: { $set: { routeId: "S2-202", stopIds: ["a", "b"] } } },
      ],
    });
  });

  it("stops at its nightly limit, and when the day's calls are spent", async () => {
    const many = Array.from({ length: LEFT_OUT_LOOKUPS + 5 }, (_, i) =>
      trip(`t${i}`, "S1", `s${i}`),
    );
    expect(await syncLeftOutPatterns(many, true)).toEqual({ stored: LEFT_OUT_LOOKUPS, left: 5 });
    fetchAll.mockClear().mockRejectedValue(new AtCallHeldError("sync", "used"));
    expect((await syncLeftOutPatterns(many, true)).stored).toBe(0);
    expect(fetchAll).toHaveBeenCalledTimes(1);
  });

  it("deletes ended routes only when every route was read", async () => {
    const trips = [trip("t1", "S1", "x")];
    await syncLeftOutPatterns(trips, false);
    expect(patterns.deleteMany).not.toHaveBeenCalled();
    await syncLeftOutPatterns(trips, true);
    expect(patterns.deleteMany).toHaveBeenCalledWith({ where: { routeId: { notIn: ["S1"] } } });
  });

  it("deletes nothing when the API gave no trips", async () => {
    await syncLeftOutPatterns([], true);
    expect(patterns.deleteMany).not.toHaveBeenCalled();
  });
});

describe("parseStoredTimetable", () => {
  it("reads nothing from an absent or malformed value", () => {
    for (const raw of [null, "", "{", "null", '{"feed":"x"}']) {
      expect(parseStoredTimetable(raw)).toBeNull();
    }
    expect(parseStoredTimetable(JSON.stringify(OLD))).toEqual(OLD);
  });
});
