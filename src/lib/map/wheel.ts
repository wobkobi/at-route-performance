// src/lib/map/wheel.ts
// Wheel zoom for a map the mouse is resting on, without the scroll trap that
// Leaflet's always-on wheel zoom sets on a long page.
import type * as Leaflet from "leaflet";

/** How long after the last page-scroll wheel the map may take the wheel. */
const SCROLL_SETTLE_MS = 400;

/**
 * Make the wheel zoom land at once instead of gliding. A glide draws a canvas
 * layer as a stretched picture of itself until the zoom ends and then redraws it
 * sharp, so its lines and dots visibly trail the basemap. Leaflet also drops any
 * wheel input that arrives during a glide, so a long scroll zooms in fits. The
 * zoom buttons and flights still glide.
 *
 * Leaflet has no option for this: the wheel handler's `_performZoom` calls
 * `map.setZoomAround` with no options, so for that one call `setZoomAround` is
 * swapped for one that passes `animate: false`. The delta is gathered for a
 * little longer and taken in smaller steps than Leaflet's defaults (40ms, 60px a
 * level), since each step now lands as a jump.
 * @param map - The Leaflet map.
 */
export function instantWheelZoom(map: Leaflet.Map): void {
  map.options.wheelDebounceTime = 60;
  map.options.wheelPxPerZoomLevel = 120;
  const handler = map.scrollWheelZoom as unknown as { _performZoom: () => void };
  const perform = handler._performZoom;
  const around = map.setZoomAround.bind(map);
  /** Leaflet's wheel zoom, with its one setZoomAround call made without a glide. */
  handler._performZoom = function (this: unknown): void {
    /**
     * The map's setZoomAround, without the glide.
     * @param latlng - The point that stays put under the pointer.
     * @param zoom - The new zoom.
     * @returns The map.
     */
    map.setZoomAround = (latlng, zoom) => around(latlng, zoom, { animate: false });
    try {
      perform.call(this);
    } finally {
      // Back to the prototype's own method.
      Reflect.deleteProperty(map, "setZoomAround");
    }
  };
}

/**
 * Turn wheel zoom on while the reader's mouse is over the map, and off when it
 * leaves. It switches on only on a real mouse move with no wheel in the last
 * {@link SCROLL_SETTLE_MS}, since a page being wheel-scrolled carries the map
 * under a still pointer and would otherwise zoom it. The map must be created
 * with `scrollWheelZoom: false`.
 * @param map - The Leaflet map.
 */
export function wheelZoomOnHover(map: Leaflet.Map): void {
  const el = map.getContainer();
  let lastWheel = 0;
  /** Remember a wheel that is still scrolling the page. */
  const onWheel = (): void => {
    if (!map.scrollWheelZoom.enabled()) lastWheel = performance.now();
  };
  /**
   * Take the wheel once the mouse moves over a settled map.
   * @param e - The pointer event; touch and pen are ignored.
   */
  const onMove = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse" || map.scrollWheelZoom.enabled()) return;
    if (performance.now() - lastWheel > SCROLL_SETTLE_MS) map.scrollWheelZoom.enable();
  };
  /** Hand the wheel back to the page. */
  const onLeave = (): void => {
    map.scrollWheelZoom.disable();
  };
  el.addEventListener("wheel", onWheel, { passive: true });
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerleave", onLeave);
  map.once("unload", () => {
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerleave", onLeave);
  });
}
