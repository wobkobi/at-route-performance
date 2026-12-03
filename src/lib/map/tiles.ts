// src/lib/map/tiles.ts
// The basemap: its tile URL, with the CARTO key only where the key is allowed,
// and the map both live maps start from.

import { wheelZoomOnHover } from "@/lib/map/wheel";
import type * as Leaflet from "leaflet";

/** CARTO Positron raster tiles, without a key. */
const CARTO_TILES = "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png";

/** The tile subdomains Leaflet spreads requests across, the `{s}` above. */
const TILE_SUBDOMAINS = "abcd";

/** Every host a tile can come from, for the map wrappers to preconnect to before Leaflet loads. */
export const TILE_ORIGINS = [...TILE_SUBDOMAINS].map((s) => `https://${s}.basemaps.cartocdn.com`);

/**
 * Below this width a map takes 1x tiles even on a high-density screen: a phone's
 * map is small enough that the sharper `@2x` tiles (about four times the bytes)
 * buy little, and it is the reader most likely to be on mobile data.
 */
const NARROW_QUERY = "(max-width: 639px)";

// Loopback hosts, optionally with a port. CARTO restricts a key to real
// hostnames, so these can never be allow-listed and a key sent from one only
// collects 403s.
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * The CARTO tile URL for a page served from `host`. CARTO stamps "API KEY
 * REQUIRED" across every tile requested without `?key=`, so the key (free, from
 * carto.com/basemaps/apikey) is appended when set; it ships to the browser in
 * each tile URL, so it is restricted to the site's host in the CARTO dashboard.
 * A restricted key answers 403 - a blank map - from any other host.
 *
 * The key goes out from anywhere it could plausibly be accepted, but never from
 * loopback, which CARTO cannot allow-list. Without that guard a local
 * `next start` with the key set renders every map blank, and the smoke test
 * reads those 403s as eight failed pages.
 *
 * Leaflet fills `{r}` with `@2x` on any high-density screen; with `retina`
 * off the placeholder is dropped, so every screen gets the 1x tiles.
 * @param host - The page's host (`window.location.host`).
 * @param key - The CARTO key, when set.
 * @param retina - Whether a high-density screen may take `@2x` tiles.
 * @returns The Leaflet tile URL template.
 */
export function cartoTileUrl(host: string, key: string | undefined, retina = true): string {
  const tiles = retina ? CARTO_TILES : CARTO_TILES.replace("{r}", "");
  if (!key || LOOPBACK_HOST.test(host)) return tiles;
  return `${tiles}?key=${encodeURIComponent(key)}`;
}

/** Central Auckland, for a map's view before it has anything to frame. */
export const AUCKLAND_CENTRE: [number, number] = [-36.8485, 174.7633];

/** How often a live map refreshes its vehicles while the tab is visible; the server caches the feed for as long. */
export const MAP_POLL_MS = 120_000;

/**
 * Whether the reader has asked for reduced motion, for a map move made in script.
 * @returns True when the reduced-motion media query matches.
 */
export function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A Leaflet map with the site's basemap, before any view or layers. The wheel
 * zooms only on a settled mouse (see {@link wheelZoomOnHover}); one-finger drag
 * stays on for touch, since every page caps its map below the screen's height, so
 * a swipe above or below it still scrolls the page. Zoom snaps to quarter steps,
 * so a fitted frame fills its box rather than rounding down a whole level. With
 * reduced motion on ({@link reducedMotion}), zooms jump rather than ease, tiles
 * and markers appear without fading, and a flung pan stops where it is let go.
 *
 * The site-wide Referrer-Policy is same-origin, which strips the Referer from
 * tile requests and fails a host-restricted CARTO key, so the tile layer sends
 * the origin only (no page path). A narrow screen takes 1x tiles (see
 * {@link cartoTileUrl}).
 *
 * Leaflet makes the container focusable for its arrow-key panning but gives it
 * no name, so it becomes a named region here: `label` when given, else the
 * nearest `data-map-label` above it (set by a wrapper that does not own the
 * container), else plain "Map".
 * @param L - The Leaflet module, loaded by the caller on the client.
 * @param el - The map's container element.
 * @param label - The map's accessible name, when the caller knows it.
 * @returns The map.
 */
export function createBaseMap(L: typeof Leaflet, el: HTMLElement, label?: string): Leaflet.Map {
  el.setAttribute("role", "region");
  el.setAttribute("aria-roledescription", "map");
  el.setAttribute(
    "aria-label",
    label ?? el.closest("[data-map-label]")?.getAttribute("data-map-label") ?? "Map",
  );
  const still = reducedMotion();
  const map = L.map(el, {
    scrollWheelZoom: false,
    zoomSnap: 0.25,
    zoomAnimation: !still,
    fadeAnimation: !still,
    markerZoomAnimation: !still,
    inertia: !still,
  });
  wheelZoomOnHover(map);
  const retina = !window.matchMedia(NARROW_QUERY).matches;
  L.tileLayer(cartoTileUrl(window.location.host, process.env.CARTO_API_KEY, retina), {
    maxZoom: 19,
    subdomains: TILE_SUBDOMAINS,
    attribution: "© OpenStreetMap contributors © CARTO",
    referrerPolicy: "strict-origin-when-cross-origin",
  }).addTo(map);
  return map;
}
