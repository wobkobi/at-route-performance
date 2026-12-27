// tests/lib/data/timetable.test.ts
// Tests turning a stored trip into a stop's departures.
import {
  departuresOf,
  gtfsTime,
  readStoredDepartures,
  readTimetabledStops,
} from "@/lib/data/timetable";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getStoredTimetable, aggregateRows, services } = vi.hoisted(() => ({
  getStoredTimetable: vi.fn(),
  aggregateRows: vi.fn(),
  services: vi.fn(),
}));
vi.mock("@/lib/feed/timetable-sync", () => ({ getStoredTimetable, NO_DEPART: -1 }));
vi.mock("@/lib/data/raw", () => ({ aggregateRows }));
vi.mock("@/lib/db", () => ({
  prisma: {
    stop: { findMany: vi.fn().mockResolvedValue([]) },
    timetableService: { findMany: services },
  },
}));

const ROW = {
  tripId: "t1",
  routeId: "R-1",
  headsign: "Town To City",
  directionId: 0,
  stopIds: ["a", "b", "a"],
  departs: [25_200, 25_500, 88_200],
  pickups: [0, 0, 0],
  stopHeadsigns: ["CITY", "CITY", ""],
};

describe("gtfsTime", () => {
  it("writes hours past 23 after midnight", () => {
    expect(gtfsTime(25_205)).toBe("07:00:05");
    expect(gtfsTime(88_200)).toBe("24:30:00");
  });
});

describe("departuresOf", () => {
  it("gives one departure per call at the stop, with that call's own words", () => {
    const out = departuresOf(ROW, new Set(["a"]));
    expect(out.map((d) => [d.departureTime, d.stopHeadsign])).toEqual([
      ["07:00:00", "CITY"],
      ["24:30:00", null],
    ]);
  });

  it("covers every platform of a station", () => {
    expect(departuresOf(ROW, new Set(["a", "b"])).map((d) => d.stopId)).toEqual(["a", "b", "a"]);
  });

  it("drops a call that only sets down, or has no time", () => {
    const row = { ...ROW, pickups: [1, 0, 3], departs: [25_200, -1, 88_200] };
    expect(departuresOf(row, new Set(["a", "b"]))).toEqual([]);
  });
});

describe("readStoredDepartures", () => {
  /**
   * A timetable in use.
   * @param feed - Its key.
   * @returns The setting's value.
   */
  const timetable = (feed: string): object => ({
    feed,
    version: feed,
    start: "2026-12-10",
    end: "2027-03-28",
    missingRoutes: [],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    services.mockResolvedValue([]);
    getStoredTimetable.mockResolvedValue(timetable("new"));
  });

  it("reads again when the timetable switches partway through", async () => {
    getStoredTimetable.mockResolvedValueOnce(timetable("old"));
    aggregateRows.mockImplementation((_c: string, [match]: [{ $match: { feed: string } }]) =>
      Promise.resolve(match.$match.feed === "new" ? [ROW] : []),
    );
    expect((await readStoredDepartures("b", "2026-12-25"))?.departures).toHaveLength(1);
  });

  it("tells a day with no service from a stop it does not know", async () => {
    aggregateRows.mockResolvedValueOnce([]).mockResolvedValueOnce([{ _id: "x" }]);
    expect(await readStoredDepartures("b", "2026-12-25")).toEqual({
      departures: [],
      missingRoutes: [],
    });
    aggregateRows.mockResolvedValue([]);
    expect(await readStoredDepartures("gone", "2026-12-25")).toBeNull();
  });

  it("does not answer for a date the timetable does not cover", async () => {
    expect(await readStoredDepartures("b", "2026-12-09")).toBeNull();
    expect(aggregateRows).not.toHaveBeenCalled();
  });
});

describe("readTimetabledStops", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getStoredTimetable.mockResolvedValue({ feed: "new", missingRoutes: [] });
  });

  it("keeps the stops a trip or a school route calls at, in the order asked", async () => {
    aggregateRows.mockImplementation((collection: string) =>
      Promise.resolve([{ _id: collection === "TripTimetable" ? "c" : "a" }]),
    );
    expect(await readTimetabledStops(["a", "b", "c"])).toEqual(["a", "c"]);
  });

  it("cannot say when no timetable is stored", async () => {
    getStoredTimetable.mockResolvedValue(null);
    expect(await readTimetabledStops(["a"])).toBeNull();
    expect(aggregateRows).not.toHaveBeenCalled();
  });

  it("cannot say when the timetable is swapped partway through", async () => {
    getStoredTimetable.mockResolvedValueOnce({ feed: "old", missingRoutes: [] });
    aggregateRows.mockResolvedValue([]);
    expect(await readTimetabledStops(["a"])).toBeNull();
  });
});
