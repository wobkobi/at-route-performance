"use client";
// src/components/map/LiveMap.tsx
// The live page's network map: every vehicle on a run as a dot in its delay
// colour, redrawn from /api/live every two minutes, over the road paths the
// routes follow. Dots are drawn on one canvas rather than as DOM markers, since
// a weekday peak puts well over a thousand vehicles on the map at once. Zoomed
// in to street level, where a screen holds a few dozen, they become the route
// maps' vehicle marker. The table under the map carries the same service for
// keyboard and screen-reader readers, so the dots are not focusable.

import { LocateArrow } from "@/components/icons";
import { MapGlyphs } from "@/components/map/MapGlyphs";
import { glyphFor } from "@/components/ModeIcon";
import { cn } from "@/lib/cn";
import type { LiveMapVehicle } from "@/lib/live-routes";
import { coreBounds } from "@/lib/map/frame";
import { lanePolylineClass, type LanePolylineClass } from "@/lib/map/lane-polyline";
import { currentPositions, newestSeenAt, stalenessNote } from "@/lib/map/live-staleness";
import { nearbyFrame } from "@/lib/map/near-frame";
import { trackReaderMoves, type ReaderMoves } from "@/lib/map/reader-moved";
import { BASE_ZOOM, drawRoads } from "@/lib/map/road-layer";
import { MAP_BUTTON, bandColours, bandTextColours, cssVar } from "@/lib/map/style";
import { AUCKLAND_CENTRE, MAP_POLL_MS, createBaseMap } from "@/lib/map/tiles";
import { usePopupLinkRouting, viewOf } from "@/lib/map/use-popup-links";
import {
  DOT_ICON_ZOOM,
  ICON_ZOOM,
  readGlyphs,
  vehicleDotIcon,
  vehicleIcon,
  vehiclePopupHtml,
} from "@/lib/map/vehicle-marker";
import { instantWheelZoom } from "@/lib/map/wheel";
import type { Mode } from "@/lib/mode";
import type { ReadingBand } from "@/lib/on-time";
import { operatorOf, type Operator } from "@/lib/operators";
import { PALETTE } from "@/lib/palette";
import { vehicleStatus } from "@/lib/vehicle/status";
import { startVisiblePoll } from "@/lib/visible-poll";
import type { NetworkLine } from "@/types/api";
import type * as Leaflet from "leaflet";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";

/**
 * Roughly the region AT serves, Wellsford to Pukekohe and out to Great Barrier.
 * A reader outside it has no vehicle nearby, so the map stays on the network
 * rather than flying to an empty patch of sea or another city.
 */
const AUCKLAND_BOUNDS: [[number, number], [number, number]] = [
  [-37.45, 174.1],
  [-35.85, 175.6],
];

/**
 * How long one /api/live request may take before it is abandoned and the poll
 * counts as failed. Well under the poll interval, so a hung request reports
 * itself long before the next poll would have.
 */
const POLL_TIMEOUT_MS = 20_000;

/** How often the drawn positions are aged against the clock between polls. */
const AGE_TICK_MS = 60_000;

/** Closest a located reader is framed, so a dot beside them does not fill the screen. */
const NEAR_MAX_ZOOM = 16;

/**
 * A vehicle's popup, in the layout the route maps use.
 * @param v - The vehicle.
 * @param detail - Its delay line.
 * @param operators - The stored operators the feed's vehicles carry.
 * @returns Popup HTML.
 */
function popupHtml(v: LiveMapVehicle, detail: string, operators: readonly Operator[]): string {
  return vehiclePopupHtml({
    slug: v.slug,
    routeId: v.slug,
    vehicleId: v.id,
    label: v.label,
    cars: v.cars,
    tripId: v.tripId,
    detail,
    operator: operatorOf(v.operatorCode, operators),
  });
}

/**
 * The network map.
 * @param props - Component props.
 * @param props.modes - The modes whose vehicles and route lines are drawn.
 * @param props.bands - The delay bands whose dots are drawn.
 * @param props.showLines - Whether the route lines are drawn under the dots.
 * @param props.route - One route's slug to narrow the dots and lines to, or null for every route.
 * @param props.className - Height and size classes.
 * @returns The map container.
 */
export default function LiveMap({
  modes,
  bands,
  showLines,
  route = null,
  className,
}: {
  modes: ReadonlySet<Mode>;
  bands: ReadonlySet<ReadingBand>;
  showLines: boolean;
  route?: string | null;
  className?: string;
}): JSX.Element {
  const divRef = useRef<HTMLDivElement | null>(null);
  // The mode icons rendered once, hidden, so a marker can copy their SVG.
  const glyphRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<{
    L: typeof Leaflet;
    map: Leaflet.Map;
    layer: Leaflet.LayerGroup;
    renderer: Leaflet.Canvas;
    Lane: LanePolylineClass;
    lineLayer: Leaflet.LayerGroup;
    hereLayer: Leaflet.LayerGroup;
    moves: ReaderMoves;
  } | null>(null);
  // The last good poll's vehicles whose positions are still current, so a mode
  // change redraws without refetching. The poll's full list stays in polledRef,
  // and the age tick below refilters it, so dots go old and drop off even while
  // every poll is failing.
  const [vehicles, setVehicles] = useState<LiveMapVehicle[] | null>(null);
  const polledRef = useRef<LiveMapVehicle[] | null>(null);
  // When a poll last succeeded and the newest position it carried, for the
  // staleness note; `now` is the clock that note is read against.
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [newestAt, setNewestAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  // Set with each poll's vehicles, before they render, so the popups read the same poll's names.
  const operatorsRef = useRef<Operator[]>([]);
  // The same vehicles for a road path's popup, which is built on open outside React.
  const vehiclesRef = useRef<LiveMapVehicle[] | null>(null);
  useEffect(() => {
    vehiclesRef.current = vehicles;
  }, [vehicles]);
  // The routes' road paths: fetched once, since they are the same for every
  // reader and only change when the GTFS shapes sync runs.
  const [lines, setLines] = useState<NetworkLine[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [locating, setLocating] = useState(false);
  // Why the last locate did not move the map, if it did not.
  const [locateNote, setLocateNote] = useState<string | null>(null);
  const framed = useRef(false);
  // The route the map was last framed on, so a new route frames once and the
  // reader's pan and zoom are kept through the polls after it.
  const framedRoute = useRef<string | null>(null);
  // On a touch screen one finger scrolls the page and two move the map.
  const [twoFinger, setTwoFinger] = useState(false);
  // Whether the reader has moved the map off the view the page framed, which is
  // when Show all has something to do.
  const [moved, setMoved] = useState(false);
  // Whether this browser can share a location at all; Near me is left out if not.
  const [canLocate, setCanLocate] = useState(false);
  // The map already shows the reader's own position, so Near me has nothing to do.
  const [nearHere, setNearHere] = useState(false);
  // The last fix Near me moved to, and the zoom it landed at.
  const hereRef = useRef<{ at: Leaflet.LatLng; zoom: number } | null>(null);
  // Frame the map as the page opens it, on the shown vehicles; set by the redraw.
  const frameRef = useRef<(() => void) | null>(null);
  // The route prop, for the build to read without rebuilding on a change.
  const routeRef = useRef(route);
  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  const getView = useCallback(() => viewOf(mapRef.current?.map), []);
  const takeSavedView = usePopupLinkRouting(divRef, getView);
  const takeRef = useRef(takeSavedView);
  useEffect(() => {
    takeRef.current = takeSavedView;
  }, [takeSavedView]);

  // Build the map, and again whenever the page is shown after Next kept it
  // hidden: hiding runs the cleanup, which removes the map.
  useEffect(() => {
    let dead = false;
    // Back to this page from a popup link: open where the reader left it.
    const back = takeRef.current();
    void (async () => {
      const L = (await import("leaflet")) as typeof import("leaflet");
      if (dead || !divRef.current) return;
      const map = createBaseMap(L, divRef.current);
      if (back) {
        map.setView([back.lat, back.lng], back.zoom);
        framed.current = true;
        framedRoute.current = routeRef.current;
      } else {
        map.setView(AUCKLAND_CENTRE, BASE_ZOOM);
        // Framed afresh on the first poll, as a first visit is.
        framed.current = false;
        framedRoute.current = null;
      }
      instantWheelZoom(map);
      setMoved(back !== null);
      setCanLocate("geolocation" in navigator);
      setNearHere(false);
      hereRef.current = null;
      const moves = trackReaderMoves(map, setMoved, back !== null);
      // Near me hides while the reader's dot is in view at about the zoom it
      // landed at, and comes back once they move away from it.
      map.on("moveend", () => {
        const here = hereRef.current;
        if (here === null) return;
        setNearHere(map.getBounds().contains(here.at) && map.getZoom() >= here.zoom - 1);
      });
      // The map is most of a phone's screen, so a one-finger drag over it would
      // pan the map and trap the page's scroll. With dragging off, Leaflet drops
      // its touch-action: none class and the browser scrolls the page; a pinch
      // still zooms and pans, since Leaflet's touch zoom follows the pinch's centre.
      if (window.matchMedia("(pointer: coarse)").matches) {
        map.dragging.disable();
        setTwoFinger(true);
      }
      // One canvas for the dots and the road paths both. A canvas only hears
      // clicks on its own element, so paths on a second canvas under the dots'
      // could never be tapped; here the paths are sent to the back of the draw
      // order instead, and a tap where a dot sits on its road opens the dot.
      // The hit tolerance lets a tap near a 5px dot or a hairline road land, and
      // the padding keeps a pan, or a zoom button's glide a level out, from
      // showing the canvas's edge.
      const renderer = L.canvas({ tolerance: 6, padding: 0.5 });
      mapRef.current = {
        L,
        map,
        layer: L.layerGroup().addTo(map),
        renderer,
        Lane: lanePolylineClass(L),
        lineLayer: L.layerGroup().addTo(map),
        hereLayer: L.layerGroup().addTo(map),
        moves,
      };
      setReady(true);
    })();
    return () => {
      dead = true;
      mapRef.current?.moves.stop();
      mapRef.current?.map.remove();
      mapRef.current = null;
      // So the drawing effects run again once the page is shown and the map is
      // rebuilt, rather than finding no map when they re-run on the show.
      setReady(false);
    };
  }, []);

  // Poll while the tab is visible.
  useEffect(() => {
    if (!ready) return;
    // Polls run independently, so a slow one can land after the one started
    // after it; only a response newer than the last one applied is drawn.
    let issued = 0;
    let applied = 0;
    /**
     * Fetch every vehicle on a trip and hand them to the redraw. A request still
     * open after {@link POLL_TIMEOUT_MS} is abandoned and counts as a failure,
     * so a hung connection reports itself instead of leaving the map as it was.
     * @param signal - Aborted when the effect cleans up.
     */
    const poll = async (signal: AbortSignal): Promise<void> => {
      const seq = ++issued;
      const ctrl = new AbortController();
      /** Abandon this request, on cleanup or at the timeout. */
      const abort = (): void => {
        ctrl.abort();
      };
      signal.addEventListener("abort", abort);
      const timer = setTimeout(abort, POLL_TIMEOUT_MS);
      try {
        const res = await fetch("/api/live", { cache: "no-store", signal: ctrl.signal });
        if (signal.aborted) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        const data = (await res.json()) as {
          vehicles: LiveMapVehicle[];
          operators?: Operator[];
        };
        if (signal.aborted || seq < applied) return;
        applied = seq;
        const at = Date.now();
        setFailed(false);
        setLastOkAt(at);
        setNow(at);
        setNewestAt(newestSeenAt(data.vehicles));
        operatorsRef.current = data.operators ?? [];
        polledRef.current = data.vehicles;
        setVehicles(currentPositions(data.vehicles, at));
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    };
    return startVisiblePoll(poll, MAP_POLL_MS);
  }, [ready]);

  // Age the drawn positions against the clock between polls. The drawn list is
  // replaced only when a dot actually drops off: each redraw closes any open
  // popup, so an unchanged list keeps its identity and the map is left alone.
  useEffect(() => {
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      const polled = polledRef.current;
      if (!polled) return;
      setVehicles((prev) => {
        const kept = currentPositions(polled, at);
        return prev && kept.length === prev.length ? prev : kept;
      });
    }, AGE_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // The road paths, fetched once the map exists. A failure costs the underlay
  // and nothing else, so it is not reported: the dots draw without it.
  useEffect(() => {
    if (!ready) return;
    let dead = false;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/network-lines", { signal: ctrl.signal });
        if (dead || !res.ok) return;
        const data = (await res.json()) as { lines: NetworkLine[] };
        if (!dead) setLines(data.lines);
      } catch {
        // Leave the map to its dots.
      }
    })();
    return () => {
      dead = true;
      ctrl.abort();
    };
  }, [ready]);

  // Draw the road paths, and redraw them on a mode change so the lines match the
  // dots. Rebuilt rather than filtered in place: it is one pass over a few
  // hundred paths, against holding a layer per route to toggle.
  useEffect(() => {
    const m = mapRef.current;
    if (!m || !lines) return;
    const { L, map, lineLayer, renderer, Lane } = m;
    lineLayer.clearLayers();
    if (!showLines) return;
    return drawRoads({
      L,
      map,
      layer: lineLayer,
      renderer,
      Lane,
      lines: lines.filter((l) => modes.has(l.mode) && (route === null || l.slug === route)),
      centred: route !== null,
      /**
       * The latest poll's vehicles, for a tapped road's counts.
       * @returns The vehicles, or null before the first poll lands.
       */
      vehicles: () => vehiclesRef.current,
    });
  }, [lines, modes, ready, showLines, route]);

  // Redraw on each poll, on a mode change and on a toggle. An open popup closes
  // with its dot; a two-minute redraw is rare enough that keying dots by id is
  // not worth it.
  useEffect(() => {
    const m = mapRef.current;
    if (!m || !vehicles) return;
    const { L, map, layer, renderer } = m;
    const colour = bandColours();
    const bandText = bandTextColours();
    // Dots in the dark early green, as the map's key shows them: the bright one
    // takes a white glyph at only 2.1:1, the dark one at 5.3:1.
    const dotFill = { ...colour, early: bandText.early };
    const glyphs = readGlyphs(glyphRef.current);
    const shown = vehicles.filter(
      (v) => modes.has(v.mode) && v.stored && (route === null || v.slug === route),
    );
    const drawn = shown
      .map((v) => ({ v, status: vehicleStatus(v.delaySec, v.mode) }))
      .filter(({ status }) => bands.has(status.band));

    // Zoomed out, every dot goes on the canvas once and stays through pans. Zoomed
    // in, markers are added as vehicles come into view and never taken off until
    // the zoom drops back: clearing on each move would shut a popup the moment
    // Leaflet pans the map to fit it. Popups are built when opened, not here: a
    // zoom across a tier redraws about a thousand dots, and each popup's times
    // go through Intl, which made the redraw a visible stall.
    let drawnAs: "dots" | "dotIcons" | "icons" | null = null;
    const placed = new Set<string>();
    /** Draw the dots, or the in-view markers, for the current zoom. */
    const draw = (): void => {
      const zoom = map.getZoom();
      const tier = zoom >= ICON_ZOOM ? "icons" : zoom >= DOT_ICON_ZOOM ? "dotIcons" : "dots";
      if (tier === "dots" && drawnAs === "dots") return;
      if (tier !== drawnAs) {
        layer.clearLayers();
        placed.clear();
        drawnAs = tier;
      }
      const view = map.getBounds().pad(0.25);
      for (const { v, status } of drawn) {
        if (tier === "dots") {
          L.circleMarker([v.lat, v.lon], {
            renderer,
            radius: v.mode === "BUS" ? 4 : 6,
            weight: 1,
            color: PALETTE.surface,
            fillColor: dotFill[status.band],
            fillOpacity: 0.9,
          })
            .bindPopup(() => popupHtml(v, status.detail, operatorsRef.current))
            .addTo(layer);
          continue;
        }
        if (placed.has(v.id) || !view.contains([v.lat, v.lon])) continue;
        placed.add(v.id);
        const glyph = glyphs.get(glyphFor(v.mode, v.school).label) ?? null;
        const icon =
          tier === "icons"
            ? vehicleIcon(L, {
                ring: colour[status.band],
                glyph,
                bearing: v.bearing,
              })
            : vehicleDotIcon(L, {
                fill: dotFill[status.band],
                glyph,
                glyphFill: "#fff",
                size: v.mode === "BUS" ? 26 : 30,
              });
        L.marker([v.lat, v.lon], { icon, keyboard: false })
          .bindPopup(() => popupHtml(v, status.detail, operatorsRef.current))
          .addTo(layer);
      }
    };
    draw();
    map.on("moveend", draw);

    // Frame the vehicles once, on the core rather than every outlier (see
    // coreBounds); after that the reader's pan and zoom are kept. Every band
    // counts, so a toggle never decides where the map opens.
    // A newly picked route is framed the same way, once, on its own vehicles.
    const core = coreBounds(shown.map((v) => [v.lat, v.lon] as const));
    /** Frame the shown vehicles' core, or the region before any are shown. */
    frameRef.current = () => {
      if (core) {
        map.fitBounds(L.latLngBounds(core), {
          padding: [16, 16],
          maxZoom: NEAR_MAX_ZOOM - 2,
          animate: false,
        });
      } else {
        map.setView(AUCKLAND_CENTRE, BASE_ZOOM, { animate: false });
      }
    };
    if (core && (!framed.current || (route !== null && framedRoute.current !== route))) {
      framed.current = true;
      framedRoute.current = route;
      frameRef.current();
      m.moves.reset();
    }
    if (route === null) framedRoute.current = null;
    return () => {
      map.off("moveend", draw);
    };
  }, [vehicles, modes, bands, route, ready]);

  /**
   * Ask for the reader's position and fly to it, marking it with a dot and a
   * ring for the browser's confidence. Asked on the press, since an unprompted
   * prompt gets refused and iOS shows it only after a tap.
   *
   * Two fixes are asked for: the network one lands fast and flies the map; the
   * GPS one may be slow or never come indoors, so it only moves the dot and
   * tightens the ring. A fix less sure than the one shown is ignored.
   */
  const locate = (): void => {
    const m = mapRef.current;
    if (!m) return;
    // The button is not shown without geolocation.
    if (!("geolocation" in navigator)) return;
    setLocating(true);
    setLocateNote(null);
    const { L, map, hereLayer } = m;
    let flown = false;
    let best = Infinity;
    let pending = 2;
    let outside = false;
    const OUTSIDE_NOTE = "You look to be outside Auckland, so there is nothing nearby to show.";

    /**
     * Mark a fix, and fly to the first one inside Auckland.
     * @param pos - The browser's position.
     */
    const found = (pos: GeolocationPosition): void => {
      pending--;
      const here = L.latLng(pos.coords.latitude, pos.coords.longitude);
      if (!L.latLngBounds(AUCKLAND_BOUNDS).contains(here)) {
        outside = true;
        if (!flown && pending === 0) {
          setLocating(false);
          setLocateNote(OUTSIDE_NOTE);
        }
        return;
      }
      if (pos.coords.accuracy >= best) return;
      best = pos.coords.accuracy;
      hereLayer.clearLayers();
      // Ink, which no vehicle dot uses: the on-time blue would pass for a bus.
      const ink = cssVar("--color-at-ink") || PALETTE.ink;
      L.circle(here, {
        radius: pos.coords.accuracy,
        color: ink,
        weight: 1,
        fillOpacity: 0.08,
        interactive: false,
      }).addTo(hereLayer);
      // The dot is an HTML marker, not a circleMarker: Leaflet scales vector
      // layers as a picture through a zoom, so the flight below blew a vector
      // dot up to hundreds of pixels until it landed. A marker keeps its size.
      L.marker(here, {
        icon: L.divIcon({
          className: "",
          html: `<span aria-hidden="true" style="display:block;box-sizing:content-box;width:11px;height:11px;border:3px solid ${PALETTE.surface};border-radius:50%;background:${ink}"></span>`,
          iconSize: [17, 17],
          iconAnchor: [8.5, 8.5],
        }),
        interactive: false,
        keyboard: false,
      }).addTo(hereLayer);
      // A surer fix moves the dot, so Near me's hide follows it.
      if (flown) {
        if (hereRef.current) hereRef.current.at = here;
        return;
      }
      flown = true;
      setLocating(false);
      // The reader chose this view, so the first poll must not frame it away.
      framed.current = true;
      // Centred on the reader and wide enough for the nearest few vehicles (see
      // nearbyFrame).
      const shown = (vehiclesRef.current ?? []).filter(
        (v) => modes.has(v.mode) && (route === null || v.slug === route),
      );
      const frame = nearbyFrame(
        [here.lat, here.lng],
        pos.coords.accuracy,
        shown.map((v) => [v.lat, v.lon] as const),
      );
      // A jump, not a flight: Leaflet stretches the lines and dots as one picture
      // through a flight, and over four zoom levels 8px dots blow up into blurred
      // blobs. A jump redraws them sharp in the same frame as the basemap.
      map.fitBounds(frame, { padding: [24, 24], maxZoom: NEAR_MAX_ZOOM, animate: false });
      hereRef.current = { at: here, zoom: map.getZoom() };
      setNearHere(true);
      m.moves.markMoved();
      // Near me hides now, so focus goes to the map rather than the page.
      map.getContainer().focus();
    };

    /**
     * Say why, once both asks have failed and nothing was found.
     * @param err - The browser's error.
     */
    const failed = (err: GeolocationPositionError): void => {
      pending--;
      if (flown || pending > 0) return;
      setLocating(false);
      setLocateNote(
        outside
          ? OUTSIDE_NOTE
          : err.code === err.PERMISSION_DENIED
            ? "Location is turned off for this site. Allow it in your browser's settings to zoom to where you are."
            : "Your location could not be found. Try again in a moment.",
      );
    };

    navigator.geolocation.getCurrentPosition(found, failed, {
      enableHighAccuracy: false,
      timeout: 10_000,
      maximumAge: 300_000,
    });
    navigator.geolocation.getCurrentPosition(found, failed, {
      enableHighAccuracy: true,
      timeout: 20_000,
      maximumAge: 60_000,
    });
  };

  /** Frame the map as the page opened it, after the reader has moved it away. */
  const recentre = (): void => {
    const m = mapRef.current;
    if (!m) return;
    frameRef.current?.();
    m.moves.reset();
    // The pressed button leaves with the reset, so focus goes to the map.
    m.map.getContainer().focus({ preventScroll: true });
  };

  const staleNote = stalenessNote({ failed, lastOkAt, newestAt, nowMs: now });
  return (
    <div className={cn("relative w-full", className)}>
      <div ref={divRef} className="isolate h-full w-full bg-at-bg" />
      <MapGlyphs ref={glyphRef} />
      {/* Clear of Leaflet's attribution in the corner below. Each button shows
          only when it would change the view. On a phone they stack, so the pair
          stays one button wide beside the two-finger hint. */}
      <div className="absolute right-2.5 bottom-7 z-10 flex flex-col items-end gap-2">
        {locateNote && (
          <p
            role="status"
            className="max-w-64 border border-at-border bg-at-surface px-2 py-1 text-xs text-at-ink"
          >
            {locateNote}
          </p>
        )}
        <div className="flex flex-col items-end gap-2 sm:flex-row">
          {ready && moved && (
            <button type="button" onClick={recentre} className={MAP_BUTTON}>
              Show all
            </button>
          )}
          {canLocate && (locating || !nearHere) && (
            <button
              type="button"
              onClick={locate}
              disabled={!ready || locating}
              className={cn(MAP_BUTTON, "gap-1.5")}
            >
              <LocateArrow className="text-at-shore" />
              {locating ? "Finding you…" : "Near me"}
            </button>
          )}
        </div>
      </div>
      {/* Capped short of the buttons beside it, so on a 360px phone the hint
          wraps onto two lines instead of running under them. */}
      {twoFinger && (
        <p className="pointer-events-none absolute bottom-7 left-2 z-10 max-w-[calc(100%-8rem)] border border-at-border bg-at-surface/90 px-2 py-1 text-xs text-at-muted">
          Use two fingers to move the map
        </p>
      )}
      {staleNote && (
        <p
          role="status"
          className="absolute top-2 right-2 z-10 max-w-60 border border-at-border bg-at-surface px-2 py-1 text-xs text-at-ink"
        >
          {staleNote}
        </p>
      )}
    </div>
  );
}
