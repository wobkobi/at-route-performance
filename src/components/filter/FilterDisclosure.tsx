"use client";
// src/components/filter/FilterDisclosure.tsx
// A phone's fold for a row of filter boxes: one Filters button naming what is
// set, opening the boxes beneath it. From `sm` up the boxes always show inline
// and the button is gone, as on the Routes page.

import { ChevronDown } from "@/components/icons";
import { cn } from "@/lib/cn";
import { useId, useState, type JSX, type ReactNode } from "react";

/**
 * The filter boxes, folded behind a Filters button on a phone. The button reads
 * "Filters" at the defaults, or "Filters: Bus, 6am to 9am" with the choices
 * set, so a folded row still says what is narrowing the page. Its open state
 * survives a filter choice's navigation, since the page re-renders around it,
 * so a reader can set several boxes in a row.
 * @param props - Component props.
 * @param props.summary - The set filters in a few words, or null at the defaults.
 * @param props.className - Layout classes for the group of boxes.
 * @param props.children - The filter boxes.
 * @returns The button and the boxes.
 */
export function FilterDisclosure({
  summary,
  className,
  children,
}: {
  summary: string | null;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const groupId = useId();
  return (
    <>
      {/* Wrapped, since .chip's display sits outside Tailwind's layers and beats sm:hidden. */}
      <div className="max-w-full min-w-0 sm:hidden">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={groupId}
          className={cn("chip max-w-full gap-1.5", summary ? "chip-on" : "chip-off")}
        >
          <span className="truncate">
            Filters
            {summary && `: ${summary}`}
          </span>
          <ChevronDown className={cn("h-4 w-4 shrink-0", open && "rotate-180")} />
        </button>
      </div>
      <div
        id={groupId}
        role="group"
        aria-label="Filters"
        className={cn(
          "w-full flex-wrap items-center gap-3 sm:flex sm:w-auto",
          open ? "flex" : "hidden",
          className,
        )}
      >
        {children}
      </div>
    </>
  );
}
