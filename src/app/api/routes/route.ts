// src/app/api/routes/route.ts
// Read-only route directory. Routes are written by the GTFS ingest routes only.
import { readFailed } from "@/lib/api-error";
import { getDirectoryRoutes } from "@/lib/data";
import { NextResponse } from "next/server";

/**
 * List the routes AT's most recent GTFS sync published, ordered by short name.
 *
 * Retired routes are excluded: their rows persist for history and redirects, so
 * listing every row would advertise lines that no longer run - four train lines
 * retire at once at the CRL cutover.
 * @returns JSON array of current routes; 503/500 when the read fails.
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await getDirectoryRoutes(), {
      // The rows and the lineage trim change only on the daily GTFS sync. A
      // short shared cache keeps a sync (the CRL cutover above all) in front of
      // readers within ten minutes, rather than a retired line lingering beside
      // the one replacing it.
      headers: { "Cache-Control": "public, max-age=0, s-maxage=600" },
    });
  } catch (err) {
    return readFailed("api-routes", err);
  }
}
