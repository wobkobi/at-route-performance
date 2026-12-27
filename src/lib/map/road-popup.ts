/** How a tapped road's list of routes is laid out so all of it shows without scrolling. */
export interface RoadPopupLayout {
  /** Routes down each column. */
  rows: number;
  columns: number;
  /** Whether each row is cut to the route number and its count, to fit more columns. */
  compact: boolean;
}

/** One row's height in pixels, which the popup's markup sets as its line height. */
export const ROAD_POPUP_ROW_PX = 18;

/** The gap between columns in pixels. */
export const ROAD_POPUP_GAP_PX = 14;

/** Space kept at the map's left edge, so the zoom buttons never sit over the list. */
export const ROAD_POPUP_LEFT_PX = 50;

/**
 * Height the popup needs besides its rows: its heading, margins, tip, the gap to
 * the map's edge and a line spare for a name that wraps.
 */
const FRAME_HEIGHT_PX = 108;

/** Width the popup needs besides its columns: its margins, the zoom buttons and the far edge's gap. */
export const ROAD_POPUP_FRAME_PX = ROAD_POPUP_LEFT_PX + 55;

/** Widest a "Route 97R - none on a trip" row runs, gap included. */
const FULL_COLUMN_PX = 175;

/** Widest a "97R - none" row runs, gap included. */
const COMPACT_COLUMN_PX = 90;

/**
 * Lay a road's routes out in as few columns as the map's height allows, cutting
 * the rows short only when full ones would run wider than the map. A list too
 * long even for that keeps the widest layout and runs taller than the map.
 * @param count - How many routes are listed.
 * @param width - The map's width in pixels.
 * @param height - The map's height in pixels.
 * @returns The layout.
 */
export function roadPopupLayout(count: number, width: number, height: number): RoadPopupLayout {
  const fits = Math.max(1, Math.floor((height - FRAME_HEIGHT_PX) / ROAD_POPUP_ROW_PX));
  const wanted = Math.max(1, Math.ceil(count / fits));
  const room = width - ROAD_POPUP_FRAME_PX;
  const compact = wanted > 1 && wanted * FULL_COLUMN_PX > room;
  const columns = compact
    ? Math.min(wanted, Math.max(1, Math.floor(room / COMPACT_COLUMN_PX)))
    : wanted;
  return { rows: Math.max(1, Math.ceil(count / columns)), columns, compact };
}
