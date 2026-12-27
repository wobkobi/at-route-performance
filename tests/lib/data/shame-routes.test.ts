// tests/lib/data/shame-routes.test.ts
// The route board's pipeline: the live day's run-level filter and the small-sample floors.
import {
  MIN_ROUTE_EVENTS_HOUR,
  MIN_ROUTE_EVENTS_NIGHT,
  MIN_ROUTE_TRIPS_HOUR,
  MIN_ROUTE_TRIPS_NIGHT,
  cachedRouteBoardOfDay,
  getRouteBoardInHours,
  getRouteBoardOfDay,
} from "@/lib/data/shame-routes";
import { GHOST_GAP_SEC } from "@/lib/deviation";
import { nzServiceDayRange } from "@/lib/time/service-day";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { pipelines, classifiedRead, rows } = vi.hoisted(() => ({
  rows: { value: [] as object[] },
  pipelines: [] as (readonly object[])[],
  classifiedRead: { value: false },
}));

vi.mock("@/lib/data/raw", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/raw")>()),
  /**
   * Record the pipeline and answer with the test's rows.
   * @param _collection - The collection read.
   * @param pipeline - The pipeline sent.
   * @returns The rows set by the test, none by default.
   */
  aggregateRows: (_collection: string, pipeline: readonly object[]) => {
    pipelines.push(pipeline);
    return Promise.resolve(rows.value);
  },
}));
vi.mock("@/lib/data/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/cache")>()),
  /**
   * Run the read uncached, as a classified or a live window per the test.
   * @param fn - The read.
   * @returns The read's result.
   */
  cachedForRange: <T>(fn: (classified: boolean) => Promise<T>): Promise<T> =>
    fn(classifiedRead.value),
  /**
   * The same for a one-day read.
   * @param fn - The read.
   * @returns The read's result.
   */
  cachedForDay: <T>(fn: (classified: boolean) => Promise<T>): Promise<T> =>
    fn(classifiedRead.value),
}));

const DAY = nzServiceDayRange("2026-12-03");

beforeEach(() => {
  pipelines.length = 0;
  rows.value = [];
});

/**
 * The bodies of the last pipeline's `op` stages that `pick` accepts.
 * @param op - The stage operator, such as "$match".
 * @param pick - Picks the wanted stage from those with that operator.
 * @returns The matching stage bodies.
 */
function stages(op: string, pick: (body: Record<string, unknown>) => boolean): unknown[] {
  return (pipelines.at(-1) ?? [])
    .map((s) => (s as Record<string, Record<string, unknown>>)[op])
    .filter((body) => body !== undefined && pick(body));
}

const DAY_BAR = { events: { $gte: MIN_ROUTE_EVENTS_HOUR }, runs: { $gte: MIN_ROUTE_TRIPS_HOUR } };
const NIGHT_BAR = {
  events: { $gte: MIN_ROUTE_EVENTS_NIGHT },
  runs: { $gte: MIN_ROUTE_TRIPS_NIGHT },
};

/**
 * An hour's worst route as the pipeline returns it.
 * @param hour - Clock hour.
 * @param off - Average seconds off schedule.
 * @param over - Fields to override.
 * @returns The row.
 */
function row(hour: number, off: number, over: object = {}): object {
  return {
    hour,
    routeId: "30-202",
    events: 25,
    trips: 1,
    thin: false,
    avg_abs_delay_sec: off,
    avg_delay_sec: off,
    ...over,
  };
}

describe("route minimums", () => {
  it("uses the overnight bar only when every hour is overnight", async () => {
    await getRouteBoardInHours(DAY, {}, { from: 2, to: 3 }, 60);
    expect(stages("$match", (m) => "runs" in m)).toEqual([NIGHT_BAR]);
    pipelines.length = 0;
    await getRouteBoardInHours(DAY, {}, { from: 0, to: 4 }, 60);
    expect(stages("$match", (m) => "runs" in m)).toEqual([DAY_BAR]);
  });

  it("keeps the daytime bar for a week or month's daily row", async () => {
    await cachedRouteBoardOfDay("2026-12-03", null, "exclude", 60);
    expect(stages("$match", (m) => "runs" in m)).toEqual([DAY_BAR]);
  });
});

describe("getRouteBoardOfDay", () => {
  it("needs both bars by day, and lets overnight hours through to be judged on their own", async () => {
    classifiedRead.value = true;
    await getRouteBoardOfDay(DAY, {}, 60);
    expect(stages("$match", (m) => "$or" in m)).toEqual([
      { $or: [{ "_id.hour": { $in: [1, 2, 3] } }, DAY_BAR] },
    ]);
  });

  it("ranks a night bus without letting it be the day's worst", async () => {
    rows.value = [row(13, 600), row(2, 900), row(3, 1200, { events: 4, thin: true })];
    const board = await getRouteBoardOfDay(DAY, {}, 60);
    expect(board.hours.map((h) => [h.hour, h.night])).toEqual([
      [13, false],
      [2, true],
    ]);
    expect(board.worst?.hour).toBe(13);
    expect(board.thinNightHours).toEqual([3]);
  });

  it("drops readings off their run's level on a live day only", async () => {
    classifiedRead.value = false;
    await getRouteBoardOfDay(DAY, {}, 60);
    const ghostGap = stages("$match", (m) => "$expr" in m && JSON.stringify(m).includes("$level"));
    expect(JSON.stringify(ghostGap)).toContain(String(GHOST_GAP_SEC));

    classifiedRead.value = true;
    await getRouteBoardOfDay(DAY, {}, 60);
    expect(stages("$match", (m) => JSON.stringify(m).includes("$level"))).toEqual([]);
  });
});
