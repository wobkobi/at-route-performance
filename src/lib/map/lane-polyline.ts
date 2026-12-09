// src/lib/map/lane-polyline.ts
// A road path that keeps its own lane and stroke for the map's zoom, set inside
// Leaflet's projection so a zoom redraws it in place in one pass.
import type * as Leaflet from "leaflet";

/** A stroke for a zoom. */
export interface LaneStroke {
  weight: number;
  opacity: number;
}

/** How a lane polyline sits on its road and draws at each zoom. */
export interface LaneOptions extends Leaflet.PolylineOptions {
  /**
   * The unit direction to the left of travel at each point, or null for a path
   * drawn on the road's centre.
   */
  dir: readonly (readonly [number, number])[] | null;
  /** Lanes off the road's centre, signed: positive is to the left of travel. */
  slot: number;
  /** The stroke at a zoom, read at every projection. */
  strokeAt: (zoom: number) => LaneStroke;
  /** Pixels between neighbouring lanes at a zoom. */
  spacingAt: (zoom: number) => number;
}

/**
 * The Leaflet internals the lane override reads and writes. Leaflet 1.9 is
 * frozen, so these stay put; {@link laneRings} reads them for hit tests.
 */
interface PolylineInternals {
  _map: Leaflet.Map;
  _rings: Leaflet.Point[][];
  _rawPxBounds?: Leaflet.Bounds;
  _pxBounds?: Leaflet.Bounds;
  _updateBounds(): void;
  options: LaneOptions;
}

/** A polyline constructor that takes {@link LaneOptions}. */
export type LanePolylineClass = new (
  latlngs: Leaflet.LatLngExpression[],
  options: LaneOptions,
) => Leaflet.Polyline;

/**
 * A Polyline whose `_project` (run by the renderer on every zoom and move, just
 * before it draws) sets the stroke for the zoom and then moves each projected
 * point sideways into its lane, in screen pixels. Setting both there means a
 * zoom draws every path once, already in its lane and at its width: re-laying
 * them after the zoom drew them twice, and the second pass showed as the lines
 * jumping after the map had settled.
 * @param L - The Leaflet module, loaded by the caller on the client.
 * @returns The polyline class.
 */
export function lanePolylineClass(L: typeof Leaflet): LanePolylineClass {
  const base = L.Polyline.prototype as unknown as { _project(): void };
  return L.Polyline.extend({
    /** Project as Leaflet does, then set the stroke and move the points into the lane. */
    _project(this: PolylineInternals): void {
      const zoom = this._map.getZoom();
      // Before the base projection: its click tolerance reads the weight.
      Object.assign(this.options, this.options.strokeAt(zoom));
      base._project.call(this);
      const { dir, slot } = this.options;
      const ring = this._rings[0];
      if (dir === null || slot === 0 || !ring) return;
      const off = slot * this.options.spacingAt(zoom);
      const bounds = new L.Bounds([]);
      ring.forEach((p, i) => {
        const d = dir[i];
        if (d) {
          p.x += d[0] * off;
          p.y += d[1] * off;
        }
        bounds.extend(p);
      });
      if (!bounds.isValid()) return;
      this._rawPxBounds = bounds;
      this._updateBounds();
    },
  });
}

/**
 * A drawn lane polyline's points in layer pixels, already in their lane, and
 * the box around them padded by the hit tolerance. Null before it is projected.
 * @param path - A polyline made by {@link lanePolylineClass}.
 * @returns The points and box, or null.
 */
export function laneRings(
  path: Leaflet.Polyline,
): { ring: readonly Leaflet.Point[]; box: Leaflet.Bounds } | null {
  const p = path as unknown as PolylineInternals;
  const ring = p._rings?.[0];
  if (!ring || !p._pxBounds) return null;
  return { ring, box: p._pxBounds };
}
