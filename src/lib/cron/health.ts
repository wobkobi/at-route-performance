// src/lib/cron/health.ts
// What GET /api/health reports, as pure projections: the cleanup window over the
// recorded runs, the ingest verdict over the newest poll, and the arrivals verdict
// over the newest arrival due, so the handler stays thin and every shape is
// testable without a database.
import type { RecordedCleanupRun } from "@/lib/cron/cleanup";
import { nzLocalHour } from "@/lib/time/service-day";

/** The cleanup window as the health probe reports it. */
export interface HealthCleanup {
  retentionDays: number;
  /** ISO cutoff the run used. */
  cutoff: string;
  /** ISO instant the run finished. */
  ranAt: string;
  applied: boolean;
  dryRun: boolean;
  /** Why a guard refused, or null. */
  refused: string | null;
}

/**
 * The newest cleanup run's window. Takes the newest run that recorded a detail
 * at all, applied or not: a refusal is exactly what an operator needs to see
 * here, and skipping past it would report the last run that went through as
 * though it were last night's.
 * @param runs - Recent cleanup runs, newest first.
 * @returns The window, or null when no run has recorded one.
 */
export function projectCleanupHealth(runs: readonly RecordedCleanupRun[]): HealthCleanup | null {
  const run = runs.find((r) => r.detail !== null);
  if (!run?.detail) return null;
  return {
    retentionDays: run.detail.retentionDays,
    cutoff: run.detail.cutoff,
    ranAt: run.completedAt.toISOString(),
    applied: run.detail.applied,
    dryRun: run.detail.dryRun,
    refused: run.detail.refused,
  };
}

/**
 * How old the newest successful realtime poll may be before the probe reports
 * the site unhealthy. The scheduler polls every two minutes, so ten minutes is
 * four missed polls in a row: long enough that a slow poll or a scheduler
 * restart does not trip it, short enough that an outage alerts within the
 * quarter hour rather than three weeks later.
 */
export const INGEST_STALE_SEC = 10 * 60;

/** Whether the realtime ingest is landing, as the health probe reports it. */
export interface IngestHealth {
  /** True only when the database answered and the newest poll is fresh. */
  ok: boolean;
  /** Seconds since the newest successful poll finished, or null when none is known. */
  lastIngestAgeSec: number | null;
  /** "fresh", "stale" (too old, or never recorded) or "unknown" (database down). */
  ingest: "fresh" | "stale" | "unknown";
}

/**
 * Judge the probe's read. A database that is down makes the ingest age
 * unknowable, and that is unhealthy in itself: polls spool and record nothing
 * while it lasts. A database that answered with no successful poll on record
 * is stale too - a fresh deployment reads that way for its first two minutes,
 * which a monitor waiting for consecutive failures rides out.
 * @param database - The probe's verdict on the database.
 * @param lastIngestAt - When the newest successful `at` poll finished, or null.
 * @param now - The current instant.
 * @returns The verdict, the age in whole seconds and its label.
 */
export function projectIngestHealth(
  database: "up" | "down",
  lastIngestAt: Date | null,
  now: Date,
): IngestHealth {
  if (database === "down") return { ok: false, lastIngestAgeSec: null, ingest: "unknown" };
  if (!lastIngestAt) return { ok: false, lastIngestAgeSec: null, ingest: "stale" };
  // Clamped at zero: a poll recorded a moment after this clock was read is fresh, not negative.
  const age = Math.max(0, Math.round((now.getTime() - lastIngestAt.getTime()) / 1000));
  const fresh = age <= INGEST_STALE_SEC;
  return { ok: fresh, lastIngestAgeSec: age, ingest: fresh ? "fresh" : "stale" };
}

/**
 * How old the newest arrival due by now may be, during service hours, before
 * the probe reports the site unhealthy. A healthy network has arrivals due
 * every minute from first service to last, so twenty minutes without one means
 * polls are landing but writing nothing, which the ingest check cannot see.
 */
export const ARRIVAL_STALE_SEC = 20 * 60;

/** First Auckland-local hour the arrival check applies, inclusive. */
export const ARRIVAL_CHECK_FROM_HOUR = 6;

/**
 * Auckland-local hour the arrival check stops applying, exclusive. Late-night
 * and early-morning service is thin enough that a twenty-minute gap is normal.
 */
export const ARRIVAL_CHECK_TO_HOUR = 23;

/** Whether arrivals are still landing, as the health probe reports it. */
export interface ArrivalHealth {
  /** False only when arrivals are stale; off-hours and unknown do not fail the probe. */
  ok: boolean;
  /** Seconds since the newest arrival due by now was scheduled, or null when none is known. */
  lastArrivalAgeSec: number | null;
  /**
   * "fresh", "stale" (too old, or none on record during service hours),
   * "off-hours" (outside the hours the check applies) or "unknown" (database down).
   */
  arrivals: "fresh" | "stale" | "off-hours" | "unknown";
}

/**
 * Judge the newest arrival the probe read. Unknown when the database is down,
 * since the ingest check already fails the probe for that. Outside
 * {@link ARRIVAL_CHECK_FROM_HOUR}-{@link ARRIVAL_CHECK_TO_HOUR} Auckland time
 * the age is still reported but never fails the probe.
 * @param database - The probe's verdict on the database.
 * @param lastArrivalAt - The `scheduledAt` of the newest arrival due by now, or null.
 * @param now - The current instant.
 * @returns The verdict, the age in whole seconds and its label.
 */
export function projectArrivalHealth(
  database: "up" | "down",
  lastArrivalAt: Date | null,
  now: Date,
): ArrivalHealth {
  if (database === "down") return { ok: true, lastArrivalAgeSec: null, arrivals: "unknown" };
  const age = lastArrivalAt
    ? Math.max(0, Math.round((now.getTime() - lastArrivalAt.getTime()) / 1000))
    : null;
  const hour = nzLocalHour(now);
  if (hour < ARRIVAL_CHECK_FROM_HOUR || hour >= ARRIVAL_CHECK_TO_HOUR) {
    return { ok: true, lastArrivalAgeSec: age, arrivals: "off-hours" };
  }
  const fresh = age != null && age <= ARRIVAL_STALE_SEC;
  return { ok: fresh, lastArrivalAgeSec: age, arrivals: fresh ? "fresh" : "stale" };
}
