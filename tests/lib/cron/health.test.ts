// tests/lib/cron/health.test.ts
// Unit tests for the health endpoint's projections. No Prisma mock: the
// only import from cleanup is type-only, so the module graph never reaches the
// client.
import type { CleanupRunDetail, RecordedCleanupRun } from "@/lib/cron/cleanup";
import { INGEST_STALE_SEC, projectCleanupHealth, projectIngestHealth } from "@/lib/cron/health";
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
