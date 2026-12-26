// src/lib/map/stop-map-view.ts
// What the stop map opens on, what it is called, and whether its vehicle is in view.

import { tripFrameExtras } from "@/lib/map/frame";
import type { FocusVehicle, MapState, OffRoutePoint, RouteLine } from "@/lib/map/stop-map-state";
import { AUCKLAND_CENTRE } from "@/lib/map/tiles";
import type { MapStop } from "@/lib/route/view";
import type * as Leaflet from "leaflet";

/**
 * Zoom for focusing a single stop: a neighbourhood view that shows surrounding
 * context rather than street-level zoom.
 */
export const STOP_FOCUS_ZOOM = 14;

/** Zoom for a stop's own page: close enough to read street names and the side of the road. */
const HOME_STOP_ZOOM = 16;

/** Zoom for a map with nothing to frame: the city around its centre. */
const OVERVIEW_ZOOM = 12;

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
export function mapLabel({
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
 * The vehicle a map is about. A map framing a whole trip goes by its last poll,
 * since the page may have rendered before the vehicle joined the feed, or before
 * the trip passed to another vehicle or ended.
 * @param state - The map's Leaflet objects.
 * @param view - The map's current props.
 * @param view.focusVehicle - The vehicle as the page saw it at render, if any.
 * @param view.frameVehicle - Whether the map frames a whole trip.
 * @returns The vehicle, or undefined when there is none.
 */
export function focusOf(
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
export function focusVisible(state: MapState, fv: FocusVehicle | undefined): boolean {
  if (!fv) return true;
  const at: Leaflet.LatLngExpression = state.vehicles.get(fv.vehicleId)?.marker.getLatLng() ?? [
    fv.lat,
    fv.lon,
  ];
  return state.map.getBounds().pad(-0.05).contains(at);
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
export function frameExtras(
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
export function setInitialViewport(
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
