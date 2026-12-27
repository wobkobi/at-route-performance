// src/lib/hover-tip.ts
// The content of a hover card, carried on the element it describes as one data attribute.
// A server-rendered chart can then have a card per column with no client code of its own:
// the layout's single HoverCard reads whichever element the pointer is on.

/** One figure on a card. */
export interface TipRow {
  label: string;
  value: string;
  /** Background class of the colour chip that ties the figure to its mark on a chart. */
  swatch?: string;
}

/** What a hover card shows. */
export interface Tip {
  /** What the figures are for, such as "8pm". */
  title?: string;
  rows?: TipRow[];
  /** A sentence under the figures, or the whole card for a label's explanation. */
  note?: string;
}

/** The attribute a card's content is carried on. */
export const TIP_ATTR = "data-tip";

/** Marks the part of an element its card sits over, such as the bar inside a full-height column. */
export const TIP_ANCHOR = { "data-tip-anchor": "" } as const;

/**
 * The props that give an element a hover card. The card is an extra for a pointer, so what it
 * says must also be on the page or in the element's accessible name.
 * @param tip - The card, a plain sentence, or undefined for none.
 * @returns Props to spread on the element; empty without a tip.
 */
export function hoverTip(tip: Tip | string | undefined): { [TIP_ATTR]?: string } {
  if (!tip) return {};
  return { [TIP_ATTR]: JSON.stringify(typeof tip === "string" ? { note: tip } : tip) };
}

/**
 * Read a card back off its attribute.
 * @param raw - The attribute's value, or null when absent.
 * @returns The card, or null when there is nothing to show.
 */
export function readTip(raw: string | null): Tip | null {
  if (!raw) return null;
  try {
    const tip = JSON.parse(raw) as Tip;
    return tip.title || tip.note || tip.rows?.length ? tip : null;
  } catch {
    return null;
  }
}

/** Gap between a card and what it describes, and the least it keeps from the screen's edge. */
const GAP_PX = 8;

/**
 * Where a card goes: centred over its anchor, moved in from the screen's sides, and under the
 * anchor when there is no room above.
 * @param anchor - The anchor's box on the screen.
 * @param anchor.left - Its left edge.
 * @param anchor.top - Its top edge.
 * @param anchor.bottom - Its bottom edge.
 * @param anchor.width - Its width.
 * @param card - The card's size.
 * @param card.width - Its width.
 * @param card.height - Its height.
 * @param screenWidth - The viewport's width.
 * @returns The card's top left corner, in px.
 */
export function placeTip(
  anchor: { left: number; top: number; bottom: number; width: number },
  card: { width: number; height: number },
  screenWidth: number,
): { left: number; top: number } {
  const centred = anchor.left + anchor.width / 2 - card.width / 2;
  const above = anchor.top - card.height - GAP_PX;
  return {
    left: Math.max(GAP_PX, Math.min(centred, screenWidth - card.width - GAP_PX)),
    top: above >= GAP_PX ? above : anchor.bottom + GAP_PX,
  };
}
