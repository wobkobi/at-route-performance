// tests/scripts/scheduler.test.ts
// The self-hosted scheduler's clock: Auckland wall time to instants, the two
// daylight-saving days, which jobs a tick fires, where each is sent, and the
// warning a held poll logs.
import { describe, expect, it } from "vitest";
import {
  dailyDue,
  dueJobs,
  heldWarning,
  jobOrigin,
  localClock,
  wallToInstant,
} from "../../scripts/scheduler";

const MIN = 60_000;
/**
 * An instant as an ISO string, for readable assertions.
 * @param t - Epoch ms.
 * @returns The ISO string.
 */
const iso = (t: number): string => new Date(t).toISOString();
const SYNC = "/api/ingest/gtfs/sync";
const SHAPES = "/api/ingest/gtfs/shapes";
const AGGREGATE = "/api/ingest/aggregate";
const CLEANUP = "/api/ingest/cleanup";
const WARM = "/api/warm";
/** The jobs that fire every other minute, which the daily-job tests leave out. */
const FREQUENT = ["/api/ingest/at", "/api/ingest/backup"];

describe("wallToInstant", () => {
  it("reads summer time as UTC+13 and winter time as UTC+12", () => {
    expect(iso(wallToInstant("2026-12-02", "02:00"))).toBe("2026-12-01T13:00:00.000Z");
    expect(iso(wallToInstant("2026-07-02", "02:00"))).toBe("2026-07-01T14:00:00.000Z");
  });

  it("round-trips through localClock", () => {
    const t = wallToInstant("2026-12-02", "23:59");
    expect(localClock(t)).toEqual({ day: "2026-12-02", hhmm: "23:59", minute: 59 });
  });

  it("moves a time the clocks skip to the same distance past the jump", () => {
    // 27 Sep 2026: 02:00 NZST becomes 03:00 NZDT, so 02:00-02:59 never happens.
    expect(localClock(wallToInstant("2026-09-27", "02:00")).hhmm).toBe("03:00");
    expect(localClock(wallToInstant("2026-09-27", "02:30")).hhmm).toBe("03:30");
  });

  it("takes the first pass through an hour the clocks repeat", () => {
    // 4 Apr 2027: 03:00 NZDT becomes 02:00 NZST, so 02:00-02:59 happens twice.
    expect(iso(wallToInstant("2027-04-04", "02:30"))).toBe("2027-04-03T13:30:00.000Z");
  });
});

describe("dailyDue", () => {
  it("keeps every job at its own time on an ordinary day", () => {
    const due = dailyDue("2026-12-02");
    /**
     * A job's due time as Auckland "HH:MM".
     * @param p - The job's path.
     * @returns The local time.
     */
    const local = (p: string): string => localClock(due.get(p) ?? 0).hhmm;
    expect([SYNC, SHAPES, AGGREGATE, CLEANUP, WARM].map(local)).toEqual([
      "02:00",
      "02:10",
      "02:30",
      "03:00",
      "04:10",
    ]);
  });

  it("shifts the skipped jobs an hour and keeps cleanup after the aggregate", () => {
    const due = dailyDue("2026-09-27");
    /**
     * A job's due time as Auckland "HH:MM".
     * @param p - The job's path.
     * @returns The local time.
     */
    const local = (p: string): string => localClock(due.get(p) ?? 0).hhmm;
    expect([SYNC, SHAPES, AGGREGATE, CLEANUP, WARM].map(local)).toEqual([
      "03:00",
      "03:10",
      "03:30",
      "04:00",
      "05:10",
    ]);
  });

  it("keeps the order and the 4am-or-later pre-warm on every day of a year", () => {
    const start = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 366; i++) {
      const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      const due = dailyDue(day);
      const times = [SYNC, SHAPES, AGGREGATE, CLEANUP, WARM].map((p) => due.get(p) ?? 0);
      expect(times, day).toEqual([...times].sort((a, b) => a - b));
      expect(localClock(due.get(WARM) ?? 0).hhmm >= "04:10", day).toBe(true);
      expect(localClock(due.get(SYNC) ?? 0).day, day).toBe(day);
    }
  });
});

describe("dueJobs", () => {
  /**
   * Half a second into a local minute, where a real tick lands.
   * @param day - Local date.
   * @param hhmm - Local time.
   * @returns Epoch ms.
   */
  const at = (day: string, hhmm: string): number => wallToInstant(day, hhmm) + 500;

  it("polls the realtime feed on even minutes and loads backups on odd ones", () => {
    expect(dueJobs(at("2026-12-02", "10:04"), new Map())).toEqual(["/api/ingest/at"]);
    expect(dueJobs(at("2026-12-02", "10:05"), new Map())).toEqual(["/api/ingest/backup"]);
  });

  it("fires a daily job once, however many ticks land on its minute", () => {
    // Seeded with the earlier jobs, as a scheduler that has been up since 02:00 would be.
    const fired = new Map([
      [`${SYNC}@2026-12-02`, at("2026-12-02", "02:00")],
      [`${SHAPES}@2026-12-02`, at("2026-12-02", "02:10")],
    ]);
    expect(dueJobs(at("2026-12-02", "02:30"), fired)).toEqual(["/api/ingest/at", AGGREGATE]);
    expect(dueJobs(at("2026-12-02", "02:30"), fired)).toEqual(["/api/ingest/at"]);
  });

  it("fires each nightly job once through the repeated hour", () => {
    const fired = new Map<string, number>();
    const first = wallToInstant("2027-04-04", "02:00");
    const out: string[] = [];
    // Two hours of ticks from the first 02:00 covers both passes through it.
    for (let t = first; t < first + 120 * MIN; t += MIN) out.push(...dueJobs(t + 500, fired));
    expect(out.filter((p) => !FREQUENT.includes(p))).toEqual([SYNC, SHAPES, AGGREGATE]);
  });

  it("catches up a job missed by a restart, but not one missed for long", () => {
    // Started at 02:45: the aggregate is 15 minutes late and still runs; sync
    // (45) and shapes (35) are past the 30-minute window and wait for tomorrow.
    expect(dueJobs(at("2026-12-02", "02:45"), new Map())).toEqual([
      "/api/ingest/backup",
      AGGREGATE,
    ]);
  });

  it("keeps the schedule's spacing when a restart leaves several jobs to catch up", () => {
    // Back at 02:32: shapes (22 minutes late) and the aggregate (2) are both in
    // the window, but running them together could exhaust the memory limit.
    const fired = new Map<string, number>();
    const start = wallToInstant("2026-12-02", "02:32");
    const out: string[] = [];
    for (let t = start; t < start + 150 * MIN; t += MIN) {
      for (const p of dueJobs(t + 500, fired))
        if (!FREQUENT.includes(p)) out.push(`${p} ${localClock(t).hhmm}`);
    }
    expect(out).toEqual([
      `${SHAPES} 02:32`,
      `${AGGREGATE} 02:52`,
      `${CLEANUP} 03:22`,
      `${WARM} 04:32`,
    ]);
  });

  it("gives cleanup its full gap behind an aggregate caught up just before it", () => {
    const fired = new Map<string, number>();
    const start = wallToInstant("2026-12-02", "02:59");
    const out: string[] = [];
    for (let t = start; t < start + 40 * MIN; t += MIN) {
      for (const p of dueJobs(t + 500, fired))
        if (!FREQUENT.includes(p)) out.push(`${p} ${localClock(t).hhmm}`);
    }
    expect(out).toEqual([`${AGGREGATE} 02:59`, `${CLEANUP} 03:29`]);
  });
});

describe("heldWarning", () => {
  const AT = "/api/ingest/at";

  it("warns when a 200 poll held writes back, saying whether they were spooled", () => {
    expect(heldWarning(AT, JSON.stringify({ inserted: 0, held: 3, spooled: true }))).toBe(
      "WARN /api/ingest/at held 3 writes (database unreachable or too slow), spooled for replay",
    );
    expect(heldWarning(AT, JSON.stringify({ held: 1, spooled: false }))).toBe(
      "WARN /api/ingest/at held 1 write (database unreachable or too slow), NOT spooled, rows lost",
    );
  });

  it("stays quiet for a poll that held nothing, or a body that is not the poll's JSON", () => {
    expect(heldWarning(AT, JSON.stringify({ inserted: 400, held: 0, spooled: false }))).toBeNull();
    expect(heldWarning(AT, JSON.stringify({ started: true }))).toBeNull();
    expect(heldWarning(AT, "not json")).toBeNull();
    expect(heldWarning(AT, "null")).toBeNull();
  });
});

describe("jobOrigin", () => {
  const origins = { collector: "http://collector:3000", site: "http://10.0.0.53:3010" };

  it("sends the cache warm to the public site", () => {
    expect(jobOrigin(WARM, origins)).toBe(origins.site);
  });

  it("sends every ingest job to the collector", () => {
    for (const path of [...FREQUENT, SYNC, SHAPES, AGGREGATE, CLEANUP]) {
      expect(jobOrigin(path, origins)).toBe(origins.collector);
    }
  });

  it("sends an unknown path to the collector", () => {
    expect(jobOrigin("/api/other", origins)).toBe(origins.collector);
  });
});
