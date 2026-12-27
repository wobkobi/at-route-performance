"use client";

import { cn } from "@/lib/cn";
import { placeTip, readTip, TIP_ATTR, type Tip } from "@/lib/hover-tip";
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";

/** A sentence waits this long, so crossing a list of badges does not flash one after another. */
const NOTE_DELAY_MS = 250;

/** The card showing, and the element it describes. */
interface Showing {
  el: Element;
  tip: Tip;
}

/**
 * The element with a card that an event landed in.
 * @param target - The event's target.
 * @returns The nearest one, or null. An open menu's button is left out, since the card would
 *   sit over the menu.
 */
function tipElement(target: EventTarget | null): Element | null {
  const el = target instanceof Element ? target.closest(`[${TIP_ATTR}]`) : null;
  return el?.getAttribute("aria-expanded") === "true" ? null : el;
}

/**
 * The site's one hover card, mounted in the root layout. It listens on the document for any
 * element given content by `hoverTip`, so content streamed in later needs no wiring. A mouse
 * shows it on hover, a keyboard on focus, and a tap where the element is not itself a link or
 * button. Hidden from assistive tech, which already has the same words on the element.
 * @returns The card, or null with nothing to describe.
 */
export function HoverCard(): JSX.Element | null {
  const [showing, setShowing] = useState<Showing | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: Element | null = null;
    /**
     * Show an element's card, or hide the one showing.
     * @param el - The element, or null for none.
     */
    const show = (el: Element | null): void => {
      if (el === current) return;
      current = el;
      clearTimeout(timer);
      const tip = el && readTip(el.getAttribute(TIP_ATTR));
      if (!el || !tip) {
        setShowing(null);
      } else if (tip.rows?.length) {
        setShowing({ el, tip });
      } else {
        setShowing(null);
        timer = setTimeout(() => setShowing({ el, tip }), NOTE_DELAY_MS);
      }
    };
    /** Hide the card. */
    const hide = (): void => show(null);
    /**
     * Hide once the mouse leaves the page. A lifted finger also counts as leaving, straight
     * after the tap that showed the card, so touch is ignored.
     * @param e - The pointer event.
     */
    const onLeave = (e: PointerEvent): void => {
      if (e.pointerType === "mouse") hide();
    };
    /**
     * Hide when the element described loses focus. Focus leaving anything else is no concern
     * of the card, such as a button losing it to a tap on a chart.
     * @param e - The focus event.
     */
    const onBlur = (e: FocusEvent): void => {
      if (e.target === current) hide();
    };
    /**
     * Follow the mouse from one element to the next.
     * @param e - The pointer event.
     */
    const onOver = (e: PointerEvent): void => {
      if (e.pointerType === "mouse") show(tipElement(e.target));
    };
    /**
     * Show on a tap. `pointerup`, since iOS raises no click on a plain element and a scroll
     * ends in `pointercancel`. A link or button keeps the tap for itself.
     * @param e - The pointer event.
     */
    const onUp = (e: PointerEvent): void => {
      if (e.pointerType === "mouse") return;
      const el = tipElement(e.target);
      show(el?.closest("a, button") ? null : el);
    };
    /**
     * Show for an element reached by keyboard.
     * @param e - The focus event.
     */
    const onFocus = (e: FocusEvent): void => {
      const el = e.target;
      if (el instanceof Element && el.hasAttribute(TIP_ATTR) && el.matches(":focus-visible")) {
        show(tipElement(el));
      }
    };
    /**
     * Put the card away without forgetting its element, so it does not come straight back
     * while the pointer is still there.
     */
    const dismiss = (): void => {
      clearTimeout(timer);
      setShowing(null);
    };
    /**
     * Hide on a scroll, unless the keyboard put the card there: Tab scrolls the element it
     * reaches into view, so the card is placed again instead.
     */
    const onScroll = (): void => {
      if (current && current === document.activeElement && current.matches(":focus-visible")) {
        setShowing((s) => s && { ...s });
      } else {
        hide();
      }
    };
    /**
     * Dismiss on Escape.
     * @param e - The key event.
     */
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") dismiss();
    };
    /**
     * Dismiss once a click acts, since it may navigate away or open a menu.
     * @param e - The click.
     */
    const onClick = (e: MouseEvent): void => {
      if (e.target instanceof Element && e.target.closest("a, button")) dismiss();
    };
    const stop = new AbortController();
    const { signal } = stop;
    document.addEventListener("pointerover", onOver, { signal });
    document.addEventListener("pointerup", onUp, { signal });
    document.addEventListener("focusin", onFocus, { signal });
    document.addEventListener("focusout", onBlur, { signal });
    document.addEventListener("keydown", onKey, { signal });
    document.addEventListener("click", onClick, { signal });
    document.documentElement.addEventListener("pointerleave", onLeave, { signal });
    // Captured, so a list that scrolls inside the page hides it too.
    document.addEventListener("scroll", onScroll, { signal, capture: true, passive: true });
    window.addEventListener("resize", hide, { signal });
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, []);

  // Placed before paint, once the card's own size is known.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!showing || !card) return;
    const anchor = showing.el.querySelector("[data-tip-anchor]") ?? showing.el;
    const { left, top } = placeTip(
      anchor.getBoundingClientRect(),
      card.getBoundingClientRect(),
      document.documentElement.clientWidth,
    );
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }, [showing]);

  if (!showing) return null;
  const { title, rows, note } = showing.tip;
  return (
    <div
      ref={cardRef}
      aria-hidden
      className="pointer-events-none fixed top-0 left-0 z-50 w-max max-w-64 border border-at-border bg-at-surface px-3 py-2 text-xs text-at-ink shadow-lg"
    >
      {title && <p className="text-sm font-semibold">{title}</p>}
      {rows && rows.length > 0 && (
        <dl className={cn("space-y-0.5", title && "mt-1")}>
          {rows.map((r) => (
            <div key={r.label} className="flex items-baseline justify-between gap-4">
              <dt className="flex items-center gap-1.5 text-at-muted">
                {r.swatch && <span className={cn("size-2.5 shrink-0", r.swatch)} />}
                {r.label}
              </dt>
              <dd className="font-semibold tabular-nums">{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {note && (
        <p className={cn("leading-snug", (title || rows) && "mt-1 text-at-muted")}>{note}</p>
      )}
    </div>
  );
}
