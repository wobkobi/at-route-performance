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
import { lanePolylineClass, laneRings, type LanePolylineClass } from "@/lib/map/lane-polyline";
import { currentPositions, newestSeenAt, stalenessNote } from "@/lib/map/live-staleness";
import { nearbyFrame } from "@/lib/map/near-frame";
import { trackReaderMoves, type ReaderMoves } from "@/lib/map/reader-moved";
import { shiftPixels } from "@/lib/map/shared-roads";
import { MAP_BUTTON, bandColours, bandTextColours, cssVar, escapeHtml } from "@/lib/map/style";
import { AUCKLAND_CENTRE, MAP_POLL_MS, createBaseMap } from "@/lib/map/tiles";
import { usePopupLinkRouting, viewOf } from "@/lib/map/use-popup-links";
import {
  readGlyphs,
  vehicleDotIcon,
  vehicleIcon,
  vehiclePopupHtml,
} from "@/lib/map/vehicle-marker";
import { instantWheelZoom } from "@/lib/map/wheel";
import type { Mode } from "@/lib/mode";
import type { ReadingBand } from "@/lib/on-time";
import { operatorOf, type Operator } from "@/lib/operators";
import { routeHref } from "@/lib/page/hrefs";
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

/** The zoom the map opens at, where road paths draw at their base weight. */
const BASE_ZOOM = 11;

/**
 * From this zoom the dots become the route maps' vehicle marker: the mode's icon
 * in a delay-coloured ring, with a heading chevron. That makes them DOM markers,
 * so only the vehicles in view are drawn: at street level a screen holds a few
 * dozen, where the whole region's thousand would stall the page.
 */
const ICON_ZOOM = 15;

/**
 * From this zoom up to {@link ICON_ZOOM} the canvas dots become bigger filled
 * dots with the mode's glyph in white. They are DOM markers too, drawn as they
 * come into view; a suburb's view holds a few hundred at most, where the whole
 * region's thousand stay on the canvas as plain dots.
 */
const DOT_ICON_ZOOM = 13;

/**
 * A road path's stroke at a zoom. Rail and ferry lines are few and long, so they
 * carry more weight than the bus roads, which overlap and stay hairlines at the
 * whole-region view. Zoomed in, the roads spread apart, so every path thickens
 * by a third of its base weight per level and firms up, capped at street level;
 * zoomed out past the opening view they stay at base.
 * @param mode - The route's mode.
 * @param zoom - The map's zoom.
 * @param hover - Whether the pointer is on the path, which draws it bold.
 * @returns Stroke weight and opacity.
 */
function lineStyle(mode: Mode, zoom: number, hover = false): { weight: number; opacity: number } {
  const levels = Math.min(Math.max(zoom - BASE_ZOOM, 0), 6);
  const weight = (mode === "BUS" ? 1.5 : 2.5) * (1 + levels / 3);
  return hover ? { weight: weight + 2, opacity: 0.9 } : { weight, opacity: 0.4 + levels * 0.05 };
}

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
 * A tapped road's popup: every route drawn within reach of the tap, nearest
 * first, each with its colour, name and how many of the dots are on it, so a
 * reader can pick one route out of a shared road.
 * @param hits - The routes under the tap.
 * @param vehicles - The last poll's vehicles, or null before the first lands.
 * @returns Popup HTML.
 */
function linePopupHtml(
  hits: readonly NetworkLine[],
  vehicles: readonly LiveMapVehicle[] | null,
): string {
  const rows = hits.map((line) => {
    const running = vehicles?.filter((v) => v.slug === line.slug).length ?? 0;
    const count =
      vehicles === null ? "" : ` &middot; ${running === 0 ? "none" : running} on a trip`;
    // A square of the line's own colour, so a reader can match the row to the road.
    const swatch = `<span style="display:inline-block;width:0.6rem;height:0.6rem;margin-right:0.35rem;background:${escapeHtml(line.colour)}"></span>`;
    return (
      `${swatch}<a href="${escapeHtml(routeHref(line.slug))}"><strong>Route ${escapeHtml(line.slug)}</strong></a>` +
      (line.name ? ` ${escapeHtml(line.name)}` : "") +
      count
    );
  });
  const heading = hits.length > 1 ? `${hits.length} routes here<br>` : "";
  return heading + rows.join("<br>");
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
    // One polyline per stretch, keyed back to its route so a hover lights the
    // whole route and a tap can name it.
    const drawn: { path: Leaflet.Polyline; line: NetworkLine }[] = [];
    // The routes drawn bold, read by each path's stroke at every redraw so a zoom
    // keeps them bold, and by a move so it only restyles the ones that change.
    let lit = new Set<string>();
    /**
     * Pixels between neighbouring lanes at a zoom: a bus line's width plus a
     * pixel, so lanes stay side by side however far in the reader is.
     * @param zoom - The map's zoom.
     * @returns The spacing in pixels.
     */
    const spacingAt = (zoom: number): number => lineStyle("BUS", zoom).weight + 1;
    /**
     * Light every stretch of the given routes and put the rest back.
     * @param slugs - The routes under the pointer.
     */
    const light = (slugs: Set<string>): void => {
      const zoom = map.getZoom();
      for (const d of drawn) {
        const on = slugs.has(d.line.slug);
        if (on !== lit.has(d.line.slug)) d.path.setStyle(lineStyle(d.line.mode, zoom, on));
      }
      lit = slugs;
    };
    /**
     * Every route drawn within reach of a point, nearest first. A shared road
     * hides all but the top line from the canvas's own hit test, so each stretch
     * near the point is measured here instead.
     * @param at - The point, in layer pixels.
     * @returns The routes' slugs with their distances, nearest first.
     */
    const within = (at: Leaflet.Point): [string, number][] => {
      const reach = 6 + lineStyle("BUS", map.getZoom()).weight;
      const near = L.bounds(at.subtract([reach, reach]), at.add([reach, reach]));
      const nearest = new Map<string, number>();
      for (const d of drawn) {
        // Measured on the projected points, which already sit in their lane.
        const drawnAt = laneRings(d.path);
        if (!drawnAt?.box.intersects(near)) continue;
        const pts = drawnAt.ring;
        let best = Infinity;
        for (let i = 0; i + 1 < pts.length; i++) {
          const a = pts[i] as Leaflet.Point;
          const b = pts[i + 1] as Leaflet.Point;
          best = Math.min(best, L.LineUtil.pointToSegmentDistance(at, a, b));
        }
        if (best <= reach && best < (nearest.get(d.line.slug) ?? Infinity)) {
          nearest.set(d.line.slug, best);
        }
      }
      return [...nearest].sort((a, b) => a[1] - b[1]);
    };
    // One measure per frame however fast the pointer moves. The hover is heard on
    // the map rather than on each path: the canvas only reports the topmost path
    // under the pointer, so a path's own mouseout fired whenever the pointer
    // crossed onto a neighbour or left a hairline by a pixel, and the lit routes
    // flickered. Measuring every move against within() lights exactly the
    // routes in reach and clears them once none are.
    let frame = 0;
    /**
     * Light every route within reach of the pointer, or none.
     * @param e - The pointer over the map.
     */
    const hover = (e: Leaflet.LeafletMouseEvent): void => {
      const at = e.layerPoint;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => light(new Set(within(at).map(([slug]) => slug))));
    };
    /** Put every lit route back once the pointer leaves the map. */
    const leave = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => light(new Set()));
    };
    /**
     * Open a popup naming every route drawn within reach of a tap.
     * @param e - The tap on a line.
     */
    const pick = (e: Leaflet.LeafletMouseEvent): void => {
      const hits = within(e.layerPoint)
        .map(([slug]) => lines.find((l) => l.slug === slug))
        .filter((l): l is NetworkLine => l !== undefined);
      if (hits.length === 0) return;
      // Built on the tap, so the counts read the latest poll.
      L.popup()
        .setLatLng(e.latlng)
        .setContent(linePopupHtml(hits, vehiclesRef.current))
        .openOn(map);
    };
    // Walked from the top of the draw order down, since each path is sent to the
    // back as it lands: the list comes buses first, and they must end up lowest.
    for (const line of [...lines].reverse()) {
      if (!modes.has(line.mode)) continue;
      if (route !== null && line.slug !== route) continue;
      for (const run of line.runs) {
        const at: Leaflet.LatLng[] = [];
        for (let i = 0; i + 1 < run.path.length; i += 2) {
          const lat = run.path[i];
          const lon = run.path[i + 1];
          if (lat === undefined || lon === undefined) continue;
          at.push(L.latLng(lat, lon));
        }
        if (at.length < 2) continue;
        // A route shown alone keeps to the road's centre: its slots make room for
        // routes that are not drawn, and stepped between them at every junction.
        const slot = route === null ? run.slot : 0;
        // The left-of-travel directions do not change with zoom, so they are
        // found once here: shiftPixels at distance 1 moves each point by its own.
        let dir: [number, number][] | null = null;
        if (slot !== 0) {
          const px = at.map((ll): [number, number] => {
            const p = map.project(ll, 0);
            return [p.x, p.y];
          });
          dir = shiftPixels(px, 1).map(([x, y], i): [number, number] => {
            const [bx, by] = px[i] as [number, number];
            return [x - bx, y - by];
          });
        }
        const path = new Lane(at, {
          renderer,
          color: line.colour,
          dir,
          slot,
          /**
           * The route's stroke, bold while it is lit.
           * @param zoom - The map's zoom.
           * @returns Stroke weight and opacity.
           */
          strokeAt: (zoom) => lineStyle(line.mode, zoom, lit.has(line.slug)),
          spacingAt,
        });
        path.on("click", pick);
        path.addTo(lineLayer).bringToBack();
        drawn.push({ path, line });
      }
    }
    map.on("mousemove", hover);
    // The container's own leave, not the map's mouseout: Leaflet also fires
    // mouseout on the map whenever the pointer leaves a canvas path.
    const box = map.getContainer();
    box.addEventListener("mouseleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      map.off("mousemove", hover);
      box.removeEventListener("mouseleave", leave);
    };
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
