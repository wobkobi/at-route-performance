// src/app/api/ingest/gtfs/shapes/route.ts
// Cron-only POST that syncs GTFS shape geometry (road paths), trip metadata
// and each route's stopping patterns, then builds the live map's route lines from them. The first two
// each read AT's full GTFS zip, which is large to download and parse; trip metadata then tops up the
// school routes the zip leaves out from AT's API, one call per route. Hence the infrequent, static
// schedule rather than the regular ingest cadence. Responds 202 before the sync runs, so the scheduler's
// request returns at once however long the download takes; the outcome is
// recorded in IngestRun and the server log.

import { requireCronAuth } from "@/lib/cron/auth";
import { getNetworkLinesJson, storeNetworkLines } from "@/lib/data";
import { syncShapes, syncTripMeta } from "@/lib/feed/ingest";
import { recordIngestRun } from "@/lib/feed/ingest-run";
import { after, NextResponse } from "next/server";

/**
 * Run the shapes + trip-meta sync and record the outcome. Invoked via `after`
 * so the 202 response is sent first.
 * @param startTime - Epoch ms when the request arrived.
 * @returns Whether everything was stored.
 */
async function runShapesSync(startTime: number): Promise<boolean> {
  try {
    console.log("[SHAPES] Starting GTFS shapes + trip meta sync", {
      timestamp: new Date().toISOString(),
    });
    // One after the other: each unzips the feed in memory, and both at once passed the
    // collector's limit.
    // A shapes failure waits until the trip metadata is stored: that half does not need it, and
    // without fresh patterns the route pages spend an AT call each.
    const [shapesRun] = await Promise.allSettled([syncShapes()]);
    const tripMeta = await syncTripMeta();
    if (shapesRun.status === "rejected") throw shapesRun.reason;
    const shapes = shapesRun.value;
    console.log("[SHAPES] Complete", {
      shapes: shapes.upserted,
      tripMeta: tripMeta.upserted,
      tripMetaFromApi: tripMeta.fromApi,
      tripMetaFailedRoutes: tripMeta.failedRoutes,
      routePatterns: tripMeta.patterns,
      duration_ms: Date.now() - startTime,
    });
    await recordIngestRun({
      endpoint: "gtfs/shapes",
      startedAt: new Date(startTime),
      success: true,
      count: shapes.upserted + tripMeta.upserted,
    });
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    console.error("[SHAPES] Failed", { error: msg, duration_ms: Date.now() - startTime });
    await recordIngestRun({
      endpoint: "gtfs/shapes",
      startedAt: new Date(startTime),
      success: false,
      error: msg,
    });
    return false;
  }
}

/**
 * Build the live map's route lines from what the sync just stored, and record the outcome under
 * its own name. After a failed sync, lines already stored are left alone: trips still on last
 * night's route ids match few of today's routes, so a build could drop most of the network. With
 * none stored, some lines beat an empty map.
 * @param synced - Whether the sync stored everything.
 */
async function runNetworkLines(synced: boolean): Promise<void> {
  const startedAt = new Date();
  try {
    if (!synced && (await getNetworkLinesJson()) !== null) {
      console.warn("[LINES] Kept the stored lines, as the sync failed");
      return;
    }
    const count = await storeNetworkLines();
    console.log("[LINES] Complete", {
      routes: count,
      duration_ms: Date.now() - startedAt.getTime(),
    });
    await recordIngestRun({ endpoint: "gtfs/lines", startedAt, success: true, count });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    console.error("[LINES] Failed", { error: msg });
    await recordIngestRun({ endpoint: "gtfs/lines", startedAt, success: false, error: msg });
  }
}

/**
 * Sync GTFS shape geometry (road paths) into the Shape collection. Scheduled
 * (less often than the other ingests; the schedule is static) by the external
 * scheduler - see docs/cron-setup.md. Acknowledges, then syncs after the response.
 * @param request - Incoming request; requires the CRON_SECRET bearer token.
 * @returns 202 JSON `{ started }`; 401/500 on auth/config failure.
 */
export function POST(request: Request): NextResponse {
  const startTime = Date.now();

  const denied = requireCronAuth(request);
  if (denied) return denied;

  after(async () => {
    await runNetworkLines(await runShapesSync(startTime));
  });

  return NextResponse.json({ started: true }, { status: 202 });
}
