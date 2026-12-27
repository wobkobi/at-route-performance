"use client";
// src/components/map/StopMap.tsx
// Render a Leaflet map of stops and live vehicles with delay-coloured markers.

import { MapGlyphs } from "@/components/map/MapGlyphs";
import { glyphFor } from "@/components/ModeIcon";
import { cn } from "@/lib/cn";
import type { LiveVehicle } from "@/lib/feed/vehicles";
import type { LiveMapVehicle } from "@/lib/live-routes";
import { lanePolylineClass } from "@/lib/map/lane-polyline";
import { currentPositions } from "@/lib/map/live-staleness";
import { trackReaderMoves, type ReaderMoves } from "@/lib/map/reader-moved";
import {
  ROAD_PANE,
  drawArrowLayer,
  drawOffRouteLayer,
  drawRoadLayer,
  drawRouteLayer,
} from "@/lib/map/stop-map-lines";
import {
  readColours,
  type FocusVehicle,
  type MapState,
  type OffRoutePoint,
  type RouteLine,
  type ShownVehicle,
  type VehicleLabels,
} from "@/lib/map/stop-map-state";
import { drawStopLayer } from "@/lib/map/stop-map-stops";
import { clearVehicles, syncVehicles, vehicleTier } from "@/lib/map/stop-map-vehicles";
import {
  STOP_FOCUS_ZOOM,
  focusOf,
  focusVisible,
  frameExtras,
  mapLabel,
  setInitialViewport,
} from "@/lib/map/stop-map-view";
import { MAP_BUTTON } from "@/lib/map/style";
import { MAP_POLL_MS, createBaseMap, reducedMotion } from "@/lib/map/tiles";
import { usePopupLinkRouting, viewOf } from "@/lib/map/use-popup-links";
import { readGlyphs } from "@/lib/map/vehicle-marker";
import type { Mode } from "@/lib/mode";
import { operatorOf, type Operator } from "@/lib/operators";
import { ROUTE_LINE_HEX } from "@/lib/route/colour";
import type { MapStop } from "@/lib/route/view";
import { vehiclesOnMap } from "@/lib/vehicle/status";
import { startVisiblePoll } from "@/lib/visible-poll";
import type { NetworkLine } from "@/types/api";
import type * as Leaflet from "leaflet";
import type { JSX } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** Stable empty default for `offRoute`, so the redraw effect does not rerun on every render. */
const NO_OFF_ROUTE: OffRoutePoint[] = [];

/** The same for `routeLines`, which a stop's page leaves out. */
const NO_LINES: RouteLine[] = [];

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
  routeLines = NO_LINES,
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
