// src/components/route/RouteDiagramSection.tsx
// The route page's line diagram, streamed in once the day's stop figures and alerts are read.

import { RouteStrip } from "@/components/route/RouteStrip";
import { getRouteClosures, getRouteStopSplit, getRouteTripsDue } from "@/lib/data";
import { alertsForRoute, type ServiceAlert } from "@/lib/feed/at-alerts";
import type { RouteView } from "@/lib/route/view";
import { dropSharedFacility } from "@/lib/stop/station-siblings";
import { stripMarks } from "@/lib/strip/marks";
import { buildStrip } from "@/lib/strip/route-strip";
import { runningDirections } from "@/lib/strip/running";
import { splitStopFigures } from "@/lib/strip/stop-split";
import type { StripSide } from "@/lib/strip/types";
import type { DateRange } from "@/lib/time/service-day";
import type { JSX } from "react";

/**
 * Streamed line diagram: lays the route out as one strip, and awaits the day's
 * figures per stop, its closures and detours, and the shared alerts feed off
 * the critical path, so none of them holds up the shell. The strip always carries both directions; the page's
 * direction chip dims the other one rather than dropping it, so no stop moves.
 * @param root0 - Props.
 * @param root0.alertsPromise - The in-flight network-wide service-alerts fetch.
 * @param root0.slug - This route's slug, to filter the alerts and read its figures.
 * @param root0.view - The route's directions, stop names and positions.
 * @param root0.range - The day to read figures, closures and detours per stop for, or null for the
 *   week, which has none.
 * @param root0.mode - The route's mode.
 * @param root0.activeDir - The direction the page's chip picked, or null for both.
 * @param root0.live - Whether the page is showing the current day or window.
 * @param root0.stopDay - The day each stop's link opens on.
 * @param root0.stopWindow - The week or month window each stop's link opens on.
 * @param root0.stopPeriod - The period each stop's link opens on.
 * @param root0.narrow - Drawn in a half-width column, so one column of stops at every width.
 * @returns The route line diagram.
 */
export async function RouteDiagramSection({
  alertsPromise,
  slug,
  view,
  range,
  mode,
  activeDir,
  live,
  stopDay,
  stopWindow,
  stopPeriod,
  narrow = false,
}: {
  alertsPromise: Promise<ServiceAlert[]>;
  slug: string;
  view: RouteView;
  range: DateRange | null;
  mode: string;
  activeDir: number | null;
  live: boolean;
  stopDay?: string;
  stopWindow?: string;
  stopPeriod?: string;
  narrow?: boolean;
}): Promise<JSX.Element> {
  const layout = {
    directions: view.directions,
    names: dropSharedFacility(view.nameByStop),
    coords: new Map(view.stops.map((s) => [s.stop_id, [s.lat, s.lon] as const])),
  };
  const starts = new Set(
    Object.values(view.directions).flatMap((d) => d.variants.map((v) => v.stopIds[0])),
  );
  const startStops = [...new Set([...view.rawToCanon].flat())].filter((id) =>
    starts.has(view.rawToCanon.get(id) ?? id),
  );
  // The alerts feed is a snapshot of right now, with no history, so its stop
  // rings describe today whatever day the page is showing. The banner can say
  // so in words; a ring on a stop cannot, so on an archived day the diagram
  // simply goes unmarked. The closures recorded as they happened carry their
  // own alerts, so those mark any day.
  const [routeAlerts, splitRows, closures, due] = await Promise.all([
    live ? alertsPromise.then((a) => alertsForRoute(a, [slug])) : Promise.resolve([]),
    range ? getRouteStopSplit(slug, range, mode, view.rawToCanon) : Promise.resolve(null),
    range ? getRouteClosures(slug, range) : Promise.resolve(null),
    range ? getRouteTripsDue(slug, range, startStops, view.rawToCanon) : Promise.resolve(null),
  ]);
  const whole = buildStrip(layout);
  const directions = splitRows
    ? runningDirections({
        directions: view.directions,
        strip: whole,
        rows: splitRows,
        directionIdAliases: view.directionIdAliases,
        rawToCanon: view.rawToCanon,
        due,
      })
    : view.directions;
  const strip = directions === view.directions ? whole : buildStrip({ ...layout, directions });
  const marks =
    range && closures && closures.length > 0
      ? stripMarks({
          strip,
          directions,
          closures,
          rawToCanon: view.rawToCanon,
          directionIdAliases: view.directionIdAliases,
          day: { start: range.start.getTime(), end: range.end.getTime() },
        })
      : null;
  const split = splitRows
    ? splitStopFigures(splitRows, {
        versions: strip.versions,
        directionIdAliases: view.directionIdAliases,
        rawToCanon: view.rawToCanon,
      })
    : null;
  const alertStops = new Set(
    routeAlerts.flatMap((a) =>
      a.informed_entity.flatMap((e) =>
        e.stop_id ? [view.rawToCanon.get(e.stop_id) ?? e.stop_id] : [],
      ),
    ),
  );
  const alertRows = strip.rows
    .filter((r) => r.stopIds.some((id) => alertStops.has(id)))
    .map((r) => r.key);
  const side: StripSide | null =
    activeDir == null
      ? null
      : strip.down.includes(activeDir)
        ? "down"
        : strip.up.includes(activeDir)
          ? "up"
          : null;
  return (
    <RouteStrip
      strip={strip}
      split={split}
      mode={mode}
      side={side}
      alertRows={alertRows}
      marks={marks}
      stopDay={stopDay}
      stopWindow={stopWindow}
      stopPeriod={stopPeriod}
      narrow={narrow}
    />
  );
}
