// src/app/api/warm/route.ts
// Cron-only POST that pre-computes completed days into the Data Cache so the
// first reader to step onto one never pays for a cold day. Two parts: yesterday's
// three per-day board aggregations on the default filter variant (the keys the
// week and month views compose), answered in the response; then the home page's
// week and month views and every day page at each of the last seven completed
// days, rendered after the 202 so each page fills exactly the keys it reads.
// Scheduled just after the 4am service-day change, when yesterday has only just
// ended and the week and month have moved on. Entries land in the Data Cache
// of the server that answers, which for the scheduler's request is the site
// itself. Not an ingest: it writes no data and records no IngestRun.

import { readFailed } from "@/lib/api-error";
import { requireCronAuth } from "@/lib/cron/auth";
import { forEachLimited, pageWarmPaths } from "@/lib/cron/warm";
import {
  cachedRouteBoardOfDay,
  cachedStopBoardOfDay,
  cachedTripBoardOfDay,
  PERIOD_REVALIDATE,
} from "@/lib/data";
import { isBeforeDataStart } from "@/lib/time/data-start";
import { nzServiceDayString, shiftDays } from "@/lib/time/service-day";
import { after, NextResponse } from "next/server";

/**
 * Page renders in flight at once. Each cold render runs several day-sized
 * aggregations, so this is kept low enough that the warm never stacks them up
 * on the database.
 */
const PAGE_CONCURRENCY = 3;

/**
 * Where this server reaches itself. The scheduler runs in another TrueNAS app
 * and calls through the NAS's published port, so the request's own origin
 * would send every page render out through the host and back; the container's
 * loopback on `PORT` (set in the image) stays inside it. Without `PORT`, as
 * under `next dev`, the request's origin is used.
 * @param request - The cron request.
 * @returns The origin to fetch warmed pages from.
 */
function selfOrigin(request: Request): string {
  const port = process.env.PORT;
  return port ? `http://127.0.0.1:${port}` : new URL(request.url).origin;
}

/**
 * Render each warmed page once, so its data reads land in the Data Cache under
 * the keys a reader's request will look up. Invoked via `after` so the 202 is
 * sent first: the scheduler stops waiting at 150s, and a cold run of every
 * page can take longer. A failed page is logged and skipped, never retried,
 * since the next reader fills it anyway.
 * @param origin - This server's own origin, from {@link selfOrigin}.
 * @param yesterday - The most recently completed service date (`YYYY-MM-DD`).
 */
async function warmPages(origin: string, yesterday: string): Promise<void> {
  const startTime = Date.now();
  const paths = pageWarmPaths(yesterday);
  const failed: string[] = [];
  let slowest = { path: "", ms: 0 };
  await forEachLimited(paths, PAGE_CONCURRENCY, async (path) => {
    const pageStart = Date.now();
    try {
      // A redirect means the day moved out from under the list, so count it
      // rather than follow it into a page that is not the one asked for.
      const res = await fetch(new URL(path, origin), { redirect: "manual", cache: "no-store" });
      // Drain the body: the page streams, and a Suspense boundary's data read
      // finishes only when its part of the stream does.
      await res.arrayBuffer();
      if (!res.ok) failed.push(`${path} ${res.status}`);
    } catch (err) {
      failed.push(`${path} ${err instanceof Error ? err.message : String(err)}`);
    }
    const ms = Date.now() - pageStart;
    if (ms > slowest.ms) slowest = { path, ms };
  });
  const summary = { pages: paths.length, failed, slowest, duration_ms: Date.now() - startTime };
  if (failed.length > 0) console.error("[WARM] Pages failed", summary);
  else console.log("[WARM] Pages warmed", summary);
}

/**
 * Warm yesterday's per-day shame-board cache entries, then the week and month
 * views and the last week of day pages in the background. Schedule after the
 * 4am service-day change: before it, "yesterday" is the day before the one
 * still running, and the week and month have not yet moved to their new range.
 * @param request - Request carrying the cron bearer token.
 * @returns 202 JSON `{ date, trips, routes, stops, pages, duration_ms }`; 401 or
 *   500 on a bad token or secret, 503/500 when the board reads fail.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const denied = requireCronAuth(request);
  if (denied) return denied;
  const startTime = Date.now();

  try {
    const yesterday = shiftDays(nzServiceDayString(), -1);
    // On the archive's first day there is no completed day to warm: reading the
    // day before would scan for rows that cannot exist and cache empty boards.
    // The period views still render, and pageWarmPaths drops the day pages.
    const [trips, routes, stops] = isBeforeDataStart(yesterday)
      ? [[], [], []]
      : await Promise.all([
          cachedTripBoardOfDay(yesterday, null, "exclude", PERIOD_REVALIDATE),
          cachedRouteBoardOfDay(yesterday, null, "exclude", PERIOD_REVALIDATE),
          // Both directions: that is what every card and the board's own default read.
          cachedStopBoardOfDay(yesterday, null, "exclude", null, PERIOD_REVALIDATE),
        ]);
    after(() => warmPages(selfOrigin(request), yesterday));
    return NextResponse.json(
      {
        date: yesterday,
        trips: trips.length,
        routes: routes.length,
        stops: stops.length,
        pages: pageWarmPaths(yesterday).length,
        duration_ms: Date.now() - startTime,
      },
      { status: 202 },
    );
  } catch (err) {
    return readFailed("warm", err);
  }
}
