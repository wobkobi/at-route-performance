// src/lib/map/stop-map-stops.ts
// The stop map's stop circles and their popups.

import { delayColour } from "@/lib/delay-colour";
import { UNKNOWN_VALUE, formatCount, formatDelay, formatDuration, formatPct } from "@/lib/format";
import type { MapState } from "@/lib/map/stop-map-state";
import { escapeHtml } from "@/lib/map/style";
import type { Mode } from "@/lib/mode";
import { stopHref } from "@/lib/page/hrefs";
import type { MapStop } from "@/lib/route/view";
import type * as Leaflet from "leaflet";

/** Options for the name kept beside the stop a page is about. */
const HOME_STOP_TOOLTIP: Leaflet.TooltipOptions = {
  permanent: true,
  direction: "top",
  offset: [0, -10],
  className: "bus-delay-label",
};

/**
 * Redraw the stop circle markers into `layer`, clearing what was there before.
 * Updates `markerById` in-place so later `panToStop` calls can find markers by id.
 * @param state - Live map state.
 * @param stops - Stops to render.
 * @param mode - Route mode, for the delay colour band.
 * @param stopLinks - Whether stop names link to their pages.
 * @param stopDay - The day those links open on, or undefined for today.
 * @param stopWindow - The week or month window those links open on, or undefined for a day.
 * @param stopPeriod - The period those links open on, or undefined for the rolling default.
 * @param homeStopId - The stop the page is about: named, larger and on top of the other stops
 *   around it.
 */
export function drawStopLayer(
  state: MapState,
  stops: MapStop[],
  mode: Mode,
  stopLinks: boolean,
  stopDay: string | undefined,
  stopWindow?: string,
  stopPeriod?: string,
  homeStopId?: string,
): void {
  const { L, stopLayer, colours, markerById } = state;
  // A page refresh redraws the stops, which would close the popup being read.
  const openId = [...markerById].find(([, m]) => m.isPopupOpen())?.[0];
  stopLayer.clearLayers();
  markerById.clear();
  // A readingless stop recedes on a route map, where it is one of many; on a
  // stop's own page it is the only thing on the map, so it keeps the full ring.
  const lone = stops.length === 1;
  // Later circles paint over earlier ones, so the page's own stop goes last.
  const ordered = homeStopId
    ? [...stops].sort((a, b) => Number(a.stop_id === homeStopId) - Number(b.stop_id === homeStopId))
    : stops;
  for (const s of ordered) {
    const home = s.stop_id === homeStopId;
    const hasData = s.avg_delay_sec != null;
    const marker = L.circleMarker(
      [s.lat, s.lon],
      hasData || lone || home
        ? {
            radius: home ? 9 : 6,
            color: colours.ink,
            fillColor: hasData ? delayColour(s.avg_delay_sec, s.mode ?? mode) : colours.surface,
            fillOpacity: 1,
            weight: home ? 3 : 2,
          }
        : {
            radius: 4,
            color: colours.muted,
            fillColor: colours.surface,
            fillOpacity: 1,
            weight: 1.5,
          },
    );
    // A signed mean, so the window is not applied: it prints its distance rather than "on time",
    // which would contradict the "Avg off by" figure beside it.
    const net =
      s.avg_delay_sec == null ? UNKNOWN_VALUE : formatDelay(s.avg_delay_sec, { thresholdSec: 0 });
    const name =
      stopLinks && !home
        ? `<a href="${escapeHtml(stopHref(s.stop_id, { day: stopDay, window: stopWindow, period: stopPeriod }))}"><strong>${escapeHtml(s.name)}</strong></a>`
        : `<strong>${escapeHtml(s.name)}</strong>`;
    const lines = [name];
    if (s.routes?.length) {
      lines.push(
        `${s.routes.length === 1 ? "Route" : "Routes"} ${escapeHtml(s.routes.join(", "))}`,
      );
    }
    if (homeStopId && !hasData) {
      lines.push("No arrivals recorded");
    } else {
      if (homeStopId && s.events) lines.push(`Arrivals: ${formatCount(s.events)}`);
      lines.push(`Early or late: ${net}`);
      if (s.avg_abs_delay_sec != null) {
        lines.push(`Avg off by: ${formatDuration(s.avg_abs_delay_sec)}`);
      }
      if (homeStopId) lines.push(`On time: ${formatPct(s.on_time_pct)}`);
    }
    marker.bindPopup(lines.join("<br>"));
    if (home) marker.bindTooltip(escapeHtml(s.name), HOME_STOP_TOOLTIP);
    marker.addTo(stopLayer);
    markerById.set(s.stop_id, marker);
  }
  const reopened = openId === undefined ? undefined : markerById.get(openId);
  const popup = reopened?.getPopup();
  if (!reopened || !popup) return;
  // Without the pan to fit, which would move the map while it is being read.
  popup.options.autoPan = false;
  reopened.openPopup();
  popup.options.autoPan = true;
}
