// tests/app/api/ingest/aggregate/route.test.ts
// Handler tests for POST /api/ingest/aggregate: auth, date validation, the
// explicit-date and catch-up forms, one IngestRun row per day, and a day whose
// sub-pass failed recorded as failed.
import { POST } from "@/app/api/ingest/aggregate/route";
import { aggregateDay, dayHasEvents, dayRollupComplete } from "@/lib/cron/aggregate";
import { recordIngestRun } from "@/lib/feed/ingest-run";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron/aggregate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cron/aggregate")>()),
  aggregateDay: vi.fn(),
  dayRollupComplete: vi.fn(),
  dayHasEvents: vi.fn(),
}));
vi.mock("@/lib/feed/ingest-run", () => ({ recordIngestRun: vi.fn() }));
// `after` needs a request context in Next; run the deferred work inline instead.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  /**
   * Run deferred work at once and keep its promise so a test can await it.
   * @param fn - The deferred work.
   */
  after: (fn: () => Promise<void> | void): void => {
    pending.push(Promise.resolve(fn()));
  },
}));

const pending: Promise<void>[] = [];
const mockedAggregateDay = vi.mocked(aggregateDay);
const mockedComplete = vi.mocked(dayRollupComplete);
const mockedHasEvents = vi.mocked(dayHasEvents);
const mockedRecord = vi.mocked(recordIngestRun);

/**
 * An authorised POST to the aggregate endpoint.
 * @param qs - Query string, including the leading `?` when present.
 * @returns The request.
 */
function post(qs = ""): Request {
  return new Request(`http://x/api/ingest/aggregate${qs}`, {
    method: "POST",
    headers: { authorization: "Bearer test-cron-secret-of-thirty-two-chars" },
  });
}

describe("POST /api/ingest/aggregate", () => {
  beforeEach(() => {
    process.env.CRON_SECRET = "test-cron-secret-of-thirty-two-chars";
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mockedAggregateDay.mockResolvedValue({
      aggregated: 3,
      hourly: 40,
      punctuality: 3,
      vehicleSets: 3,
      ghosts: { trips: 10, flagged: 2, hidden: 0 },
      failures: {},
    });
    mockedComplete.mockResolvedValue(true);
    mockedHasEvents.mockResolvedValue(true);
  });
  afterEach(async () => {
    await Promise.all(pending.splice(0));
    vi.restoreAllMocks();
    mockedAggregateDay.mockReset();
    mockedRecord.mockReset();
    mockedHasEvents.mockReset();
    delete process.env.CRON_SECRET;
  });

  it("refuses an unauthorised call", async () => {
    const res = await POST(new Request("http://x/api/ingest/aggregate", { method: "POST" }));
    expect(res.status).toBe(401);
    expect(mockedAggregateDay).not.toHaveBeenCalled();
  });

  it("refuses an impossible calendar date", async () => {
    const res = await POST(post("?date=2026-02-31"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_query" });
    expect(mockedAggregateDay).not.toHaveBeenCalled();
  });

  it("answers in the error envelope when the catch-up reads fail", async () => {
    mockedComplete.mockRejectedValue(new Error("boom"));
    const res = await POST(post());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "server_error", message: "The request failed." });
    expect(mockedAggregateDay).not.toHaveBeenCalled();
  });

  it("aggregates exactly the requested day and records one run", async () => {
    const res = await POST(post("?date=2026-09-11"));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true, dates: ["2026-09-11"] });
    await Promise.all(pending.splice(0));
    expect(mockedAggregateDay).toHaveBeenCalledTimes(1);
    expect(mockedAggregateDay.mock.calls[0]?.[1]).toBe("2026-09-11");
    expect(mockedRecord).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "aggregate", success: true, count: 3 }),
    );
  });

  it("catches up the earlier days that have events but did not roll up whole, oldest first", async () => {
    mockedComplete.mockImplementation((date) => Promise.resolve(date !== "2026-09-10"));
    vi.useFakeTimers();
    // 12 Sep 2026 12:00 UTC: the last completed service day is 2026-09-11.
    vi.setSystemTime(new Date("2026-09-12T12:00:00Z"));
    const res = await POST(post());
    vi.useRealTimers();
    expect(await res.json()).toEqual({ started: true, dates: ["2026-09-10", "2026-09-11"] });
    await Promise.all(pending.splice(0));
    expect(mockedAggregateDay.mock.calls.map((c) => c[1])).toEqual(["2026-09-10", "2026-09-11"]);
    expect(mockedRecord).toHaveBeenCalledTimes(2);
    // The arrivals are read only for the one day that was not complete.
    expect(mockedHasEvents.mock.calls.map((c) => c[0])).toEqual(["2026-09-10"]);
  });

  it("looks back a month and takes at most three earlier days, oldest first", async () => {
    // The 9 Nov - 2 Dec outage: everything before it rolled up, nothing in it did.
    mockedComplete.mockImplementation((date) => Promise.resolve(date < "2026-11-09"));
    mockedHasEvents.mockImplementation((date) =>
      Promise.resolve(date === "2026-11-09" || date >= "2026-11-28"),
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
    const res = await POST(post());
    vi.useRealTimers();
    expect(await res.json()).toEqual({
      started: true,
      dates: ["2026-11-09", "2026-11-28", "2026-11-29", "2026-12-02"],
    });
    expect(mockedComplete).toHaveBeenCalledTimes(30);
  });

  it("records a day whose sub-pass failed as failed, with the failure in its detail", async () => {
    mockedAggregateDay.mockResolvedValue({
      aggregated: 4,
      hourly: null,
      punctuality: 4,
      vehicleSets: 4,
      ghosts: { trips: 0, flagged: 0, hidden: 0 },
      failures: { hourly: "HourlyRouteSummary upsert: 1 entry failed" },
    });
    await POST(post("?date=2026-09-11"));
    await Promise.all(pending.splice(0));
    expect(mockedRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        count: 4,
        error: "2026-09-11: partial, hourly: HourlyRouteSummary upsert: 1 entry failed",
        detail: expect.objectContaining({
          date: "2026-09-11",
          failures: { hourly: "HourlyRouteSummary upsert: 1 entry failed" },
        }) as unknown,
      }),
    );
  });

  it("records a failed day and still runs the others", async () => {
    mockedComplete.mockResolvedValue(false);
    mockedAggregateDay
      .mockRejectedValueOnce(new Error("ghost pass: 1 entry failed"))
      .mockResolvedValue({
        aggregated: 5,
        hourly: 60,
        punctuality: 5,
        vehicleSets: 5,
        ghosts: { trips: 1, flagged: 0, hidden: 0 },
        failures: {},
      });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T12:00:00Z"));
    const res = await POST(post());
    vi.useRealTimers();
    expect(res.status).toBe(202);
    await Promise.all(pending.splice(0));
    // Three catch-up days (the oldest of the month) and yesterday.
    expect(mockedAggregateDay).toHaveBeenCalledTimes(4);
    expect(mockedRecord).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: "2026-08-12: ghost pass: 1 entry failed" }),
    );
    expect(mockedRecord).toHaveBeenCalledWith(expect.objectContaining({ success: true, count: 5 }));
  });
});
