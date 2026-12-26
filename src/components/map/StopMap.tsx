"use client";
// src/components/map/StopMap.tsx
// Render a Leaflet map of stops and live vehicles with delay-coloured markers.

import { MapGlyphs } from "@/components/map/MapGlyphs";
import { glyphFor } from "@/components/ModeIcon";
import { cn } from "@/lib/cn";
import { delayColour } from "@/lib/delay-colour";
import type { LiveVehicle } from "@/lib/feed/vehicles";
import { UNKNOWN_VALUE, formatCount, formatDelay, formatDuration, formatPct } from "@/lib/format";
import type { LiveMapVehicle } from "@/lib/live-routes";
import { tripFrameExtras } from "@/lib/map/frame";
import { lanePolylineClass, type LanePolylineClass } from "@/lib/map/lane-polyline";
import {
  arrowPlacements,
  dropRepeatArrows,
  markTwoWay,
  type ArrowPlacement,
} from "@/lib/map/line-arrows";
import { currentPositions } from "@/lib/map/live-staleness";
import { trackReaderMoves, type ReaderMoves } from "@/lib/map/reader-moved";
import { drawRoads, pathPoints } from "@/lib/map/road-layer";
import { laneRuns } from "@/lib/map/shared-roads";
import { MAP_BUTTON, bandColours, bandTextColours, cssVar, escapeHtml } from "@/lib/map/style";
import { AUCKLAND_CENTRE, MAP_POLL_MS, createBaseMap, reducedMotion } from "@/lib/map/tiles";
import { usePopupLinkRouting, viewOf } from "@/lib/map/use-popup-links";
import {
  DOT_ICON_ZOOM,
  ICON_ZOOM,
  readGlyphs,
  vehicleDotIcon,
  vehicleIcon,
  vehiclePopupHtml,
  type MarkerGlyph,
} from "@/lib/map/vehicle-marker";
import type { Mode } from "@/lib/mode";
import type { ReadingBand } from "@/lib/on-time";
import { operatorOf, type Operator } from "@/lib/operators";
import { stopHref } from "@/lib/page/hrefs";
import { PALETTE } from "@/lib/palette";
import { ROUTE_LINE_HEX } from "@/lib/route/colour";
import { routeSlug } from "@/lib/route/slug";
import type { MapStop } from "@/lib/route/view";
import { vehicleName } from "@/lib/vehicle/detail";
import { vehicleStatus, vehiclesOnMap } from "@/lib/vehicle/status";
import { startVisiblePoll } from "@/lib/visible-poll";
import type { NetworkLine } from "@/types/api";
import type * as Leaflet from "leaflet";
import type { JSX } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** A route variant's path: stop coordinates in schedule order. */
type RouteLine = Array<[number, number]>;

/** A vehicle reading off its trip's road path, drawn on the trip map. */
export interface OffRoutePoint {
  lat: number;
  lon: number;
  /** Tooltip text, e.g. "8:14 am, 420 m off route". */
  label: string;
}

/** Stable empty default for `offRoute`, so the redraw effect does not rerun on every render. */
const NO_OFF_ROUTE: OffRoutePoint[] = [];

/** How long a vehicle takes to glide from its last polled position to its new one. */
const GLIDE_MS = 1000;

/** Options for a vehicle's floating delay label. */
const VEHICLE_TOOLTIP: Leaflet.TooltipOptions = {
  permanent: true,
  direction: "right",
  offset: [4, 0],
  className: "bus-delay-label",
};

/**
 * How a vehicle's delay label shows: pinned beside every marker, or only while
 * the marker is hovered, focused or tapped (Leaflet opens a non-permanent
 * tooltip on all three), for a map busy enough that pinned labels pile up.
 */
export type VehicleLabels = "always" | "hover";

/**
 * The tooltip options for a vehicle label shown the given way.
 * @param labels - Pinned or on demand.
 * @returns The options.
 */
function vehicleTooltip(labels: VehicleLabels): Leaflet.TooltipOptions {
  return labels === "always" ? VEHICLE_TOOLTIP : { ...VEHICLE_TOOLTIP, permanent: false };
}

/**
 * Zoom for focusing a single stop: a neighbourhood view that shows surrounding
 * context rather than street-level zoom.
 */
const STOP_FOCUS_ZOOM = 14;

/** Zoom for a stop's own page: close enough to read street names and the side of the road. */
const HOME_STOP_ZOOM = 16;

/** Options for the name kept beside the stop a page is about. */
const HOME_STOP_TOOLTIP: Leaflet.TooltipOptions = {
  permanent: true,
  direction: "top",
  offset: [0, -10],
  className: "bus-delay-label",
};

/** Zoom for a map with nothing to frame: the city around its centre. */
const OVERVIEW_ZOOM = 12;

/** The vehicle a map is about, where the page saw it at render. */
export interface FocusVehicle {
  vehicleId: string;
  lat: number;
  lon: number;
}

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
const ROAD_PANE = "roads";

/** How far a merged route line may stray from its path when thinned, in metres. */
const LINE_TOLERANCE_M = 2;

/** AT palette colours resolved once from CSS custom properties: each reading band's, then the rest. */
interface MapColours extends Record<ReadingBand, string> {
  ink: string;
  /** A readingless stop's ring: muted holds 7.96:1 on white, where the border grey is 1.37. */
  muted: string;
  surface: string;
  /** Off-route readings (AT Commercial orange). */
  offRoute: string;
}

/**
 * The map's accessible name, from what the page drew it for: one stop, one
 * trip (a picked trip or a vehicle on its trip), or a whole route.
 * @param props - The map's props.
 * @param props.stops - The stops drawn.
 * @param props.filterTripId - The trip the live vehicles are narrowed to, if any.
 * @param props.focusVehicle - The vehicle the page is about, if any.
 * @param props.homeStopId - The stop the page is about, if any.
 * @returns The label.
 */
function mapLabel({
  stops,
  homeStopId,
  filterTripId,
  focusVehicle,
}: {
  stops: MapStop[];
  filterTripId?: string;
  focusVehicle?: FocusVehicle;
  homeStopId?: string;
}): string {
  if (homeStopId) return "Map of the stop, its routes and other stops nearby";
  if (stops.length === 1) return "Map of the stop";
  if (filterTripId || focusVehicle) return "Map of the trip and its stops";
  return "Map of the route and its stops";
}

/**
 * Read AT colour tokens from the computed style of the document root.
 * @returns Current theme colour values.
 */
function readColours(): MapColours {
  return {
    ...bandColours(),
    ink: cssVar("--color-at-ink") || PALETTE.ink,
    muted: cssVar("--color-at-muted") || PALETTE.muted,
    surface: cssVar("--color-at-surface") || PALETTE.surface,
    offRoute: cssVar("--color-at-commercial") || PALETTE.commercial,
  };
}

/** All Leaflet objects created on mount, kept alive for the component lifetime. */
interface MapState {
  L: typeof import("leaflet");
  map: Leaflet.Map;
  colours: MapColours;
  /** The route glyphs, copied from the hidden icons by label. */
  glyphs: Map<string, MarkerGlyph>;
  routeLayer: Leaflet.LayerGroup;
  /** Direction arrows, redrawn on every zoom so they stay evenly spaced on screen. */
  arrowLayer: Leaflet.LayerGroup;
  /** The lines and the stops the arrows were last placed from, and the arrows' colour. */
  arrowSource: { lines: RouteLine[]; stops: MapStop[]; colour: string };
  /** The canvas a stop page's routes are drawn on, under the stops so those take a tap first. */
  roadCanvas: Leaflet.Canvas;
  Lane: LanePolylineClass;
  /** Stops the drawn roads listening to the pointer; unset when none are drawn. */
  stopRoads?: () => void;
  /** The vehicles a tapped road's popup counts, from the last good poll; null while none are shown. */
  roadVehicles: LiveMapVehicle[] | null;
  /**
   * Place arrows only around the view, redrawn after each move. For a stop's own
   * page: at street level, the whole length of every line through a city stop
   * would take thousands.
   */
  arrowsInView: boolean;
  offRouteLayer: Leaflet.LayerGroup;
  stopLayer: Leaflet.LayerGroup;
  vehicleLayer: Leaflet.LayerGroup;
  markerById: Map<string, Leaflet.CircleMarker>;
  /** Live vehicle markers by vehicle id, reused from one poll to the next. */
  vehicles: Map<string, VehicleEntry>;
  /**
   * The trip's vehicle at the last good poll, or null when that poll had none;
   * undefined before the first. Set only on a map framing a whole trip.
   */
  tripVehicle?: FocusVehicle | null;
}

/** A live vehicle with the facts of its own route, since a stop's map shows several. */
type ShownVehicle = Pick<
  LiveVehicle,
  "vehicleId" | "label" | "routeId" | "tripId" | "lat" | "lon" | "delaySec" | "bearing" | "cars"
> & {
  /** Its route's mode, which sets the glyph and the on-time window. */
  mode: Mode;
  /** Whether its route is a school service, which takes the school bus glyph. */
  school: boolean;
  /** Its route's operator, for the popup's "Run by" line; null when unrecorded. */
  operator: Operator | null;
};

/** How a vehicle is drawn: the full marker, a filled dot with its glyph, or a plain dot. */
type VehicleTier = "marker" | "glyphDot" | "dot";

/**
 * How vehicles are drawn at a zoom. A single route's map always has room for the
 * full marker; a stop's page can carry dozens of routes, so it steps down to dots
 * as the live map does.
 * @param zoom - The map's zoom.
 * @param many - Whether the map shows many routes' vehicles.
 * @returns The tier.
 */
function vehicleTier(zoom: number, many: boolean): VehicleTier {
  if (!many || zoom >= ICON_ZOOM) return "marker";
  return zoom >= DOT_ICON_ZOOM ? "glyphDot" : "dot";
}

/** A live vehicle's marker and what it last showed, so a poll changes only what moved. */
interface VehicleEntry {
  marker: Leaflet.Marker;
  /** Tier, band, glyph and heading the icon was built from; a new icon only when they change. */
  iconKey: string;
  label: string | null;
}

/**
 * The vehicle a map is about. A map framing a whole trip goes by its last poll,
 * since the page may have rendered before the vehicle joined the feed, or before
 * the trip passed to another vehicle or ended.
 * @param state - The map's Leaflet objects.
 * @param view - The map's current props.
 * @param view.focusVehicle - The vehicle as the page saw it at render, if any.
 * @param view.frameVehicle - Whether the map frames a whole trip.
 * @returns The vehicle, or undefined when there is none.
 */
function focusOf(
  state: MapState,
  view: { focusVehicle?: FocusVehicle; frameVehicle: boolean },
): FocusVehicle | undefined {
  if (!view.frameVehicle || state.tripVehicle === undefined) return view.focusVehicle;
  return state.tripVehicle ?? undefined;
}

/**
 * Whether the focused vehicle sits inside the map's view: its marker from the
 * last poll, else where the page saw it at render. The view is shrunk by 5% a
 * side first, so a marker half off the edge counts as out of view.
 * @param state - The map's Leaflet objects.
 * @param fv - The vehicle the page is about, if any.
 * @returns True when there is no focused vehicle or it is in view.
 */
function focusVisible(state: MapState, fv: FocusVehicle | undefined): boolean {
  if (!fv) return true;
  const at: Leaflet.LatLngExpression = state.vehicles.get(fv.vehicleId)?.marker.getLatLng() ?? [
    fv.lat,
    fv.lon,
  ];
  return state.map.getBounds().pad(-0.05).contains(at);
}

/**
 * Let a marker and its label slide to the next position rather than jump. The
 * transition is switched on only for the length of one glide: left on, it would
 * also drag the marker behind every zoom, when Leaflet repositions it.
 * @param marker - The vehicle marker about to move.
 */
function glide(marker: Leaflet.Marker): void {
  const els = [marker.getElement(), marker.getTooltip()?.getElement()].filter(
    (el): el is HTMLElement => el != null,
  );
  for (const el of els) el.classList.add("vehicle-gliding");
  setTimeout(() => {
    for (const el of els) el.classList.remove("vehicle-gliding");
  }, GLIDE_MS);
}

/**
 * Bring the vehicle markers in line with one poll, keyed by vehicle id. A vehicle
 * already on the map keeps its marker and glides to its new position, so an open
 * popup, a hover and keyboard focus all survive the poll; its icon, label and
 * popup change only where the poll changed them. A vehicle missing from the poll
 * is removed, and a new one is added.
 * @param state - The map state holding the vehicle layer and markers.
 * @param vehicles - The vehicles to show, already filtered to this map.
 * @param focusId - The vehicle the page is about, drawn with a halo; undefined for none.
 * @param labels - Whether each delay label is pinned or shown only on hover, focus or tap.
 * @param tier - How the vehicles are drawn at this zoom.
 */
function syncVehicles(
  state: MapState,
  vehicles: readonly ShownVehicle[],
  focusId: string | undefined,
  labels: VehicleLabels,
  tier: VehicleTier,
): void {
  const { L, colours } = state;
  const tooltip = vehicleTooltip(labels);
  const seen = new Set<string>();
  for (const veh of vehicles) {
    seen.add(veh.vehicleId);
    // One verdict for the ring, the label and the popup, on the same mode-aware
    // window as every figure on the page.
    const status = vehicleStatus(veh.delaySec, veh.mode);
    const { label: glyphLabel } = glyphFor(veh.mode, veh.school);
    const glyph = state.glyphs.get(glyphLabel) ?? null;
    const bearing = veh.bearing == null ? null : Math.round(veh.bearing);
    const focus = veh.vehicleId === focusId;
    const iconKey = `${tier}|${status.band}|${glyphLabel}|${bearing}|${focus}`;
    /**
     * The marker's icon, built only for a new marker or a changed key.
     * @returns The icon.
     */
    const icon = (): Leaflet.DivIcon =>
      tier === "marker"
        ? vehicleIcon(L, {
            ring: colours[status.band],
            glyph,
            bearing,
            focus,
          })
        : vehicleDotIcon(L, {
            // The dark early green, as on the live map: white reads on it.
            fill: status.band === "early" ? bandTextColours().early : colours[status.band],
            glyph: tier === "glyphDot" ? glyph : null,
            glyphFill: "#fff",
            size: tier === "glyphDot" ? 26 : 12,
          });
    const slug = routeSlug(veh.routeId);
    const popup = vehiclePopupHtml({
      slug,
      routeId: veh.routeId,
      vehicleId: veh.vehicleId,
      label: veh.label,
      cars: veh.cars,
      tripId: veh.tripId,
      detail: status.detail,
      operator: veh.operator,
    });
    // Leaflet makes each marker a focusable button, and the icon's svg is hidden
    // from assistive tech, so the name has to be set on the element itself.
    const name = [
      `${glyphLabel} on route ${slug}`,
      vehicleName(veh.label, veh.vehicleId),
      veh.cars ? `${veh.cars} cars` : null,
      status.detail,
    ]
      .filter(Boolean)
      .join(", ");

    const entry = state.vehicles.get(veh.vehicleId);
    if (!entry) {
      // Vehicles and route arrows share the marker pane, where Leaflet stacks by
      // latitude; the offset keeps every vehicle above every arrow.
      const marker = L.marker([veh.lat, veh.lon], { icon: icon(), zIndexOffset: 1000 });
      if (status.label) marker.bindTooltip(status.label, tooltip);
      marker.bindPopup(popup);
      marker.addTo(state.vehicleLayer);
      marker.getElement()?.setAttribute("aria-label", name);
      state.vehicles.set(veh.vehicleId, { marker, iconKey, label: status.label });
      continue;
    }

    const { marker } = entry;
    const prev = marker.getLatLng();
    if (prev.lat !== veh.lat || prev.lng !== veh.lon) {
      glide(marker);
      marker.setLatLng([veh.lat, veh.lon]);
    }
    // A divIcon reuses its element when replaced, so focus stays on the marker.
    if (entry.iconKey !== iconKey) {
      marker.setIcon(icon());
      entry.iconKey = iconKey;
    }
    if (entry.label !== status.label) {
      if (status.label == null) marker.unbindTooltip();
      else if (entry.label == null) marker.bindTooltip(status.label, tooltip);
      else marker.setTooltipContent(status.label);
      entry.label = status.label;
    }
    marker.setPopupContent(popup);
    marker.getElement()?.setAttribute("aria-label", name);
  }
  for (const [id, entry] of state.vehicles) {
    if (seen.has(id)) continue;
    state.vehicleLayer.removeLayer(entry.marker);
    state.vehicles.delete(id);
  }
}

/**
 * Remove every live vehicle marker, when polling stops.
 * @param state - The map state holding the vehicle layer and markers.
 */
function clearVehicles(state: MapState): void {
  state.vehicleLayer.clearLayers();
  state.vehicles.clear();
}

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
function drawRouteLayer(state: MapState, routeLines: RouteLine[], stops: MapStop[]): void {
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
function drawRoadLayer(state: MapState, roads: NetworkLine[], stops: MapStop[]): void {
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
function drawArrowLayer(state: MapState): void {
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
function drawOffRouteLayer(state: MapState, points: OffRoutePoint[]): void {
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
function drawStopLayer(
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
            fillColor: hasData ? delayColour(s.avg_delay_sec, mode) : colours.surface,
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

/**
 * The points a map frames beyond its stops and lines: see {@link tripFrameExtras}.
 * The vehicle is placed where the last poll put it, else where the page saw it.
 * @param state - The map's Leaflet objects.
 * @param view - The map's current props.
 * @param view.offRoute - Readings of the vehicle off its road path.
 * @param view.routeLines - The planned path.
 * @param view.focusVehicle - The vehicle the page is about, if any.
 * @param view.frameVehicle - Whether the frame takes that vehicle in.
 * @returns The extra points, as [lat, lon].
 */
function frameExtras(
  state: MapState,
  view: {
    offRoute: OffRoutePoint[];
    routeLines: RouteLine[];
    focusVehicle?: FocusVehicle;
    frameVehicle: boolean;
  },
): [number, number][] {
  const fv = view.frameVehicle ? focusOf(state, view) : undefined;
  const at = fv && state.vehicles.get(fv.vehicleId)?.marker.getLatLng();
  const vehicle = at ? { lat: at.lat, lon: at.lng } : (fv ?? null);
  return tripFrameExtras(view.offRoute, vehicle, view.routeLines);
}

/**
 * Set the initial map viewport: the page's own stop at street level when it has
 * one, else fit all stops, route lines and extra points, or a single stop at neighbourhood
 * zoom, or central Auckland when there is nothing to frame.
 * @param state - Live map state.
 * @param stops - Route stops (lat/lon bounds).
 * @param routeLines - Route path bounds.
 * @param homeStopId - The stop the page is about, if any.
 * @param extras - Further points to fit, from {@link frameExtras}.
 */
function setInitialViewport(
  state: MapState,
  stops: MapStop[],
  routeLines: RouteLine[],
  homeStopId?: string,
  extras: [number, number][] = [],
): void {
  const { L, map } = state;
  const home = homeStopId ? stops.find((s) => s.stop_id === homeStopId) : undefined;
  if (home) {
    map.setView([home.lat, home.lon], HOME_STOP_ZOOM);
    return;
  }
  const pts: Leaflet.LatLngExpression[] = [
    ...stops.map((s) => [s.lat, s.lon] as [number, number]),
    ...routeLines.flat(),
    ...extras,
  ];
  const [only] = pts;
  if (pts.length === 1 && only !== undefined) {
    map.setView(only, STOP_FOCUS_ZOOM);
  } else if (pts.length > 1) {
    map.fitBounds(L.latLngBounds(pts).pad(0.1));
  } else {
    map.setView(AUCKLAND_CENTRE, OVERVIEW_ZOOM);
  }
}

/**
 * Leaflet route map: the route's path as offset coloured polylines, stop circles
 * coloured by average delay, and live vehicles as mode-glyph markers with a
 * heading arrow. Clicking a diagram stop smoothly pans the map without rebuilding
 * it.
 * @param root0 - Props object.
 * @param root0.stops - Stops to plot.
 * @param root0.routeLines - Per-variant stop-coordinate sequences for the path.
 * @param root0.roads - The routes through the page's stop, drawn and tapped as on the live map, in
 *   place of `routeLines`.
 * @param root0.routeId - Route id, keying the live-vehicle poll.
 * @param root0.live - Poll and plot live vehicles; only for a view that covers now.
 * @param root0.mode - Route transport mode, selecting the live-vehicle glyph.
 * @param root0.school - The route is a school service, whose vehicles take the school bus glyph.
 * @param root0.selectedStopId - When set, smoothly pan to this stop and open its popup.
 * @param root0.homeStopId - The stop the page is about: the map opens on it at street level, names
 *   it, and draws the other stops smaller.
 * @param root0.filterTripId - When set, only show the live vehicle for this trip.
 * @param root0.focusVehicle - The vehicle the page is about: the map opens on it, haloes it, and
 *   offers a button back to it, while Re-centre still frames everything.
 * @param root0.frameVehicle - Open on the whole trip with the focused vehicle in the frame, rather
 *   than on the vehicle itself, and leave off its halo.
 * @param root0.filterDirectionIds - Raw GTFS direction ids to restrict the displayed path.
 * @param root0.offRoute - Readings of the vehicle off its road path, in time order (trip map).
 * @param root0.stopLinks - Link each stop's popup name to its page.
 * @param root0.stopDay - The day those links open on, or undefined for today.
 * @param root0.stopWindow - The week or month window those links open on, or undefined for a day.
 * @param root0.stopPeriod - The period those links open on, or undefined for the rolling default.
 * @param root0.vehicleLabels - Pin each live vehicle's delay label, or show it only on hover,
 *   focus or tap.
 * @param root0.className - Optional extra classes for the container div.
 * @returns Map container element.
 */
export default function StopMap({
  stops,
  routeLines = [],
  roads,
  routeId,
  live = false,
  mode = "BUS",
  school = false,
  selectedStopId,
  filterTripId,
  focusVehicle,
  frameVehicle = false,
  filterDirectionIds,
  offRoute = NO_OFF_ROUTE,
  stopLinks = false,
  stopDay,
  stopWindow,
  stopPeriod,
  vehicleLabels = "always",
  homeStopId,
  className,
}: {
  stops: MapStop[];
  routeLines?: RouteLine[];
  roads?: NetworkLine[];
  routeId?: string;
  live?: boolean;
  mode?: Mode;
  school?: boolean;
  selectedStopId?: string;
  filterTripId?: string;
  focusVehicle?: FocusVehicle;
  frameVehicle?: boolean;
  filterDirectionIds?: number[];
  offRoute?: OffRoutePoint[];
  stopLinks?: boolean;
  stopDay?: string;
  stopWindow?: string;
  stopPeriod?: string;
  vehicleLabels?: VehicleLabels;
  homeStopId?: string;
  className?: string;
}): JSX.Element {
  const hasRoads = roads !== undefined;
  const divRef = useRef<HTMLDivElement | null>(null);
  // The route glyphs rendered once, hidden, so a vehicle marker can copy their SVG.
  const glyphRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef<MapState | null>(null);
  // Set once the async map setup has finished, so the vehicle poll can start.
  const [ready, setReady] = useState(false);
  // The last vehicle poll failed, so the positions shown (if any) are not current.
  const [vehiclesFailed, setVehiclesFailed] = useState(false);
  // Whether the last successful poll had the focused vehicle on this map. Null
  // before the first, when the button goes by the page's own reading.
  const [focusFound, setFocusFound] = useState<boolean | null>(null);
  // Whether the focused vehicle is inside the view. "Show the vehicle" offers
  // itself only when it is not, as Re-centre does only once the view has moved.
  const [focusInView, setFocusInView] = useState(true);
  // Whether the view is off the one Re-centre frames, which is when it shows.
  const [moved, setMoved] = useState(false);
  const movesRef = useRef<ReaderMoves | null>(null);
  // The map opened where the reader left it, so the first poll must not centre.
  const restoredRef = useRef(false);

  const getView = useCallback(() => viewOf(stateRef.current?.map), []);
  const takeSavedView = usePopupLinkRouting(divRef, getView);
  const takeRef = useRef(takeSavedView);
  useEffect(() => {
    takeRef.current = takeSavedView;
  }, [takeSavedView]);

  // Always-current prop values read by the async vehicle polling callback so it
  // never uses stale closures from the effect that set it up.
  const latestRef = useRef({
    stops,
    routeLines,
    roads,
    routeId,
    live,
    mode,
    school,
    selectedStopId,
    filterTripId,
    focusVehicle,
    frameVehicle,
    filterDirectionIds,
    offRoute,
    stopLinks,
    stopDay,
    stopWindow,
    stopPeriod,
    vehicleLabels,
    homeStopId,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      stops,
      routeLines,
      roads,
      routeId,
      live,
      mode,
      school,
      selectedStopId,
      filterTripId,
      focusVehicle,
      frameVehicle,
      filterDirectionIds,
      offRoute,
      stopLinks,
      stopDay,
      stopWindow,
      stopPeriod,
      vehicleLabels,
      homeStopId,
    };
  });

  // --- Effect 1: initialise the map ---------------------------------------------
  // Creates the Leaflet instance and layer groups, draws the initial content and
  // sets up the viewport. Tears down on unmount, and when Next hides the page to
  // keep it for Back, which runs this again when the page is shown.
  useEffect(() => {
    let dead = false;
    // Back to this page from a popup link: open where the reader left it.
    const back = takeRef.current();

    void (async () => {
      const L = (await import("leaflet")) as typeof import("leaflet");
      if (dead || !divRef.current) return;

      const colours = readColours();
      const map = createBaseMap(L, divRef.current, mapLabel(latestRef.current));

      // Just under the overlay pane (400), so a stop circle takes a tap before the
      // road beneath it.
      map.createPane(ROAD_PANE).style.zIndex = "390";

      const state: MapState = {
        L,
        map,
        colours,
        glyphs: readGlyphs(glyphRef.current),
        routeLayer: L.layerGroup().addTo(map),
        arrowLayer: L.layerGroup().addTo(map),
        arrowSource: { lines: [], stops: [], colour: ROUTE_LINE_HEX },
        roadCanvas: L.canvas({ pane: ROAD_PANE, tolerance: 6, padding: 0.5 }),
        Lane: lanePolylineClass(L),
        roadVehicles: null,
        arrowsInView: latestRef.current.homeStopId !== undefined,
        offRouteLayer: L.layerGroup().addTo(map),
        stopLayer: L.layerGroup().addTo(map),
        vehicleLayer: L.layerGroup().addTo(map),
        markerById: new Map(),
        vehicles: new Map(),
      };
      stateRef.current = state;

      // Draw initial content from the current prop values.
      const { stops: s0, routeLines: rl0, mode: m0 } = latestRef.current;
      // The view is set first, since arrows kept to the view need one to place.
      if (state.arrowsInView) setInitialViewport(state, s0, rl0, latestRef.current.homeStopId);
      const { roads: roads0 } = latestRef.current;
      if (roads0) drawRoadLayer(state, roads0, s0);
      else drawRouteLayer(state, rl0, s0);
      drawOffRouteLayer(state, latestRef.current.offRoute);
      drawStopLayer(
        state,
        s0,
        m0,
        latestRef.current.stopLinks,
        latestRef.current.stopDay,
        latestRef.current.stopWindow,
        latestRef.current.stopPeriod,
        latestRef.current.homeStopId,
      );

      // Only a return from a popup link keeps a view: any other visit frames the
      // route afresh, so a zoom left on one visit never carries into the next.
      setInitialViewport(
        state,
        s0,
        rl0,
        latestRef.current.homeStopId,
        frameExtras(state, latestRef.current),
      );
      // A vehicle's page opens on the vehicle rather than on everywhere it went.
      // Not animated: an animated zoom starts a frame later, after the vehicle
      // poll listens for moves, and would read as the reader taking over the view.
      const fv0 =
        back || latestRef.current.frameVehicle ? undefined : latestRef.current.focusVehicle;
      if (fv0) map.setView([fv0.lat, fv0.lon], STOP_FOCUS_ZOOM, { animate: false });
      // Arrows were placed at the zoom before the fit; place them again for this
      // one, and after every zoom, so they stay evenly spaced on screen.
      drawArrowLayer(state);
      // Leaflet fires `moveend` after a zoom as well as a pan.
      map.on(state.arrowsInView ? "moveend" : "zoomend", () => drawArrowLayer(state));

      /*
        Focus only a stop the caller asked for, never a trip's first stop by
        default, so a trip map opens on the whole trip with no popup up. Effect 3
        does the same job once the map is live; this covers a stop selected before
        the map finished loading.
      */
      const sel0 = back ? undefined : latestRef.current.selectedStopId;
      const selMarker = sel0 ? state.markerById.get(sel0) : undefined;
      if (selMarker) {
        map.setView(selMarker.getLatLng(), Math.max(map.getZoom(), STOP_FOCUS_ZOOM), {
          animate: false,
        });
        selMarker.openPopup();
      }
      if (back) map.setView([back.lat, back.lng], back.zoom, { animate: false });
      restoredRef.current = back !== null;

      // Re-centre frames the whole route, so a map opened on its vehicle, its
      // stop or the reader's last view starts off that frame.
      const offFrame = back !== null || fv0 !== undefined || selMarker !== undefined;
      setMoved(offFrame);
      movesRef.current = trackReaderMoves(map, setMoved, offFrame);
      /** Note whether the focused vehicle is still in view, after any move. */
      const syncFocus = (): void => {
        setFocusInView(focusVisible(state, focusOf(state, latestRef.current)));
      };
      map.on("moveend", syncFocus);
      syncFocus();

      setReady(true);
    })();

    return () => {
      dead = true;
      movesRef.current?.stop();
      movesRef.current = null;
      stateRef.current?.stopRoads?.();
      stateRef.current?.map.remove();
      stateRef.current = null;
      // So the vehicle poll starts again once the page is shown and the map is
      // rebuilt, rather than finding no map when it re-runs on the show.
      setReady(false);
    };
  }, []);

  // --- Effect 2: update route + stop layers when stops/lines/mode change --------
  // Runs after init (stateRef is set) without rebuilding the map. On the route
  // page, props are server-rendered and stable; on direction-filter changes the
  // page navigates, so this mainly guards against any parent re-renders.
  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    if (roads) drawRoadLayer(state, roads, stops);
    else drawRouteLayer(state, routeLines, stops);
    drawOffRouteLayer(state, offRoute);
    drawStopLayer(state, stops, mode, stopLinks, stopDay, stopWindow, stopPeriod, homeStopId);
  }, [
    stops,
    routeLines,
    roads,
    mode,
    offRoute,
    stopLinks,
    stopDay,
    stopWindow,
    stopPeriod,
    homeStopId,
  ]);

  // --- Effect 3: smooth-pan to the selected stop (no map rebuild) ---------------
  // A flyTo with a short duration keeps the context visible while centring.
  useEffect(() => {
    const state = stateRef.current;
    if (!state || !selectedStopId) return;
    const marker = state.markerById.get(selectedStopId);
    if (!marker) return;
    state.map.flyTo(marker.getLatLng(), Math.max(state.map.getZoom(), STOP_FOCUS_ZOOM), {
      animate: !reducedMotion(),
      duration: 0.4,
    });
    marker.openPopup();
    movesRef.current?.markMoved();
  }, [selectedStopId]);

  // --- Effect 4: poll live vehicles while the view covers now ------------------
  // A past day's map shows where vehicles are right now, not where they were, so
  // only a live view polls. A stop's page reads the whole network's vehicles, which
  // the live map shares, and keeps its own routes'. Keyed on `live` and `routeId`, so a view that turns
  // live after mount starts polling, and one that stops being live clears its
  // vehicles.
  useEffect(() => {
    const state = stateRef.current;
    if (!ready || !state || !live || (!routeId && !hasRoads)) return;
    // The last poll's vehicles, so a zoom can redraw them at its own size.
    let shown: ShownVehicle[] = [];
    /** Draw the last poll's vehicles for the current zoom, changing only what differs. */
    const sync = (): void => {
      const { focusVehicle: focus, frameVehicle: frame, vehicleLabels: labels } = latestRef.current;
      const tier = vehicleTier(state.map.getZoom(), hasRoads);
      syncVehicles(state, shown, frame ? undefined : focus?.vehicleId, labels, tier);
    };
    // Whether the one-time centre on the focused vehicle is used up: by the first
    // poll that settles, or by the reader moving the map before it does.
    let centred = restoredRef.current;
    /** Use up the one-time centre, once the reader has moved the map themselves. */
    const claim = (): void => {
      centred = true;
    };

    /**
     * Fetch the route's vehicles and move the markers, reading current props.
     * @param signal - Aborted when the effect cleans up.
     */
    const poll = async (signal: AbortSignal): Promise<void> => {
      const {
        stops: pollStops,
        routeLines: pollLines,
        filterTripId: pollFTrip,
        focusVehicle: pollFocus,
        frameVehicle: pollFrame,
        filterDirectionIds: pollFDirs,
        mode: pollMode,
        school: pollSchool,
        roads: pollRoads,
      } = latestRef.current;
      try {
        const url = routeId ? `/api/routes/${encodeURIComponent(routeId)}/vehicles` : "/api/live";
        const res = await fetch(url, { cache: "no-store", signal });
        if (signal.aborted) return;
        if (!res.ok) {
          setVehiclesFailed(true);
          return;
        }
        if (!routeId) {
          const live = (await res.json()) as {
            vehicles: LiveMapVehicle[];
            operators?: Operator[];
          };
          if (signal.aborted) return;
          setVehiclesFailed(false);
          const slugs = new Set(pollRoads?.map((r) => r.slug));
          const here = currentPositions(live.vehicles, Date.now()).filter((v) => slugs.has(v.slug));
          state.roadVehicles = here;
          shown = here
            .filter((v) => v.stored)
            .map((v) => ({
              ...v,
              vehicleId: v.id,
              routeId: v.slug,
              operator: operatorOf(v.operatorCode, live.operators ?? []),
            }));
          sync();
          return;
        }
        const data = (await res.json()) as { vehicles: LiveVehicle[]; operator?: Operator | null };
        if (signal.aborted) return;
        setVehiclesFailed(false);

        const vehicles = vehiclesOnMap(data.vehicles, {
          tripId: pollFTrip,
          directionIds: pollFDirs,
          lines: pollLines,
          stops: pollStops,
        });
        shown = vehicles.map((v) => ({
          ...v,
          mode: pollMode,
          school: pollSchool,
          operator: data.operator ?? null,
        }));
        sync();
        const [tripVehicle] = vehicles;
        if (pollFrame) state.tripVehicle = tripVehicle ?? null;
        const focus = focusOf(state, latestRef.current);
        const focused = focus && state.vehicles.get(focus.vehicleId);
        if (pollFrame || pollFocus) {
          setFocusFound(focused != null);
          setFocusInView(focusVisible(state, focus));
        }
        // The page's position comes from a feed read cached for a couple of
        // minutes, so the first poll can find the vehicle well along the road;
        // centre on where it really is, once, before the reader has moved the map.
        // A map framing the whole trip refits only if the vehicle fell outside it.
        if (focused && !centred) {
          if (!pollFrame) {
            state.map.panTo(focused.marker.getLatLng(), { animate: false });
          } else if (!focusVisible(state, focus)) {
            const { homeStopId: pollHome } = latestRef.current;
            const extras = frameExtras(state, latestRef.current);
            setInitialViewport(state, pollStops, pollLines, pollHome, extras);
          }
          centred = true;
        }
      } catch {
        // An abort on cleanup is not a failure; anything else is.
        if (!signal.aborted) setVehiclesFailed(true);
      } finally {
        // Only the first poll may centre, whatever it found, except on a trip's
        // map, which waits for its vehicle to join the feed. An aborted poll (a
        // StrictMode remount or a cleanup) leaves the try for the next effect.
        if (!signal.aborted && !pollFrame) centred = true;
      }
    };

    /** End any running glide, which would otherwise drag its marker behind a zoom. */
    const stopGlides = (): void => {
      for (const el of state.map.getContainer().querySelectorAll(".vehicle-gliding")) {
        el.classList.remove("vehicle-gliding");
      }
    };

    const stopPoll = startVisiblePoll(poll, MAP_POLL_MS);
    state.map.on("zoomstart", stopGlides);
    if (hasRoads) state.map.on("zoomend", sync);
    // Any move is the reader taking over the view: a drag, a zoom, a keyboard pan,
    // Re-centre or "Show the vehicle". The opening view is set without animation,
    // so it has finished before this listens.
    state.map.on("movestart", claim);

    return () => {
      stopPoll();
      state.map.off("zoomstart", stopGlides);
      state.map.off("zoomend", sync);
      state.map.off("movestart", claim);
      clearVehicles(state);
      state.roadVehicles = null;
      setVehiclesFailed(false);
      state.tripVehicle = undefined;
      setFocusFound(null);
    };
  }, [ready, live, routeId, hasRoads]);

  /** Frame the route again after the reader has panned or zoomed away from it. */
  const recentre = (): void => {
    const state = stateRef.current;
    if (!state) return;
    const { stops: s, routeLines: lines, homeStopId: home } = latestRef.current;
    setInitialViewport(state, s, lines, home, frameExtras(state, latestRef.current));
    movesRef.current?.reset();
    // The pressed button leaves with the reset, so focus goes to the map.
    state.map.getContainer().focus({ preventScroll: true });
  };

  /**
   * Fly back to the focused vehicle: where the last poll put it, else where the
   * page saw it at render.
   */
  const showVehicle = (): void => {
    const state = stateRef.current;
    const fv = state && focusOf(state, latestRef.current);
    if (!state || !fv) return;
    const at: Leaflet.LatLngExpression = state.vehicles.get(fv.vehicleId)?.marker.getLatLng() ?? [
      fv.lat,
      fv.lon,
    ];
    state.map.flyTo(at, Math.max(state.map.getZoom(), STOP_FOCUS_ZOOM), {
      animate: !reducedMotion(),
      duration: 0.4,
    });
    movesRef.current?.markMoved();
    // The button leaves once the vehicle is in view, so focus goes to the map.
    state.map.getContainer().focus({ preventScroll: true });
  };

  // `isolate` keeps Leaflet's high pane z-indexes (200-700) in their own stacking
  // context so they don't paint over the sticky header.
  return (
    <div className={cn("relative w-full", className)}>
      <div ref={divRef} className="isolate h-full w-full bg-at-bg" />
      <MapGlyphs ref={glyphRef} />
      {/* Clear of Leaflet's attribution in the corner below them. */}
      <div className="absolute right-2.5 bottom-7 z-10 flex gap-2">
        {(focusFound ?? focusVehicle !== undefined) && ready && !focusInView && (
          <button type="button" onClick={showVehicle} className={MAP_BUTTON}>
            Show the {glyphFor(mode, school).label.toLowerCase()}
          </button>
        )}
        {ready && moved && (
          <button type="button" onClick={recentre} className={MAP_BUTTON}>
            Re-centre
          </button>
        )}
      </div>
      {vehiclesFailed && (
        <p
          role="status"
          className="absolute top-2 right-2 z-10 max-w-60 border border-at-border bg-at-surface px-2 py-1 text-xs text-at-ink"
        >
          Live positions could not be refreshed. Trying again in two minutes.
        </p>
      )}
    </div>
  );
}
