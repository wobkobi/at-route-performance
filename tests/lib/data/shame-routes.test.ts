// tests/lib/data/shame-routes.test.ts
// The route board's pipeline: the live day's run-level filter and the small-sample floors.
import {
  MIN_ROUTE_EVENTS_HOUR,
  MIN_ROUTE_TRIPS_HOUR,
  getRouteBoardOfDay,
} from "@/lib/data/shame-routes";
import { GHOST_GAP_SEC } from "@/lib/deviation";
import { nzServiceDayRange } from "@/lib/time/service-day";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { pipelines, classifiedRead } = vi.hoisted(() => ({
  pipelines: [] as (readonly object[])[],
  classifiedRead: { value: false },
}));

vi.mock("@/lib/data/raw", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/raw")>()),
  /**
   * Record the pipeline; which rows come back is not under test.
   * @param _collection - The collection read.
   * @param pipeline - The pipeline sent.
   * @returns No rows.
   */
  aggregateRows: (_collection: string, pipeline: readonly object[]) => {
    pipelines.push(pipeline);
    return Promise.resolve([]);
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
}));

const DAY = nzServiceDayRange("2026-12-03");

beforeEach(() => {
  pipelines.length = 0;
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

describe("getRouteBoardOfDay", () => {
  it("needs both the arrivals bar and the runs bar before a route-hour is ranked", async () => {
    classifiedRead.value = true;
    await getRouteBoardOfDay(DAY, {}, 60);
    expect(stages("$match", (m) => "runs" in m)).toEqual([
      { events: { $gte: MIN_ROUTE_EVENTS_HOUR }, runs: { $gte: MIN_ROUTE_TRIPS_HOUR } },
    ]);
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
