// src/lib/map/stop-map-state.ts
// The stop map's Leaflet objects, kept between redraws, and the types its drawing files share.

import type { LiveVehicle } from "@/lib/feed/vehicles";
import type { LiveMapVehicle } from "@/lib/live-routes";
import type { LanePolylineClass } from "@/lib/map/lane-polyline";
import { bandColours, cssVar } from "@/lib/map/style";
import type { MarkerGlyph } from "@/lib/map/vehicle-marker";
import type { Mode } from "@/lib/mode";
import type { ReadingBand } from "@/lib/on-time";
import type { Operator } from "@/lib/operators";
import { PALETTE } from "@/lib/palette";
import type { MapStop } from "@/lib/route/view";
import type * as Leaflet from "leaflet";

/** A route variant's path: stop coordinates in schedule order. */
export type RouteLine = Array<[number, number]>;

/** A vehicle reading off its trip's road path, drawn on the trip map. */
export interface OffRoutePoint {
  lat: number;
  lon: number;
  /** Tooltip text, e.g. "8:14 am, 420 m off route". */
  label: string;
}

/**
 * How a vehicle's delay label shows: pinned beside every marker, or only while
 * the marker is hovered, focused or tapped (Leaflet opens a non-permanent
 * tooltip on all three), for a map busy enough that pinned labels pile up.
 */
export type VehicleLabels = "always" | "hover";

/** The vehicle a map is about, where the page saw it at render. */
export interface FocusVehicle {
  vehicleId: string;
  lat: number;
  lon: number;
}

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
 * Read AT colour tokens from the computed style of the document root.
 * @returns Current theme colour values.
 */
export function readColours(): MapColours {
  return {
    ...bandColours(),
    ink: cssVar("--color-at-ink") || PALETTE.ink,
    muted: cssVar("--color-at-muted") || PALETTE.muted,
    surface: cssVar("--color-at-surface") || PALETTE.surface,
    offRoute: cssVar("--color-at-commercial") || PALETTE.commercial,
  };
}

/** All Leaflet objects created on mount, kept alive for the component lifetime. */
export interface MapState {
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
export type ShownVehicle = Pick<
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
export type VehicleTier = "marker" | "glyphDot" | "dot";

/** A live vehicle's marker and what it last showed, so a poll changes only what moved. */
interface VehicleEntry {
  marker: Leaflet.Marker;
  /** Tier, band, glyph and heading the icon was built from; a new icon only when they change. */
  iconKey: string;
  label: string | null;
}
