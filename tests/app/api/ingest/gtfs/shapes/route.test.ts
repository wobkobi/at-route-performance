// tests/app/api/ingest/gtfs/shapes/route.test.ts
// Tests what the nightly shapes job still does when part of it fails.
import { POST } from "@/app/api/ingest/gtfs/shapes/route";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  jobs: [] as (() => Promise<void>)[],
  syncShapes: vi.fn(),
  syncTripMeta: vi.fn(),
  storeNetworkLines: vi.fn(),
  getNetworkLinesJson: vi.fn(),
  syncTimetable: vi.fn(),
  syncLeftOutPatterns: vi.fn(),
  recordIngestRun: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  /**
   * Keep a job for the test to run itself.
   * @param job - The work left for after the response.
   * @returns How many are waiting.
   */
  after: (job: () => Promise<void>) => m.jobs.push(job),
}));
vi.mock("@/lib/cron/auth", () => ({
  /**
   * Let every request in.
   * @returns No refusal.
   */
  requireCronAuth: () => null,
}));
vi.mock("@/lib/feed/ingest", () => ({ syncShapes: m.syncShapes, syncTripMeta: m.syncTripMeta }));
vi.mock("@/lib/data", () => ({
  storeNetworkLines: m.storeNetworkLines,
  getNetworkLinesJson: m.getNetworkLinesJson,
}));
vi.mock("@/lib/feed/timetable-sync", () => ({
  syncTimetable: m.syncTimetable,
  syncLeftOutPatterns: m.syncLeftOutPatterns,
}));
vi.mock("@/lib/feed/ingest-run", () => ({ recordIngestRun: m.recordIngestRun }));

/** Stands in for the trips of the routes AT's zip leaves out. */
const LEFT_OUT = [{ id: "school-trip" }];

/**
 * Send the request and run what it left for after the response.
 * @returns Each recorded run, as `endpoint` and `success`.
 */
async function runJob(): Promise<unknown[][]> {
  expect(POST(new Request("http://x", { method: "POST" })).status).toBe(202);
  for (const job of m.jobs) await job();
  return (m.recordIngestRun.mock.calls as [{ endpoint: string; success: boolean }][]).map(
    ([run]) => [run.endpoint, run.success],
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  m.jobs.length = 0;
  m.syncShapes.mockResolvedValue({ upserted: 2 });
  m.syncTripMeta.mockResolvedValue({
    upserted: 3,
    fromApi: LEFT_OUT,
    failedRoutes: 0,
    patterns: 1,
  });
  m.storeNetworkLines.mockResolvedValue(4);
  m.getNetworkLinesJson.mockResolvedValue("[]");
  m.syncTimetable.mockResolvedValue({ outcome: "stored", trips: 5 });
  m.syncLeftOutPatterns.mockResolvedValue({ stored: 1, left: 0 });
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

describe("POST /api/ingest/gtfs/shapes", () => {
  it("never unzips the feed twice at once", async () => {
    let running = false;
    m.syncShapes.mockImplementation(async () => {
      running = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      running = false;
      return { upserted: 2 };
    });
    m.syncTripMeta.mockImplementation(() => {
      expect(running).toBe(false);
      return Promise.resolve({ upserted: 3, fromApi: LEFT_OUT, failedRoutes: 0, patterns: 1 });
    });
    expect(await runJob()).toEqual([
      ["gtfs/shapes", true],
      ["gtfs/lines", true],
      ["gtfs/timetable", true],
    ]);
  });

  it("still syncs the trips when the shapes fail, and keeps the stored lines", async () => {
    m.syncShapes.mockRejectedValue(new Error("timed out"));
    expect(await runJob()).toEqual([
      ["gtfs/shapes", false],
      ["gtfs/timetable", true],
    ]);
    expect(m.syncTripMeta).toHaveBeenCalledOnce();
    expect(m.syncLeftOutPatterns).toHaveBeenCalledWith(LEFT_OUT, true);
    expect(m.storeNetworkLines).not.toHaveBeenCalled();
  });

  it("builds lines after a failed sync when none are stored", async () => {
    m.syncTripMeta.mockRejectedValue(new Error("timed out"));
    m.getNetworkLinesJson.mockResolvedValue(null);
    expect(await runJob()).toEqual([
      ["gtfs/shapes", false],
      ["gtfs/lines", true],
      ["gtfs/timetable", true],
    ]);
  });

  it("records a failed lines build without failing the sync", async () => {
    m.storeNetworkLines.mockRejectedValue(new Error("no route has a line to draw"));
    expect(await runJob()).toEqual([
      ["gtfs/shapes", true],
      ["gtfs/lines", false],
      ["gtfs/timetable", true],
    ]);
  });

  it("says when some left-out routes could not be read", async () => {
    m.syncTripMeta.mockResolvedValue({
      upserted: 3,
      fromApi: LEFT_OUT,
      failedRoutes: 1,
      patterns: 1,
    });
    await runJob();
    expect(m.syncLeftOutPatterns).toHaveBeenCalledWith(LEFT_OUT, false);
  });

  it("records a failed timetable without failing the rest", async () => {
    m.syncTimetable.mockRejectedValue(new Error("GTFS zip 503"));
    expect(await runJob()).toEqual([
      ["gtfs/shapes", true],
      ["gtfs/lines", true],
      ["gtfs/timetable", false],
    ]);
  });
});
