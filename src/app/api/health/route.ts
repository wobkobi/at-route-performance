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
 * Whether the database answers real collection reads inside
 * {@link DB_PROBE_TIMEOUT_MS}, how long they took, and what they returned.
 *
 * The first read is the newest successful `at` IngestRun, which rides the
 * `[endpoint, completedAt]` index and answers two questions: is the database
 * reachable, and is the ingest still landing. The second is the newest
 * ArrivalEvent scheduled at or before now, which walks the
 * `[scheduledAt, routeId]` index from its top end and stops at the first key,
 * so it reads one entry rather than scanning the collection; it answers
 * whether those polls are writing anything. The bound covers both reads
 * together. They are collection reads rather than a `ping` because the two
 * fail differently: a ping is an admin command the server answers promptly
 * while the query path behind it is degraded, so a read path that was queueing
 * or scanning still probed "up".
 *
 * The duration is worth watching too. Saturation showed up as latency long
 * before it showed up as failure - p50 went from 11ms at one concurrent request
 * to 2,167ms at four, while every response stayed a 200 - so a monitor watching
 * only up/down cannot see the knee, and a threshold on `ms` can.
 *
 * The bound matters: an unreachable server otherwise holds the request open for
 * the driver's own server-selection timeout, about thirty seconds, so a monitor
 * would record the probe as hung rather than the database as down.
 * @param now - The instant arrivals are judged against; the arrival read takes
 *   nothing scheduled after it.
 * @returns "up" with the newest poll's finish time and the newest arrival's
 *   scheduled time when both reads answer in time (null for either when none is
 *   on record - the read still answered), and "down" when either errors or does
 *   not, with the elapsed milliseconds either way.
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
 * realtime poll and the newest arrival due are, and the last cleanup run's
 * retention window.
 * @returns JSON `{ ok, version, time, database, databaseMs, lastIngestAgeSec,
 *   ingest, lastArrivalAgeSec, arrivals, cleanup }`, 200 when `ok` and 503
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
  const cleanup =
    database === "up"
      ? await recentCleanupRuns(10)
          .then(projectCleanupHealth)
          .catch(readFallback("api-health-cleanup-runs", null))
      : null;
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
    },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
