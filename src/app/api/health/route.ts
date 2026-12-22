// src/app/api/health/route.ts
// Public health probe, for the post-deploy check and for an external uptime
// monitor. Answers with the deployed package version so a deploy can be
// confirmed to be the commit it claims, the retention window the last cleanup
// run actually used, and whether the realtime ingest is still landing.
//
// `ok` is true only when the database answers, the newest successful realtime
// poll is recent (see projectIngestHealth), AND during Auckland service hours
// the newest arrival due by now is recent too (see projectArrivalHealth).
// Anything else answers 503, because the outage this exists to catch looked
// healthy from outside: the pages kept serving from cache while every poll
// spooled and nothing was archived. The arrival check covers the quieter
// failure, where polls keep succeeding and recording runs while no arrivals
// land, which the ingest check alone reads as healthy. The container healthcheck deliberately does not use this endpoint
// (docker/compose.yaml probes /robots.txt), so a database blip raises an alert
// rather than restarting the site.

import { recentCleanupRuns } from "@/lib/cron/cleanup";
import { projectArrivalHealth, projectCleanupHealth, projectIngestHealth } from "@/lib/cron/health";
import { prisma, readFallback } from "@/lib/db";
import { atCallsToday } from "@/lib/feed/at-calls";
import { NextResponse } from "next/server";
import pkg from "../../../../package.json";

/** How long the database gets to answer before the probe calls it down. */
const DB_PROBE_TIMEOUT_MS = 5_000;

/** What the probe read found. */
interface DatabaseProbe {
  status: "up" | "down";
  ms: number;
  /** When the newest successful realtime poll finished, or null when none is on record. */
  lastIngestAt: Date | null;
  /** When the newest arrival due by now was scheduled, or null when none is on record. */
  lastArrivalAt: Date | null;
}

/**
 * Whether the database answers real collection reads inside {@link DB_PROBE_TIMEOUT_MS}, how long
 * they took, and what they returned.
 *
 * Reads the newest successful `at` IngestRun, then the newest ArrivalEvent scheduled at or before
 * now. These are collection reads rather than a `ping`, which is answered promptly while the query
 * path behind it is degraded. The bound also stops an unreachable server holding the request open
 * for the driver's server-selection timeout; `ms` shows saturation long before failure.
 * @param now - The instant arrivals are judged against.
 * @returns "up" with the newest poll's finish time and newest arrival's scheduled time (null when
 *   none is on record) when both reads answer in time, "down" otherwise, with elapsed milliseconds.
 */
async function probeDatabase(now: Date): Promise<DatabaseProbe> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("database probe timed out")), DB_PROBE_TIMEOUT_MS);
    });
    const [run, arrival] = await Promise.race([
      Promise.all([
        prisma.ingestRun.findFirst({
          where: { endpoint: "at", success: true },
          orderBy: { completedAt: "desc" },
          select: { completedAt: true },
        }),
        // The ingest also stores predictions for stops still ahead, so the newest
        // row by scheduledAt is usually in the future; capping at now finds the
        // newest one actually due.
        prisma.arrivalEvent.findFirst({
          where: { scheduledAt: { lte: now } },
          orderBy: { scheduledAt: "desc" },
          select: { scheduledAt: true },
        }),
      ]),
      timeout,
    ]);
    return {
      status: "up",
      ms: Math.round(performance.now() - started),
      lastIngestAt: run?.completedAt ?? null,
      lastArrivalAt: arrival?.scheduledAt ?? null,
    };
  } catch {
    return {
      status: "down",
      ms: Math.round(performance.now() - started),
      lastIngestAt: null,
      lastArrivalAt: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The deployed build's version, the server's clock, whether the database is
 * reachable and how long it took to say so, how old the newest successful
 * realtime poll and the newest arrival due are, the last cleanup run's
 * retention window, and today's AT calls by what asked for them.
 * @returns JSON `{ ok, version, time, database, databaseMs, lastIngestAgeSec,
 *   ingest, lastArrivalAgeSec, arrivals, cleanup, atCalls }`, 200 when `ok` and 503
 *   otherwise.
 */
export async function GET(): Promise<NextResponse> {
  const now = new Date();
  const {
    status: database,
    ms: databaseMs,
    lastIngestAt,
    lastArrivalAt,
  } = await probeDatabase(now);
  const ingestHealth = projectIngestHealth(database, lastIngestAt, now);
  const { lastIngestAgeSec, ingest } = ingestHealth;
  const arrivalHealth = projectArrivalHealth(database, lastArrivalAt, now);
  const { lastArrivalAgeSec, arrivals } = arrivalHealth;
  const ok = ingestHealth.ok && arrivalHealth.ok;
  // Asking for the cleanup runs while the database is down would spend the
  // driver's full server-selection timeout to learn what the probe just said.
  const [cleanup, atCalls] =
    database === "up"
      ? await Promise.all([
          recentCleanupRuns(10)
            .then(projectCleanupHealth)
            .catch(readFallback("api-health-cleanup-runs", null)),
          atCallsToday().catch(readFallback("api-health-at-calls", null)),
        ])
      : [null, null];
  return NextResponse.json(
    {
      ok,
      version: pkg.version,
      time: now.toISOString(),
      database,
      databaseMs,
      lastIngestAgeSec,
      ingest,
      lastArrivalAgeSec,
      arrivals,
      cleanup,
      atCalls,
    },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
