// src/lib/map/reader-moved.ts
// Whether the reader has moved a map off the view the page framed for them, so
// a Re-centre button can show only when it would change something.
import type * as Leaflet from "leaflet";

/**
 * How long after the reader's last input a map move still counts as theirs. A
 * wheel step lands after the wheel's 60ms gather, a key or a zoom button at once;
 * a drag is covered for as long as the pointer is down.
 */
const INPUT_WINDOW_MS = 400;

/** The handle {@link trackReaderMoves} returns. */
export interface ReaderMoves {
  /** The view is the framed one again, after the page reframed it. */
  reset(): void;
  /** The view is off the framed one, from a move the page made for the reader. */
  markMoved(): void;
  /** Stop listening. */
  stop(): void;
}

/**
 * Report when the reader moves the map away from its framed view. A move counts
 * as the reader's only when it starts during or just after their own input on the
 * map (a press, wheel, key or double-click): the page's own framing, and moves
 * that buttons outside the map make, start with no such input and are left out.
 * A popup opened by a tap pans the map to fit, and that counts, since the reader
 * asked for it.
 * @param map - The Leaflet map.
 * @param onChange - Called with true when the view leaves the framed one, and
 *   false when {@link ReaderMoves.reset} puts it back; only on a change.
 * @param moved - Whether the view starts off the framed one.
 * @returns Controls for the page's own moves.
 */
export function trackReaderMoves(
  map: Leaflet.Map,
  onChange: (moved: boolean) => void,
  moved = false,
): ReaderMoves {
  const el = map.getContainer();
  let state = moved;
  let pressed = false;
  let lastInput = -Infinity;
  /**
   * Record the reader's state and report a change.
   * @param next - Whether the view is off the framed one.
   */
  const set = (next: boolean): void => {
    if (next === state) return;
    state = next;
    onChange(next);
  };
  /** Note an input on the map. */
  const input = (): void => {
    lastInput = performance.now();
  };
  /** Note a press, which covers a drag however long it is held. */
  const press = (): void => {
    pressed = true;
    input();
  };
  /**
   * Note a press ending, if it began on the map: a fling's glide starts within
   * the window after it. A release elsewhere (a button beside the map) is not
   * the reader's input on the map, and its button's own move must not count.
   */
  const release = (): void => {
    if (!pressed) return;
    pressed = false;
    input();
  };
  /** Count a move that starts with the reader's input. */
  const onMoveStart = (): void => {
    if (pressed || performance.now() - lastInput < INPUT_WINDOW_MS) set(true);
  };
  el.addEventListener("pointerdown", press, true);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  el.addEventListener("wheel", input, { capture: true, passive: true });
  el.addEventListener("keydown", input, true);
  el.addEventListener("dblclick", input, true);
  map.on("movestart", onMoveStart);
  return {
    /** The page has framed the view again. */
    reset: () => {
      set(false);
    },
    /** The page has moved the view off its frame for the reader. */
    markMoved: () => {
      set(true);
    },
    /** Remove every listener. */
    stop: () => {
      el.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      el.removeEventListener("wheel", input, true);
      el.removeEventListener("keydown", input, true);
      el.removeEventListener("dblclick", input, true);
      map.off("movestart", onMoveStart);
    },
  };
}
