// src/lib/delay-colour.ts
// Map a stop's schedule deviation to a band hue and fade strength,
// shared by the Leaflet map markers and the line-diagram nodes so the two always
// agree. Strength floors at a minimum so a near-on-time stop stays legibly
// coloured rather than washing out to grey against the light basemap. Hues are
// mixed in script from the palette (not `color-mix`) so the result is a concrete
// `rgb(...)` valid in both an SVG attribute and a Leaflet marker.

import type { DelayBand } from "@/lib/on-time";
import { delayBand } from "@/lib/on-time";
import { hexRgb, PALETTE } from "@/lib/palette";

/** Deviation in minutes at which a stop's colour reaches full strength. */
const FULL_AT_MIN = 8;

/**
 * Floor so a near-on-time stop's hue stays clearly coloured (not washed to a pale,
 * grey-looking tint against the light surface/basemap). The fade then only spans
 * `[MIN_STRENGTH, 1]`, keeping every stop legibly coloured while a more-off stop
 * still reads as stronger. At 0.85 the faintest mark of each band still clears
 * the 3:1 a graphic needs on white (late 4.40, early 3.93, on time 3.87).
 */
const MIN_STRENGTH = 0.85;

/**
 * How strongly to paint a stop's colour (0..1) by how far off schedule it ran: a
 * stop a minute off is faint, one ten-plus minutes off is full strength. Lets the
 * map and the line diagram fade a stop the same way, per minute of lateness or
 * earliness.
 * @param delaySec - Signed deviation in seconds.
 * @returns Colour strength in `[MIN_STRENGTH, 1]`.
 */
export function delayStrength(delaySec: number): number {
  const mins = Math.abs(delaySec) / 60;
  return Math.min(1, MIN_STRENGTH + (1 - MIN_STRENGTH) * (mins / FULL_AT_MIN));
}

/**
 * The on-time band token for a deviation (`late` / `early` / `ontime`), or null
 * when there is no data - the hue shared by the map markers and diagram nodes.
 * @param delaySec - Signed deviation in seconds, or null.
 * @param mode - Route mode (drives the asymmetric on-time window).
 * @returns The band token, or null.
 */
export function delayBandToken(delaySec: number | null, mode: string): DelayBand | null {
  if (delaySec == null) return null;
  const band = delayBand(delaySec, mode);
  return band === "late" ? "late" : band === "early" ? "early" : "ontime";
}

/**
 * Each band's hue as RGB, for mixing towards the surface. Early takes the strong
 * green: the brand green is 2.12:1 on white even at full strength.
 */
const HUE: Record<DelayBand, [number, number, number]> = {
  late: hexRgb(PALETTE.late),
  early: hexRgb(PALETTE["early-strong"]),
  ontime: hexRgb(PALETTE.ontime),
};
/** Page surface the hue fades towards. */
const SURFACE = hexRgb(PALETTE.surface);
/** Neutral colour for a stop with no data: muted, which holds 7.96:1 on white where the border grey is 1.37. */
const NO_DATA = `rgb(${hexRgb(PALETTE.muted).join(", ")})`;

/**
 * A faded colour for a stop: its band hue mixed towards the page surface by how
 * far off schedule it ran (more off = stronger), as a concrete `rgb(...)`. No
 * data reads as neutral muted. Shared by the diagram node ring and the map
 * markers so the two always agree.
 * @param delaySec - Signed deviation in seconds, or null.
 * @param mode - Route mode (drives the asymmetric on-time window).
 * @returns An `rgb(...)` colour string.
 */
export function delayColour(delaySec: number | null, mode: string): string {
  const token = delayBandToken(delaySec, mode);
  if (token == null) return NO_DATA;
  const t = delayStrength(delaySec as number);
  const [r, g, b] = HUE[token];
  const [sr, sg, sb] = SURFACE;
  return `rgb(${Math.round(sr + (r - sr) * t)}, ${Math.round(sg + (g - sg) * t)}, ${Math.round(sb + (b - sb) * t)})`;
}
