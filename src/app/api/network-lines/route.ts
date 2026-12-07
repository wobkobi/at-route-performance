// src/app/api/network-lines/route.ts
// GET handler returning the road path of every route, for the live map's underlay.

import { readFailed } from "@/lib/api-error";
import { getNetworkLines } from "@/lib/data";
import { NextResponse } from "next/server";

/**
 * Every route's road path, thinned for a network overlay. Cached hard in the browser and at the CDN,
 * since the geometry only changes when the GTFS shapes sync runs. Coordinates are already cut to five
 * decimals by {@link getNetworkLines}.
 * @returns JSON `{ lines }`; on failure 503/500 with an empty list, as the lines are only the map's
 *   background.
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(
      { lines: await getNetworkLines() },
      {
        headers: {
          "Cache-Control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
        },
      },
    );
  } catch (err) {
    return readFailed("api-network-lines", err, { extra: { lines: [] } });
  }
}
