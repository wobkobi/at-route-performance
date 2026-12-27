"use client";

import { useEffect, useRef, type JSX, type ReactNode } from "react";

/** How far down the screen the bar reaches, read by the scroll margin in globals.css. */
const CLEAR_VAR = "--sticky-clear";

/**
 * A page's row of day and filter controls, held under the site header while the page scrolls.
 * It sticks only inside its parent, so it must be a direct child of `main`. Not on a phone, whose
 * header does not stick either, nor on a short screen, where the two would cover the page.
 * @param props - Component props.
 * @param props.children - The controls.
 * @returns The row.
 */
export function StickyBar({ children }: { children: ReactNode }): JSX.Element {
  const barRef = useRef<HTMLDivElement | null>(null);

  // Measured, since the header is one to three rows deep by screen width and pointer.
  useEffect(() => {
    const bar = barRef.current;
    const header = document.querySelector("body > header");
    if (!bar || !header) return;
    const root = document.documentElement;
    /** Place the bar, and tell globals.css how far down it reaches. */
    const place = (): void => {
      const height = header.getBoundingClientRect().height;
      // A pixel under the header, so its rule covers the bar's own.
      bar.style.top = `${height - 1}px`;
      const sticks = getComputedStyle(bar).position === "sticky";
      root.style.setProperty(CLEAR_VAR, sticks ? `${height + bar.offsetHeight + 8}px` : "0px");
    };
    const observer = new ResizeObserver(place);
    observer.observe(header);
    observer.observe(bar);
    // A change of height alone resizes neither, but can turn sticking on or off.
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      root.style.removeProperty(CLEAR_VAR);
    };
  }, []);

  return (
    <div
      ref={barRef}
      // Under the header (z-40), so Search opens over it; above it while one of its own menus
      // is open, whose backdrop has to cover the header too. The side shadows hide the striped
      // rows, which run 8px wider than the page column.
      className="flex flex-wrap items-center gap-x-6 gap-y-3 border-y border-at-border bg-at-surface py-3 shadow-[-8px_0_0_var(--color-at-surface),8px_0_0_var(--color-at-surface)] sm:[@media(min-height:40rem)]:sticky sm:[@media(min-height:40rem)]:z-30 sm:[@media(min-height:40rem)]:has-data-popover-panel:z-50"
    >
      {children}
    </div>
  );
}
