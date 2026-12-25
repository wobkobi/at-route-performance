// src/app/api/network-lines/route.ts
// GET handler returning the road path of every route, for the live map's underlay.

import { readFailed } from "@/lib/api-error";
import { getNetworkLinesJson } from "@/lib/data";
import { NextResponse } from "next/server";

/**
 * Every route's road path, thinned for a network overlay. Cached hard in the browser and at the CDN,
 * since the geometry only changes when the GTFS shapes sync runs. The lines are the JSON that sync
 * stored ({@link getNetworkLinesJson}), passed on as it is.
 * @returns JSON `{ lines }`, uncached and empty before the first sync has stored any; on failure
 *   503/500 with an empty list, as the lines are only the map's background.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const lines = await getNetworkLinesJson();
    if (lines === null) {
      return NextResponse.json({ lines: [] }, { headers: { "Cache-Control": "no-store" } });
    }
    return new NextResponse(`{"lines":${lines}}`, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
      },
    });
  } catch (err) {
    return readFailed("api-network-lines", err, { extra: { lines: [] } });
  }
}
