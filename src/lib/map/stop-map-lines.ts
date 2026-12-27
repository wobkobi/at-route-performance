// src/lib/map/stop-map-lines.ts
// The stop map's lines: a route's path, a stop page's roads, their direction arrows and the
// off-route readings.

import {
  arrowPlacements,
  dropRepeatArrows,
  markTwoWay,
  type ArrowPlacement,
} from "@/lib/map/line-arrows";
import { drawRoads, pathPoints } from "@/lib/map/road-layer";
import { laneRuns } from "@/lib/map/shared-roads";
import type { MapState, OffRoutePoint, RouteLine } from "@/lib/map/stop-map-state";
import { escapeHtml } from "@/lib/map/style";
import { ROUTE_LINE_HEX } from "@/lib/route/colour";
import type { MapStop } from "@/lib/route/view";
import type { NetworkLine } from "@/types/api";
import type * as Leaflet from "leaflet";

/** The one-way arrowhead in a 24x24 box, pointing up: the vehicle pointer's notched shape. */
const ONE_WAY_ARROW = "M12 5.5 L18.5 18.5 L12 15.5 L5.5 18.5 Z";

/**
 * Two arrowheads back to back in the same box, for a road the route runs both ways:
 * each as wide as {@link ONE_WAY_ARROW}, so neither marker looks the more important.
 */
const TWO_WAY_ARROW = "M12 2 L18.5 11 L5.5 11 Z M12 22 L18.5 13 L5.5 13 Z";

/**
 * A direction marker sitting on a route line: a solid arrowhead in the line's
 * colour, pointing the way of travel, or a pair where the road is run both ways.
 * The white edge sets it off the line, which it would otherwise sink into, and
 * having no disc keeps it from passing for a stop.
 * @param L - The Leaflet module.
 * @param arrow - The arrow's heading and whether it points both ways.
 * @param colour - The fill colour.
 * @returns A Leaflet divIcon.
 */
function arrowIcon(
  L: typeof import("leaflet"),
  arrow: ArrowPlacement,
  colour: string,
): Leaflet.DivIcon {
  const html =
    `<svg viewBox="0 0 24 24" width="24" height="24" overflow="visible" aria-hidden="true">` +
    `<path d="${arrow.twoWay ? TWO_WAY_ARROW : ONE_WAY_ARROW}" ` +
    `transform="rotate(${Math.round(arrow.angle)} 12 12)" fill="${colour}" ` +
    `stroke="#fff" stroke-width="3" stroke-linejoin="round" paint-order="stroke"/></svg>`;
  return L.divIcon({ className: "route-arrow", html, iconSize: [24, 24], iconAnchor: [12, 12] });
}

/** Screen pixels between direction arrows on a route line, up to {@link ARROW_SPREAD_ZOOM}. */
const ARROW_SPACING_PX = 140;

/** The zoom past which the arrows spread out: closer in, a screen holds only a few streets. */
const ARROW_SPREAD_ZOOM = 13;

/**
 * Screen pixels between direction arrows at a zoom. Each level past
 * {@link ARROW_SPREAD_ZOOM} adds half the base again, up to two and a half
 * times it at street level, so a street carries an arrow or two, not a row.
 * @param zoom - The map's zoom.
 * @returns The spacing in pixels.
 */
function arrowSpacing(zoom: number): number {
  const levels = Math.min(Math.max(zoom - ARROW_SPREAD_ZOOM, 0), 3);
  return ARROW_SPACING_PX * (1 + levels / 2);
}

/**
 * Screen pixels an arrow keeps from the centre of a stop circle: the circle's
 * 7px (radius and half its ring) plus half an arrow's 18px length, so the two
 * never overlap.
 */
const ARROW_STOP_CLEARANCE_PX = 16;

/**
 * Screen pixels an opposed line may sit from an arrow and still be the same
 * road: about the drawn line's own width.
 */
const TWO_WAY_TOLERANCE_PX = 6;

/** The pane a stop page's routes are drawn in. */
export const ROAD_PANE = "roads";

/** How far a merged route line may stray from its path when thinned, in metres. */
const LINE_TOLERANCE_M = 2;

/**
 * Pull the variants of one road onto a single path, so the route draws at one
 * width however far apart AT's shapes trace it. All lines share one colour, so
 * {@link laneRuns} gives them all the centre lane.
 * @param lines - Per-variant coordinate sequences.
 * @returns The lines to draw; a lone line comes back as it is.
 */
function mergeRoads(lines: RouteLine[]): RouteLine[] {
  if (lines.length < 2) return lines;
  const inputs = lines.map((points) => ({ colour: ROUTE_LINE_HEX, points }));
  return laneRuns(inputs, LINE_TOLERANCE_M).flatMap((runs) => runs.map((r) => r.points));
}

/**
 * Redraw the route polylines (in {@link ROUTE_LINE_HEX}) and their direction
 * arrows, clearing what was there before. Separated from the stop layer so direction-filter changes can
 * update one without touching the other.
 * @param state - Live map state (L, layer, colours).
 * @param routeLines - Per-variant coordinate sequences.
 * @param stops - Stops to keep arrows clear of.
 */
export function drawRouteLayer(state: MapState, routeLines: RouteLine[], stops: MapStop[]): void {
  const { L, routeLayer } = state;
  routeLayer.clearLayers();
  const lines = mergeRoads(routeLines);
  for (const line of lines) {
    if (line.length < 2) continue;
    // Opaque, so overlapping variants do not darken the line, and barely
    // smoothed, so Leaflet does not thin two of them into different paths.
    L.polyline(line, {
      color: ROUTE_LINE_HEX,
      weight: 5,
      opacity: 1,
      smoothFactor: 0.5,
    }).addTo(routeLayer);
  }
  state.arrowSource = { lines, stops, colour: ROUTE_LINE_HEX };
  drawArrowLayer(state);
}

/**
 * Redraw a stop page's routes as the live map draws them: each in its own colour
 * and lane, lit under the pointer, and all listed when their road is tapped. The
 * arrows are in grey, since one stands for every route on its road.
 * @param state - Live map state.
 * @param roads - The routes calling at the stop.
 * @param stops - Stops to keep arrows clear of.
 */
export function drawRoadLayer(state: MapState, roads: NetworkLine[], stops: MapStop[]): void {
  state.stopRoads?.();
  state.stopRoads = drawRoads({
    L: state.L,
    map: state.map,
    layer: state.routeLayer,
    renderer: state.roadCanvas,
    Lane: state.Lane,
    lines: roads,
    opaque: true,
    /**
     * The last poll's vehicles on these routes.
     * @returns The vehicles, or null while none are shown.
     */
    vehicles: () => state.roadVehicles,
  });
  const lines = roads.flatMap((r) => r.runs.map((run) => pathPoints(run.path)));
  const [first, ...rest] = new Set(roads.map((r) => r.colour));
  const colour = first !== undefined && rest.length === 0 ? first : state.colours.muted;
  state.arrowSource = { lines, stops, colour };
  drawArrowLayer(state);
}

/**
 * Place the direction arrows for the current zoom: one every
 * {@link arrowSpacing} along each line, kept off the stop circles. Placed
 * in projected pixels at the map's zoom, which do not move on a pan, so only a
 * zoom needs a redraw, unless arrows are kept to the view. Each line
 * starts its arrows a different distance in, so two that cross or run close do
 * not stack theirs.
 * @param state - Live map state.
 */
export function drawArrowLayer(state: MapState): void {
  const { L, map, arrowLayer } = state;
  const { lines, stops, colour } = state.arrowSource;
  arrowLayer.clearLayers();
  const zoom = map.getZoom();
  const spacing = arrowSpacing(zoom);
  const avoid = stops.map((s) => map.project([s.lat, s.lon], zoom));
  const placed: ArrowPlacement[] = [];
  const drawn: Leaflet.Point[][] = [];
  // Half a view spare on every side, so a short drag does not reveal bare lines.
  const view = state.arrowsInView ? map.getBounds().pad(0.5) : null;
  for (const [lineIdx, line] of lines.entries()) {
    const pixels = line.map((pt) => map.project(pt, zoom));
    drawn.push(pixels);
    const offset = spacing * (0.5 + ((lineIdx * 0.37) % 0.5));
    const along = arrowPlacements(pixels, spacing, offset, avoid, ARROW_STOP_CLEARANCE_PX);
    for (const a of along) {
      if (view === null || view.contains(map.unproject([a.x, a.y], zoom))) placed.push(a);
    }
  }
  // A repeat is anything closer than 60% of the spacing, so two variants down
  // one road leave one arrow per spacing rather than one each. Dropped once
  // before the two-way test, which walks every line per arrow, and again after,
  // when a road's two directions have become repeats of each other.
  const radius = spacing * 0.6;
  const marked = markTwoWay(dropRepeatArrows(placed, radius), drawn, TWO_WAY_TOLERANCE_PX);
  for (const a of dropRepeatArrows(marked, radius)) {
    L.marker(map.unproject([a.x, a.y], zoom), {
      icon: arrowIcon(L, a, colour),
      interactive: false,
      keyboard: false,
    }).addTo(arrowLayer);
  }
}

/**
 * Redraw the off-route readings: a dashed orange line through them in time
 * order, and a dot with its time and distance at each.
 * @param state - Live map state.
 * @param points - The readings, in time order.
 */
export function drawOffRouteLayer(state: MapState, points: OffRoutePoint[]): void {
  const { L, offRouteLayer, colours } = state;
  offRouteLayer.clearLayers();
  if (points.length > 1) {
    L.polyline(
      points.map((p) => [p.lat, p.lon] as [number, number]),
      { color: colours.offRoute, weight: 3, dashArray: "6 6", opacity: 0.9 },
    ).addTo(offRouteLayer);
  }
  for (const p of points) {
    L.circleMarker([p.lat, p.lon], {
      radius: 6,
      color: colours.ink,
      fillColor: colours.offRoute,
      fillOpacity: 1,
      weight: 1.5,
    })
      .bindTooltip(escapeHtml(p.label))
      .addTo(offRouteLayer);
  }
}
