// tests/app/api/health/route.test.ts
// Handler test for GET /api/health: the deployed version, the cleanup window,
// the 503 an outage, a stalled ingest or a run of polls landing no arrivals
// answers (the uptime monitor's signal), and that the probe is real collection
// reads - the newest successful realtime poll and the newest arrival due -
// because a ping answers while the read path behind it is degraded. The clock is
// pinned to Auckland midday so the arrival check applies unless a test moves it.
import { GET } from "@/app/api/health/route";
import { recentCleanupRuns, type RecordedCleanupRun } from "@/lib/cron/cleanup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../../../../package.json";

/** The ingest-run read the probe sends. Hoisted so the module mock closes over it. */
const findFirst = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
/** The arrival read the probe sends alongside it. */
const arrivalFindFirst = vi.hoisted(() => vi.fn<() => Promise<unknown>>());

/** 12:00 NZDT on 4 Dec, inside the hours the arrival check applies. */
const MIDDAY = new Date("2026-12-03T23:00:00.000Z");

vi.mock("@/lib/cron/cleanup", () => ({ recentCleanupRuns: vi.fn() }));
/**
 * The real fallback's behaviour without its log line.
 * @param _read - Names the read (unused).
 * @param fallback - What the catch substitutes.
 * @returns A catch handler returning `fallback`.
 */
function readFallback<T>(_read: string, fallback: T): () => T {
  return () => fallback;
}

vi.mock("@/lib/db", () => ({
  prisma: { ingestRun: { findFirst }, arrivalEvent: { findFirst: arrivalFindFirst } },
  readFallback,
}));

/** The probe's JSON body. */
interface HealthBody {
  ok: boolean;
  version: string;
  time: string;
  database: "up" | "down";
  databaseMs: number;
  lastIngestAgeSec: number | null;
  ingest: "fresh" | "stale" | "unknown";
  lastArrivalAgeSec: number | null;
  arrivals: "fresh" | "stale" | "off-hours" | "unknown";
  cleanup: { retentionDays: number; dryRun: boolean } | null;
}

const recorded: RecordedCleanupRun = {
  completedAt: new Date("2026-09-26T15:02:00.000Z"),
  success: true,
  detail: {
    retentionDays: 3652,
    summaryDays: null,
    cutoff: "2016-10-05T16:00:00.000Z",
    doomedEvents: 0,
    doomedTrips: 0,
    totalEvents: 3_350_000,
    share: 0,
    lastAppliedCutoff: null,
    forced: false,
    applied: false,
    dryRun: true,
    refused: null,
  },
};

/**
 * The probe read's answer for a poll that finished `secondsAgo` before now.
 * @param secondsAgo - Age of the newest successful poll.
 * @returns The row the read resolves to.
 */
function pollAgo(secondsAgo: number): { completedAt: Date } {
  return { completedAt: new Date(Date.now() - secondsAgo * 1000) };
}

/**
 * The arrival read's answer for an arrival scheduled `secondsAgo` before now.
 * @param secondsAgo - Age of the newest arrival due.
 * @returns The row the read resolves to.
 */
function arrivalAgo(secondsAgo: number): { scheduledAt: Date } {
  return { scheduledAt: new Date(Date.now() - secondsAgo * 1000) };
}

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(MIDDAY);
    vi.mocked(recentCleanupRuns).mockReset();
    findFirst.mockReset();
    arrivalFindFirst.mockReset();
    arrivalFindFirst.mockResolvedValue(arrivalAgo(60));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the package version, the ingest age and the cleanup window, and forbids caching", async () => {
    findFirst.mockResolvedValue(pollAgo(60));
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as HealthBody;
    expect(body.ok).toBe(true);
    expect(body.version).toBe(pkg.version);
    expect(Number.isNaN(Date.parse(body.time))).toBe(false);
    expect(body.database).toBe("up");
    expect(body.databaseMs).toBeGreaterThanOrEqual(0);
    expect(body.lastIngestAgeSec).toBeGreaterThanOrEqual(59);
    expect(body.lastIngestAgeSec).toBeLessThanOrEqual(61);
    expect(body.ingest).toBe("fresh");
    expect(body.lastArrivalAgeSec).toBe(60);
    expect(body.arrivals).toBe("fresh");
    expect(body.cleanup).toMatchObject({ retentionDays: 3652, dryRun: true });
  });

  it("probes with indexed reads of the newest successful poll and the newest arrival due", async () => {
    // A ping is answered by the server while the query path behind it queues, so
    // swapping this back for one would report a degraded read path as healthy.
    findFirst.mockResolvedValue(pollAgo(60));
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    await GET();
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({
      where: { endpoint: "at", success: true },
      orderBy: { completedAt: "desc" },
      select: { completedAt: true },
    });
    // Capped at now and sorted on scheduledAt alone, so it rides the
    // [scheduledAt, routeId] index and stops at the first key.
    expect(arrivalFindFirst).toHaveBeenCalledTimes(1);
    expect(arrivalFindFirst).toHaveBeenCalledWith({
      where: { scheduledAt: { lte: MIDDAY } },
      orderBy: { scheduledAt: "desc" },
      select: { scheduledAt: true },
    });
  });

  it("answers 503 when polls land but no arrival is due in twenty minutes of service hours", async () => {
    findFirst.mockResolvedValue(pollAgo(60));
    arrivalFindFirst.mockResolvedValue(arrivalAgo(21 * 60));
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.ingest).toBe("fresh");
    expect(body.arrivals).toBe("stale");
    expect(body.lastArrivalAgeSec).toBe(21 * 60);
  });

  it("stays ok overnight however old the newest arrival is", async () => {
    // 03:00 NZDT, outside the hours the arrival check applies.
    vi.setSystemTime(new Date("2026-12-03T14:00:00.000Z"));
    findFirst.mockResolvedValue(pollAgo(60));
    arrivalFindFirst.mockResolvedValue(arrivalAgo(3 * 3600));
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthBody;
    expect(body.arrivals).toBe("off-hours");
    expect(body.lastArrivalAgeSec).toBe(3 * 3600);
  });

  it("answers 503 when the newest poll is older than ten minutes", async () => {
    // The 9 Nov outage: the site served while every poll spooled and none recorded.
    findFirst.mockResolvedValue(pollAgo(11 * 60));
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.database).toBe("up");
    expect(body.ingest).toBe("stale");
    expect(body.lastIngestAgeSec).toBeGreaterThan(600);
  });

  it("answers 503 when the database answers but no poll has ever succeeded", async () => {
    findFirst.mockResolvedValue(null);
    vi.mocked(recentCleanupRuns).mockResolvedValue([recorded]);
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.database).toBe("up");
    expect(body.lastIngestAgeSec).toBeNull();
  });

  it("still answers ok when only the cleanup read fails, with a null window", async () => {
    findFirst.mockResolvedValue(pollAgo(30));
    vi.mocked(recentCleanupRuns).mockRejectedValue(new Error("no database"));
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthBody;
    expect(body.ok).toBe(true);
    expect(body.database).toBe("up");
    expect(body.cleanup).toBeNull();
  });

  it("answers 503 for an unreachable database without asking it for the window", async () => {
    findFirst.mockRejectedValue(new Error("Can't reach database server at `nas.local:27019`"));
    const res = await GET();
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.ok).toBe(false);
    expect(body.version).toBe(pkg.version);
    expect(body.database).toBe("down");
    expect(body.databaseMs).toBeGreaterThanOrEqual(0);
    expect(body.lastIngestAgeSec).toBeNull();
    expect(body.ingest).toBe("unknown");
    expect(body.arrivals).toBe("unknown");
    expect(body.cleanup).toBeNull();
    expect(recentCleanupRuns).not.toHaveBeenCalled();
  });

  it("calls a read that never answers down on the five-second bound", async () => {
    // The whole point of the bound: an unreachable server otherwise holds the
    // request for the driver's ~30s server-selection timeout, and a monitor
    // records a hung probe rather than a down database.
    vi.useFakeTimers();
    findFirst.mockReturnValue(new Promise<never>(() => {}));
    const pending = GET();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.database).toBe("down");
    expect(recentCleanupRuns).not.toHaveBeenCalled();
  });

  it("holds the arrival read to the same five-second bound", async () => {
    vi.useFakeTimers();
    findFirst.mockResolvedValue(pollAgo(60));
    arrivalFindFirst.mockReturnValue(new Promise<never>(() => {}));
    const pending = GET();
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthBody;
    expect(body.database).toBe("down");
    expect(recentCleanupRuns).not.toHaveBeenCalled();
  });
});
