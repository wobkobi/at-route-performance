// src/app/api/health/route.ts
// Public health probe, for the post-deploy check and for an external uptime
// monitor. Answers with the deployed package version so a deploy can be
// confirmed to be the commit it claims, the retention window the last cleanup
// run actually used, and whether the realtime ingest is still landing.
//
// `ok` is true only when the database answers AND the newest successful
// realtime poll is recent (see projectIngestHealth). Anything else answers 503,
// because the outage this exists to catch looked healthy from outside: the
// pages kept serving from cache while every poll spooled and nothing was
// archived. The container healthcheck deliberately does not use this endpoint
// (docker/compose.yaml probes /robots.txt), so a database blip raises an alert
// rather than restarting the site.

import { recentCleanupRuns } from "@/lib/cron/cleanup";
import { projectCleanupHealth, projectIngestHealth } from "@/lib/cron/health";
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
}

/**
 * Whether the database answers a real collection read inside
 * {@link DB_PROBE_TIMEOUT_MS}, how long that read took, and what it returned.
 *
 * The read is the newest successful `at` IngestRun, which rides the
 * `[endpoint, completedAt]` index, so one read answers both questions the probe
 * asks: is the database reachable, and is the ingest still landing. It is a
 * collection read rather than a `ping` because the two fail differently: a ping
 * is an admin command the server answers promptly while the query path behind
 * it is degraded, so a read path that was queueing or scanning still probed
 * "up".
 *
 * The duration is worth watching too. Saturation showed up as latency long
 * before it showed up as failure - p50 went from 11ms at one concurrent request
 * to 2,167ms at four, while every response stayed a 200 - so a monitor watching
 * only up/down cannot see the knee, and a threshold on `ms` can.
 *
 * The bound matters: an unreachable server otherwise holds the request open for
 * the driver's own server-selection timeout, about thirty seconds, so a monitor
 * would record the probe as hung rather than the database as down.
 * @returns "up" with the newest poll's finish time when the read answers in
 *   time (null when no poll is on record - the read still answered), and "down"
 *   when it errors or does not, with the elapsed milliseconds either way.
 */
async function probeDatabase(): Promise<DatabaseProbe> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("database probe timed out")), DB_PROBE_TIMEOUT_MS);
    });
    const run = await Promise.race([
      prisma.ingestRun.findFirst({
        where: { endpoint: "at", success: true },
        orderBy: { completedAt: "desc" },
        select: { completedAt: true },
      }),
      timeout,
    ]);
    return {
      status: "up",
      ms: Math.round(performance.now() - started),
      lastIngestAt: run?.completedAt ?? null,
    };
  } catch {
    return { status: "down", ms: Math.round(performance.now() - started), lastIngestAt: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The deployed build's version, the server's clock, whether the database is
 * reachable and how long it took to say so, how old the newest successful
 * realtime poll is, and the last cleanup run's retention window.
 * @returns JSON `{ ok, version, time, database, databaseMs, lastIngestAgeSec,
 *   ingest, cleanup }`, 200 when `ok` and 503 otherwise.
 */
export async function GET(): Promise<NextResponse> {
  const { status: database, ms: databaseMs, lastIngestAt } = await probeDatabase();
  const now = new Date();
  const { ok, lastIngestAgeSec, ingest } = projectIngestHealth(database, lastIngestAt, now);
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
      cleanup,
    },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
