// src/app/api/ingest/aggregate/route.ts
// Cron-only POST that rolls completed NZ service days into per-route
// DailyRouteSummary rows (see lib/cron/aggregate.ts). Without `?date=` it covers
// yesterday plus up to three earlier days from the last month that have events
// but did not roll up whole, oldest first, so a night the cron missed, a day
// whose ghost pass failed, or one a sub-pass left incomplete is caught up by a
// later run rather than lost. Each day is its own unit: it succeeds or fails on
// its own, records its own IngestRun row, and a failure does not stop the
// others. The window matches the live dashboard (4am Auckland, half-open).
import { apiError, readFailed } from "@/lib/api-error";
import {
  aggregateDay,
  catchUpCandidates,
  catchUpDates,
  dayHasEvents,
  dayRollupComplete,
} from "@/lib/cron/aggregate";
import { requireCronAuth } from "@/lib/cron/auth";
import { recordIngestRun } from "@/lib/feed/ingest-run";
import { nzServiceDayRange, nzServiceDayString, shiftDays } from "@/lib/time/service-day";
import { aggregateQuery, queryIssues } from "@/lib/validate";
import { after, NextResponse } from "next/server";

/**
 * Roll each service date up in turn, recording one IngestRun per day. Invoked
 * via `after` so the 202 response is sent first, and the scheduler's request,
 * which gives up at 150s, never depends on how long the rollup takes.
 * @param startTime - Epoch ms when the request arrived.
 * @param dates - Service dates (`YYYY-MM-DD`) to aggregate, oldest first.
 */
async function runAggregate(startTime: number, dates: readonly string[]): Promise<void> {
  for (const serviceDate of dates) {
    const dayStart = Date.now();
    try {
      const { aggregated, hourly, punctuality, vehicleSets, ghosts, failures } = await aggregateDay(
        nzServiceDayRange(serviceDate),
        serviceDate,
      );
      const failed = Object.entries(failures);
      console.log(failed.length > 0 ? "[AGGREGATE] Partial" : "[AGGREGATE] Complete", {
        date: serviceDate,
        aggregated,
        hourly,
        punctuality,
        vehicle_sets: vehicleSets,
        ghost_trips: ghosts.trips,
        ghost_rows: ghosts.flagged,
        ghost_runs: ghosts.hidden,
        failed: failed.map(([pass]) => pass),
        duration_ms: Date.now() - dayStart,
      });
      // A sub-pass failure leaves the daily rows standing but records the run as
      // failed, so an alert on `success` sees it; the missing marker keeps the
      // day in the next run's catch-up (see dayRollupComplete).
      await recordIngestRun({
        endpoint: "aggregate",
        startedAt: new Date(startTime),
        success: failed.length === 0,
        count: aggregated,
        ...(failed.length > 0
          ? {
              error: `${serviceDate}: partial, ${failed.map(([pass, msg]) => `${pass}: ${msg}`).join("; ")}`,
            }
          : {}),
        detail: { date: serviceDate, hourly, punctuality, vehicleSets, failures },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      console.error("[AGGREGATE] Failed", {
        date: serviceDate,
        error: msg,
        duration_ms: Date.now() - dayStart,
      });
      await recordIngestRun({
        endpoint: "aggregate",
        startedAt: new Date(startTime),
        success: false,
        error: `${serviceDate}: ${msg}`,
        detail: { date: serviceDate },
      });
    }
  }
}

/**
 * Compute DailyRouteSummary for every route on one or more NZ service days.
 * With `?date=` exactly that day; otherwise the most recently completed day plus
 * the catch-up rule's pick from the month before it (see catchUpDates). Validates
 * the date, acknowledges, then aggregates after the response; each day's outcome
 * is recorded in IngestRun and the server log.
 * @param request - Request with optional `?date=YYYY-MM-DD` query param (treated as
 *   the NZ service date).
 * @returns 202 JSON `{ started, dates }`; 400/401 on bad input, 503/500 when the
 *   catch-up reads fail.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const startTime = Date.now();

  const denied = requireCronAuth(request);
  if (denied) return denied;

  // Calendar-valid check, not just shape: an impossible date (2026-02-31)
  // would silently normalise onto a different service day.
  const parsed = aggregateQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) {
    return apiError(400, "invalid_query", "Use a real YYYY-MM-DD calendar date.", {
      issues: queryIssues(parsed.error.issues),
    });
  }

  let dates: string[];
  if (parsed.data.date) {
    dates = [parsed.data.date];
  } else {
    // The most recently completed service day (24 h ago is always done), then
    // the catch-up rule over the month before it. Completeness is read first and
    // the arrivals only for the days that are not complete, so a healthy month
    // costs no ArrivalEvent read at all.
    const yesterday = shiftDays(nzServiceDayString(), -1);
    const candidates = catchUpCandidates(yesterday);
    const complete = new Map<string, boolean>();
    const withEvents = new Map<string, boolean>();
    try {
      const done = await Promise.all(candidates.map(dayRollupComplete));
      candidates.forEach((d, i) => complete.set(d, done[i] ?? true));
      const open = candidates.filter((d) => complete.get(d) === false);
      const hasEvents = await Promise.all(open.map(dayHasEvents));
      open.forEach((d, i) => withEvents.set(d, hasEvents[i] ?? false));
    } catch (err) {
      return readFailed("aggregate-catch-up", err);
    }
    dates = catchUpDates(
      yesterday,
      (date) => complete.get(date) ?? true,
      (date) => withEvents.get(date) ?? false,
    );
  }

  after(() => runAggregate(startTime, dates));

  return NextResponse.json({ started: true, dates }, { status: 202 });
}
