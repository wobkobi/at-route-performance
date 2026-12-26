// src/lib/map/road-layer.ts
// The routes' road paths as the live map and a stop's own map draw them: each in
// its own colour and lane, lit under the pointer, and listing every route on the
// road when tapped. One module so a road behaves the same on both.

import type { LiveMapVehicle } from "@/lib/live-routes";
import { laneRings, type LanePolylineClass, type LaneStroke } from "@/lib/map/lane-polyline";
import { roadHits, type RoadStretch } from "@/lib/map/road-hits";
import {
  ROAD_POPUP_FRAME_PX,
  ROAD_POPUP_GAP_PX,
  ROAD_POPUP_LEFT_PX,
  ROAD_POPUP_ROW_PX,
  roadPopupLayout,
  type RoadPopupLayout,
} from "@/lib/map/road-popup";
import { shiftPixels } from "@/lib/map/shared-roads";
import { escapeHtml } from "@/lib/map/style";
import type { Mode } from "@/lib/mode";
import { routeHref } from "@/lib/page/hrefs";
import type { NetworkLine } from "@/types/api";
import type * as Leaflet from "leaflet";

/** The live map's opening zoom, a view of the whole region. */
export const BASE_ZOOM = 11;

/**
 * How far apart two routes' lines may be drawn and still be one road to a tap,
 * in metres: AT traces some routes a carriageway off the rest, and most parallel
 * streets are 80 m apart or more.
 */
const ROAD_DRIFT_M = 30;

/** The most {@link ROAD_DRIFT_M} may come to on screen, so a tap close in stays precise. */
const ROAD_DRIFT_MAX_PX = 40;

/**
 * A road path's stroke at a zoom. Rail and ferry lines are few and long, so they
 * carry more weight than the bus roads, which overlap and stay hairlines at the
 * whole-region view. Zoomed in, the roads spread apart, so every path gains a
 * quarter pixel per level and firms up, capped at street level (3px for a bus,
 * 4px for rail and ferry) so the streets and vehicles stay readable; zoomed out
 * past the opening view they stay at base.
 * @param mode - The route's mode.
 * @param zoom - The map's zoom.
 * @param hover - Whether the pointer is on the path, which draws it bold.
 * @returns Stroke weight and opacity.
 */
function lineStyle(mode: Mode, zoom: number, hover = false): LaneStroke {
  const levels = Math.min(Math.max(zoom - BASE_ZOOM, 0), 6);
  const weight = (mode === "BUS" ? 1.5 : 2.5) + levels / 4;
  return hover ? { weight: weight + 2, opacity: 0.9 } : { weight, opacity: 0.4 + levels * 0.05 };
}

/**
 * Pixels between neighbouring lanes at a zoom: a bus line's width plus a pixel,
 * so lanes stay side by side however far in the reader is.
 * @param zoom - The map's zoom.
 * @returns The spacing in pixels.
 */
function spacingAt(zoom: number): number {
  return lineStyle("BUS", zoom).weight + 1;
}

/**
 * A tapped road's popup: every route drawn within reach of the tap, nearest
 * first, each with its colour, name and how many vehicles are on it, so a
 * reader can pick one route out of a shared road. A long list runs into columns
 * so all of it shows at once; only a single column has the width for full names.
 * @param hits - The routes under the tap.
 * @param vehicles - The last poll's vehicles, or null when there are none to count.
 * @param layout - How the rows are laid out on this map.
 * @returns Popup HTML.
 */
export function linePopupHtml(
  hits: readonly NetworkLine[],
  vehicles: readonly Pick<LiveMapVehicle, "slug">[] | null,
  layout: RoadPopupLayout,
): string {
  const { compact } = layout;
  const rows = hits.map((line) => {
    const running = vehicles?.filter((v) => v.slug === line.slug).length ?? 0;
    const count =
      vehicles === null
        ? ""
        : ` &middot; ${running === 0 ? "none" : running}${compact ? "" : " on a trip"}`;
    // A square of the line's own colour, so a reader can match the row to the road.
    const swatch = `<span style="display:inline-block;width:0.6rem;height:0.6rem;margin-right:0.35rem;background:${escapeHtml(line.colour)}"></span>`;
    return (
      `<div>${swatch}<a href="${escapeHtml(routeHref(line.slug))}"><strong>${compact ? "" : "Route "}${escapeHtml(line.slug)}</strong></a>` +
      (line.name && layout.columns === 1 ? ` ${escapeHtml(line.name)}` : "") +
      `${count}</div>`
    );
  });
  // The short rows drop "on a trip", so the heading says what their numbers count.
  const counted = compact && vehicles !== null ? ", with vehicles on a trip" : "";
  const heading = hits.length > 1 ? `<div>${hits.length} routes here${counted}</div>` : "";
  // One column may wrap a long name; side by side, the rows must keep to their columns.
  const grid =
    layout.columns > 1
      ? `display:grid;grid-auto-flow:column;grid-template-rows:repeat(${layout.rows},auto);column-gap:${ROAD_POPUP_GAP_PX}px;white-space:nowrap;`
      : "";
  return `${heading}<div style="${grid}line-height:${ROAD_POPUP_ROW_PX}px">${rows.join("")}</div>`;
}

/**
 * A stretch's flat wire path as points.
 * @param path - `[lat, lon, lat, lon, ...]`.
 * @returns The points, as `[lat, lon]`.
 */
export function pathPoints(path: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < path.length; i += 2) {
    const lat = path[i];
    const lon = path[i + 1];
    if (lat !== undefined && lon !== undefined) out.push([lat, lon]);
  }
  return out;
}

/** What {@link drawRoads} draws and where. */
export interface RoadLayerOptions {
  L: typeof Leaflet;
  map: Leaflet.Map;
  /** The group the paths go in, cleared first. */
  layer: Leaflet.LayerGroup;
  /** The canvas the paths are drawn on; it must be the topmost one under the pointer. */
  renderer: Leaflet.Canvas;
  Lane: LanePolylineClass;
  /** The routes to draw, bottom of the draw order first. */
  lines: readonly NetworkLine[];
  /**
   * Draw every path on its road's centre, for a route shown alone: its slots
   * make room for routes that are not drawn, and would step at every junction.
   */
  centred?: boolean;
  /** Draw the paths solid, so routes stacked on one road come out no darker than one alone. */
  opaque?: boolean;
  /** The vehicles a tapped road's popup counts, read as it opens; null shows no counts. */
  vehicles: () => readonly Pick<LiveMapVehicle, "slug">[] | null;
}

/**
 * Draw routes' road paths, light the ones under the pointer, and list every
 * route on a road when it is tapped.
 * @param o - The map, the canvas and the routes.
 * @returns A function that stops listening to the pointer; the paths stay until redrawn.
 */
export function drawRoads(o: RoadLayerOptions): () => void {
  const { L, map, layer, renderer, Lane, lines, centred = false, opaque = false, vehicles } = o;
  layer.clearLayers();
  // One polyline per stretch, keyed back to its route so a hover lights the
  // whole route and a tap can name it.
  const drawn: { path: Leaflet.Polyline; line: NetworkLine; slot: number }[] = [];
  let widestSlot = 0;
  // The routes drawn bold, read by each path's stroke at every redraw so a zoom
  // keeps them bold, and by a move so it only restyles the ones that change.
  let lit = new Set<string>();
  /**
   * A route's stroke, bold while it is lit.
   * @param line - The route.
   * @param zoom - The map's zoom.
   * @param on - Whether the route is lit.
   * @returns Stroke weight and opacity.
   */
  const strokeOf = (line: NetworkLine, zoom: number, on: boolean): LaneStroke => {
    const stroke = lineStyle(line.mode, zoom, on);
    return opaque ? { ...stroke, opacity: 1 } : stroke;
  };
  /**
   * Light every stretch of the given routes and put the rest back.
   * @param slugs - The routes under the pointer.
   */
  const light = (slugs: Set<string>): void => {
    const zoom = map.getZoom();
    for (const d of drawn) {
      const on = slugs.has(d.line.slug);
      if (on !== lit.has(d.line.slug)) d.path.setStyle(strokeOf(d.line, zoom, on));
    }
    lit = slugs;
  };
  /**
   * Every route on the road at a point, nearest first. A shared road hides all
   * but the top line from the canvas's own hit test, so each stretch near the
   * point is measured here instead (see {@link roadHits}).
   * @param at - The point, in layer pixels.
   * @returns The routes' slugs, nearest first.
   */
  const within = (at: Leaflet.Point): string[] => {
    const zoom = map.getZoom();
    const centre = map.getCenter();
    // Pixels per metre here, from two points a pixel apart on the map.
    const beside = map.unproject(map.project(centre, zoom).add([1, 0]), zoom);
    const drift = Math.min(ROAD_DRIFT_M / map.distance(centre, beside), ROAD_DRIFT_MAX_PX);
    const tap = 6 + lineStyle("BUS", zoom).weight;
    const lane = spacingAt(zoom);
    const far = tap + drift + lane * widestSlot * 2;
    const near = L.bounds(at.subtract([far, far]), at.add([far, far]));
    const stretches: RoadStretch[] = [];
    for (const d of drawn) {
      // Measured on the projected points, which already sit in their lane.
      const drawnAt = laneRings(d.path);
      if (!drawnAt?.box.intersects(near)) continue;
      stretches.push({ slug: d.line.slug, slot: d.slot, points: drawnAt.ring });
    }
    return roadHits(stretches, at, { tap, lane, drift });
  };
  // One measure per frame however fast the pointer moves. The hover is heard on
  // the map rather than on each path, since the canvas only reports the topmost
  // path: a path's own mouseout would fire on crossing to a neighbour, and the
  // lit routes would flicker.
  let frame = 0;
  /**
   * Light every route within reach of the pointer, or none.
   * @param e - The pointer over the map.
   */
  const hover = (e: Leaflet.LeafletMouseEvent): void => {
    const at = e.layerPoint;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => light(new Set(within(at))));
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
      .map((slug) => lines.find((l) => l.slug === slug))
      .filter((l): l is NetworkLine => l !== undefined);
    if (hits.length === 0) return;
    // Built on the tap, so the counts read the latest poll.
    const size = map.getSize();
    const layout = roadPopupLayout(hits.length, size.x, size.y);
    L.popup({
      maxWidth: size.x - ROAD_POPUP_FRAME_PX,
      autoPanPaddingTopLeft: [ROAD_POPUP_LEFT_PX, 5],
    })
      .setLatLng(e.latlng)
      .setContent(linePopupHtml(hits, vehicles(), layout))
      .openOn(map);
  };
  // Walked from the top of the draw order down, since each path is sent to the
  // back as it lands: the list comes buses first, and they must end up lowest.
  for (const line of [...lines].reverse()) {
    for (const run of line.runs) {
      const at = pathPoints(run.path).map(([lat, lon]) => L.latLng(lat, lon));
      if (at.length < 2) continue;
      const slot = centred ? 0 : run.slot;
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
        strokeAt: (zoom) => strokeOf(line, zoom, lit.has(line.slug)),
        spacingAt,
      });
      path.on("click", pick);
      path.addTo(layer).bringToBack();
      drawn.push({ path, line, slot });
      widestSlot = Math.max(widestSlot, Math.abs(slot));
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
}
