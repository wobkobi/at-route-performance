// tests/lib/cron/health.test.ts
// Unit tests for the health endpoint's projections. No Prisma mock: the
// only import from cleanup is type-only, so the module graph never reaches the
// client.
import type { CleanupRunDetail, RecordedCleanupRun } from "@/lib/cron/cleanup";
import {
  ARRIVAL_STALE_SEC,
  INGEST_STALE_SEC,
  projectArrivalHealth,
  projectCleanupHealth,
  projectIngestHealth,
} from "@/lib/cron/health";
import { describe, expect, it } from "vitest";

/**
 * A recorded cleanup run carrying the full detail shape.
 * @param ranAt - When the run finished.
 * @param over - Fields to override on the detail.
 * @returns The record.
 */
function run(ranAt: string, over: Partial<CleanupRunDetail> = {}): RecordedCleanupRun {
  return {
    completedAt: new Date(ranAt),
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
      applied: true,
      dryRun: false,
      refused: null,
      ...over,
    },
  };
}

describe("projectCleanupHealth", () => {
  it("reports the newest run that recorded a window", () => {
    expect(
      projectCleanupHealth([
        run("2026-09-26T15:02:00.000Z"),
        run("2026-09-25T15:02:00.000Z", { retentionDays: 14 }),
      ]),
    ).toEqual({
      retentionDays: 3652,
      cutoff: "2016-10-05T16:00:00.000Z",
      ranAt: "2026-09-26T15:02:00.000Z",
      applied: true,
      dryRun: false,
      refused: null,
    });
  });

  it("shows a refusal rather than skipping past it", () => {
    const refused = projectCleanupHealth([
      run("2026-09-26T15:02:00.000Z", { applied: false, refused: "over the 2% ceiling" }),
      run("2026-09-25T15:02:00.000Z"),
    ]);
    expect(refused?.applied).toBe(false);
    expect(refused?.refused).toBe("over the 2% ceiling");
  });

  it("is null when no run has a detail yet", () => {
    expect(projectCleanupHealth([])).toBeNull();
    expect(
      projectCleanupHealth([{ completedAt: new Date(), success: true, detail: null }]),
    ).toBeNull();
  });
});

describe("projectIngestHealth", () => {
  const now = new Date("2026-12-03T01:00:00.000Z");

  it("is ok while the newest poll is inside the stale window", () => {
    const at = new Date(now.getTime() - 90_000);
    expect(projectIngestHealth("up", at, now)).toEqual({
      ok: true,
      lastIngestAgeSec: 90,
      ingest: "fresh",
    });
  });

  it("holds ok at exactly the limit and fails one second past it", () => {
    const atLimit = new Date(now.getTime() - INGEST_STALE_SEC * 1000);
    expect(projectIngestHealth("up", atLimit, now).ok).toBe(true);
    const past = new Date(atLimit.getTime() - 1000);
    expect(projectIngestHealth("up", past, now)).toEqual({
      ok: false,
      lastIngestAgeSec: INGEST_STALE_SEC + 1,
      ingest: "stale",
    });
  });

  it("fails when the database answered but no poll has ever succeeded", () => {
    expect(projectIngestHealth("up", null, now)).toEqual({
      ok: false,
      lastIngestAgeSec: null,
      ingest: "stale",
    });
  });

  it("fails with an unknown age when the database is down", () => {
    expect(projectIngestHealth("down", new Date(now), now)).toEqual({
      ok: false,
      lastIngestAgeSec: null,
      ingest: "unknown",
    });
  });

  it("reads a poll stamped a moment ahead of the clock as age zero", () => {
    const ahead = new Date(now.getTime() + 2_000);
    expect(projectIngestHealth("up", ahead, now).lastIngestAgeSec).toBe(0);
  });
});

describe("projectArrivalHealth", () => {
  // 12:00 NZDT on 4 Dec, well inside service hours.
  const midday = new Date("2026-12-03T23:00:00.000Z");

  /**
   * An instant a number of seconds before another.
   * @param at - The reference instant.
   * @param sec - Seconds to go back.
   * @returns The earlier instant.
   */
  const before = (at: Date, sec: number): Date => new Date(at.getTime() - sec * 1000);

  /** Far past the limit, so only the hour decides the verdict. */
  const THREE_HOURS = 3 * 3600;

  it("is fresh while the newest arrival due is inside the window", () => {
    expect(projectArrivalHealth("up", before(midday, 120), midday)).toEqual({
      ok: true,
      lastArrivalAgeSec: 120,
      arrivals: "fresh",
    });
  });

  it("holds at exactly the limit and goes stale one second past it", () => {
    expect(projectArrivalHealth("up", before(midday, ARRIVAL_STALE_SEC), midday).ok).toBe(true);
    expect(projectArrivalHealth("up", before(midday, ARRIVAL_STALE_SEC + 1), midday)).toEqual({
      ok: false,
      lastArrivalAgeSec: ARRIVAL_STALE_SEC + 1,
      arrivals: "stale",
    });
  });

  it("is stale during service hours when no arrival is on record", () => {
    expect(projectArrivalHealth("up", null, midday)).toEqual({
      ok: false,
      lastArrivalAgeSec: null,
      arrivals: "stale",
    });
  });

  it("starts checking at 06:00 Auckland time, not a minute before", () => {
    // 05:59 and 06:00 NZDT on 4 Dec.
    const lastOff = new Date("2026-12-03T16:59:00.000Z");
    const firstOn = new Date("2026-12-03T17:00:00.000Z");
    expect(projectArrivalHealth("up", before(lastOff, THREE_HOURS), lastOff)).toEqual({
      ok: true,
      lastArrivalAgeSec: THREE_HOURS,
      arrivals: "off-hours",
    });
    expect(projectArrivalHealth("up", before(firstOn, THREE_HOURS), firstOn).arrivals).toBe(
      "stale",
    );
  });

  it("stops checking at 23:00 Auckland time", () => {
    // 22:59 and 23:00 NZDT on 4 Dec.
    const lastOn = new Date("2026-12-04T09:59:00.000Z");
    const firstOff = new Date("2026-12-04T10:00:00.000Z");
    expect(projectArrivalHealth("up", before(lastOn, THREE_HOURS), lastOn).arrivals).toBe("stale");
    expect(projectArrivalHealth("up", before(firstOff, THREE_HOURS), firstOff)).toEqual({
      ok: true,
      lastArrivalAgeSec: THREE_HOURS,
      arrivals: "off-hours",
    });
  });

  it("follows Auckland standard time in winter", () => {
    // 05:59 and 06:00 NZST on 1 Jul, twelve hours ahead of UTC rather than thirteen.
    const lastOff = new Date("2026-06-30T17:59:00.000Z");
    const firstOn = new Date("2026-06-30T18:00:00.000Z");
    expect(projectArrivalHealth("up", null, lastOff).arrivals).toBe("off-hours");
    expect(projectArrivalHealth("up", null, firstOn).arrivals).toBe("stale");
  });

  it("is unknown when the database is down, leaving the ingest check to fail the probe", () => {
    expect(projectArrivalHealth("down", null, midday)).toEqual({
      ok: true,
      lastArrivalAgeSec: null,
      arrivals: "unknown",
    });
  });

  it("reads an arrival a moment ahead of the clock as age zero", () => {
    expect(projectArrivalHealth("up", before(midday, -2), midday).lastArrivalAgeSec).toBe(0);
  });
});
