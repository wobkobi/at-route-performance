// src/app/api/live/route.ts
// GET handler returning every vehicle on a run now, trimmed for the network map.

import { readFailed } from "@/lib/api-error";
import {
  archiveIsEmpty,
  getDirectoryRoutes,
  getOperatorDirectory,
  getRouteModeMap,
  getUnrecordedLiveTrips,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import { mapVehicles, onARun } from "@/lib/live-routes";
import { routeSlug } from "@/lib/route/slug";
import { isSchoolBus } from "@/lib/school-bus";
import { NextResponse } from "next/server";

/**
 * Every vehicle on a run now, with its route slug, mode, operator and delay. Public read;
 * the live page's map polls this every two minutes. Backed by the same 120s
 * feed cache as the route maps, so viewers share one upstream call.
 * @returns JSON `{ vehicles, operators }` (`operators` the stored entries for the
 *   codes the vehicles carry, which name them); on failure an empty list with
 *   503 for the database, else 502 for AT's feed.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const live = getLiveVehicles();
    const [all, modes, [operators, directory], unrecorded, routes] = await Promise.all([
      live,
      getRouteModeMap(),
      // The popup's operator line is a nicety; the dots draw without it.
      getOperatorDirectory(),
      // So is the recorded-trip flag, checked on this read's own trips: without
      // it every trip counts as recorded and none is hidden. With nothing
      // collected at all every trip would be hidden, so skip the check then.
      archiveIsEmpty()
        .then(async (empty) =>
          empty
            ? new Set<string>()
            : getUnrecordedLiveTrips(onARun(await live).map((v) => v.tripId as string)),
        )
        .catch(readFallback("api-live-unrecorded-trips", new Set<string>())),
      // And the school glyph: without the names a school bus draws as any other bus.
      getDirectoryRoutes().catch(readFallback("api-live-school-routes", [])),
    ]);
    const school = new Set(
      routes.filter((r) => isSchoolBus(r.shortName, r.longName)).map((r) => routeSlug(r.routeId)),
    );
    const vehicles = mapVehicles(all, modes, { operators, unrecorded, school });
    const codes = new Set(vehicles.map((v) => v.operatorCode));
    return NextResponse.json(
      { vehicles, operators: directory.filter((o) => codes.has(o.code)) },
      // Shorter than the feed's own 120s hold, so the CDN never stretches it.
      { headers: { "Cache-Control": "public, max-age=0, s-maxage=60" } },
    );
  } catch (err) {
    return readFailed("api-live", err, { extra: { vehicles: [] }, upstream: true });
  }
}
