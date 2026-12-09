// src/lib/map/style.ts
// Leaflet draws on canvas and SVG outside React, so the maps read their colours
// from the CSS tokens and write popup HTML by hand. The helpers both maps share.

import type { ReadingBand } from "@/lib/on-time";
import { PALETTE } from "@/lib/palette";

/** The buttons over a map's corner. */
export const MAP_BUTTON =
  "flex min-h-11 items-center border border-at-border bg-at-surface px-3 py-2 text-sm font-semibold text-at-ink shadow-sm hover:bg-at-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-at-shore disabled:opacity-60";

/**
 * Resolve a CSS custom property on the document root to its concrete value,
 * since canvas and SVG marks take a colour value rather than a class.
 * @param name - Custom property name, e.g. "--color-at-late".
 * @returns The trimmed computed value, or "" when the property is unset.
 */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Escape HTML special characters in feed strings before they go into popup HTML.
 * @param s - Raw string from external data.
 * @returns HTML-safe string.
 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * A live vehicle's mark colour for each reading band. Dots and rings are filled
 * marks, so early takes the bright green the site's other filled marks use (the
 * darker green is for text and thin lines); no reading stays muted so it never
 * reads as on time. The palette backs each token for a page whose stylesheet has
 * not applied.
 * @returns Colour per band.
 */
export function bandColours(): Record<ReadingBand, string> {
  return {
    late: cssVar("--color-at-late") || PALETTE.late,
    early: cssVar("--color-at-early") || PALETTE.early,
    ontime: cssVar("--color-at-ontime") || PALETTE.ontime,
    none: cssVar("--color-at-muted") || PALETTE.muted,
  };
}

/**
 * A reading band's colour for text, or for a fill that carries a white glyph.
 * The same as {@link bandColours} but for early, whose bright green is too pale
 * for either and takes the darker green the site's early text uses.
 * @returns Colour per band.
 */
export function bandTextColours(): Record<ReadingBand, string> {
  return {
    ...bandColours(),
    early: cssVar("--color-at-early-strong") || PALETTE["early-strong"],
  };
}
