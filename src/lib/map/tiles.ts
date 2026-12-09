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
 * REQUIRED" across tiles requested without `?key=`, so the key is appended when
 * set; it is restricted to the site's host in the CARTO dashboard and answers
 * 403 from any other. It is never sent from loopback, which CARTO cannot
 * allow-list, since the blank maps would read as failed pages in the smoke
 * test. With `retina` off the `{r}` placeholder is dropped so every screen gets
 * 1x tiles.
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
 * A tile layer that keeps its tiles on screen through a zoom or jump made
 * without a glide (the instant wheel zoom, Near me, reduced motion). Such a move
 * goes through the map's view reset, whose `viewprereset` event makes Leaflet's
 * tile layer throw every tile away, so the map shows bare grey until the new
 * zoom's tiles download. Without that handler the old tiles stay: the reset's
 * `viewreset` still rescales every tile level to the new zoom, as a glide does,
 * and the layer's usual pruning keeps the loaded tiles a few levels up or down
 * as stand-ins until the new ones load, then removes them.
 * @param L - The Leaflet module.
 * @returns The tile layer class.
 */
function keptTileLayerClass(
  L: typeof Leaflet,
): new (url: string, options?: Leaflet.TileLayerOptions) => Leaflet.TileLayer {
  const base = L.TileLayer.prototype;
  return L.TileLayer.extend({
    /**
     * Leaflet's tile layer events, less the reset that clears every tile.
     * @returns The map events the layer listens to.
     */
    getEvents(this: Leaflet.TileLayer) {
      const events = base.getEvents?.call(this) ?? {};
      delete events.viewprereset;
      return events;
    },
  });
}

/**
 * A Leaflet map with the site's basemap, before any view or layers. The wheel
 * zooms only on a settled mouse ({@link wheelZoomOnHover}), zoom snaps to
 * quarter steps, and {@link reducedMotion} turns animation off. Tiles send the
 * origin as referrer, since a host-restricted CARTO key fails without it.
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
  new (keptTileLayerClass(L))(
    cartoTileUrl(window.location.host, process.env.CARTO_API_KEY, retina),
    {
      maxZoom: 19,
      subdomains: TILE_SUBDOMAINS,
      attribution: "© OpenStreetMap contributors © CARTO",
      referrerPolicy: "strict-origin-when-cross-origin",
    },
  ).addTo(map);
  return map;
}
