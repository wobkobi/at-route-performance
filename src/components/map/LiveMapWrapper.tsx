"use client";
// src/components/map/LiveMapWrapper.tsx
// Client wrapper that lazy-loads the live network map with a placeholder of the
// same height, as StopMapWrapper does for the route maps, and holds the toggles
// above it for which dots and lines the map draws.

import { ChipGroup, ChipToggle } from "@/components/Chip";
import { cn } from "@/lib/cn";
import { TILE_ORIGINS } from "@/lib/map/tiles";
import { MODES, type Mode } from "@/lib/mode";
import type { ReadingBand } from "@/lib/on-time";
import dynamic from "next/dynamic";
import { useId, useState, type JSX } from "react";
import { preconnect } from "react-dom";

/**
 * Placeholder while the Leaflet chunk loads; fills the wrapper's height.
 * @returns A pulsing box.
 */
function MapPlaceholder(): JSX.Element {
  return (
    <div
      role="status"
      aria-label="Loading the live map"
      className="h-full w-full animate-pulse bg-at-bg motion-reduce:animate-none"
    />
  );
}

// ssr: false defers the Leaflet chunk to the client.
const LiveMap = dynamic(() => import("@/components/map/LiveMap"), {
  ssr: false,
  loading: MapPlaceholder,
});

/**
 * The dot toggles, in the order the key reads, each with its dot's colour. Early
 * takes the strong green, since the brand green is 2.12:1 on the white chip.
 */
const DOT_TOGGLES: ReadonlyArray<{ band: ReadingBand; label: string; dot: string }> = [
  { band: "ontime", label: "On time", dot: "bg-at-ontime" },
  { band: "late", label: "Late", dot: "bg-at-late" },
  { band: "early", label: "Early", dot: "bg-at-early-strong" },
  { band: "none", label: "No reading", dot: "bg-at-muted" },
];

/**
 * A layer toggle's classes: outlined in ink while its layer is on the map, and
 * struck through while it is off, so an off chip reads as "hidden", not "not chosen".
 */
const TOGGLE_ON = "border-at-ink bg-at-surface text-at-ink";
const TOGGLE_OFF =
  "border-at-border bg-at-surface text-at-muted line-through decoration-at-muted hover:border-at-shore";

/** The props every layer toggle shares. */
const TOGGLE = {
  activeClass: TOGGLE_ON,
  offClass: TOGGLE_OFF,
  // Kept whole, since a phone scrolls the row rather than wrapping or squeezing it.
  className: "shrink-0 gap-1.5 border whitespace-nowrap",
};

/**
 * A set with one value added, or taken out if it was in.
 * @param set - The set.
 * @param value - The value to flip.
 * @returns A new set.
 */
function flip<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

/**
 * The live map, sized by its wrapper so the placeholder and the map match, with
 * a row of toggles above it. The toggles double as the dots' colour key: each
 * shows or hides one delay band's dots, so the late vehicles can be picked out
 * of a peak's thousand, and a last one hides the route lines altogether. They
 * are view settings for this visit, not filters, so they stay out of the URL.
 * Which vehicle types show is the page's own mode filter, which narrows the
 * dots, the route lines and the table together. The route box narrows the map
 * to one route's dots and line and frames them; it matches a route number
 * exactly, ignoring case, so "1" does not light route 11.
 *
 * "All vehicles" is the master switch: with every band on it hides every dot,
 * otherwise it turns every band on. Vehicles on a trip with no history stored
 * (every MEX trip, say) never draw, since the pages they link to are empty; a
 * trip's vehicle shows once its first arrival lands.
 * @param props - Component props.
 * @param props.mode - The page's mode filter, or null for every mode.
 * @param props.initialRoute - A route number to narrow to, from the page's `route` param; a
 *   change to the param re-seeds the route box.
 * @param props.routeOptions - The routes the box suggests as the reader types, each with
 *   the label shown beside its number.
 * @param props.className - Height classes for the map's box.
 * @returns The toggles and the sized map.
 */
export default function LiveMapWrapper({
  mode,
  initialRoute = null,
  routeOptions = [],
  className,
}: {
  mode: Mode | null;
  initialRoute?: string | null;
  routeOptions?: readonly { slug: string; label: string }[];
  className?: string;
}): JSX.Element {
  const routeId = useId();
  const listId = useId();
  const [routeText, setRouteText] = useState(initialRoute ?? "");
  // A link that changes the page's `route` param (the table's Map buttons)
  // re-renders this wrapper in place rather than remounting it, so the box is
  // re-seeded here, during render, whenever the param itself changes.
  const [seededRoute, setSeededRoute] = useState(initialRoute);
  if (seededRoute !== initialRoute) {
    setSeededRoute(initialRoute);
    setRouteText(initialRoute ?? "");
  }
  const route = routeText.trim().toUpperCase() || null;
  const [bands, setBands] = useState<ReadonlySet<ReadingBand>>(
    () => new Set(DOT_TOGGLES.map((t) => t.band)),
  );
  const [lines, setLines] = useState(true);
  const everything = bands.size === DOT_TOGGLES.length;
  const modes: ReadonlySet<Mode> = new Set(mode ? [mode] : MODES);
  // Open the tile hosts' connections while the Leaflet chunk is still loading.
  for (const origin of TILE_ORIGINS) preconnect(origin);

  /**
   * Show or hide one band's dots.
   * @param band - The band.
   */
  const toggle = (band: ReadingBand): void => {
    setBands((prev) => flip(prev, band));
  };

  /** Turn every band on, or with all of them on, hide every dot. */
  const toggleAll = (): void => {
    setBands(everything ? new Set() : new Set(DOT_TOGGLES.map((t) => t.band)));
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <label htmlFor={routeId} className="text-sm font-semibold text-at-ink">
          Route
        </label>
        <input
          id={routeId}
          type="search"
          value={routeText}
          onChange={(e) => setRouteText(e.target.value)}
          placeholder="All routes"
          list={listId}
          autoComplete="off"
          spellCheck={false}
          maxLength={10}
          className="min-h-11 w-32 border border-at-border bg-at-surface px-2 text-sm text-at-ink placeholder:text-at-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-at-shore"
        />
        {/* The browser's own suggestion list: it filters as the reader types and
            works from the keyboard and on phones, with no widget to maintain. */}
        <datalist id={listId}>
          {routeOptions.map((o) => (
            <option key={o.slug} value={o.slug} label={o.label} />
          ))}
        </datalist>
      </div>
      {/* One row that scrolls sideways on a phone: wrapped, the six toggles took
          two or three rows above the map. */}
      <ChipGroup
        label="Show on the map"
        className="max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:pb-1"
      >
        <ChipToggle on={everything} onClick={toggleAll} {...TOGGLE}>
          All vehicles
        </ChipToggle>
        <span aria-hidden className="mx-1 hidden h-5 w-px bg-at-border sm:inline-block" />
        {DOT_TOGGLES.map((t) => {
          const on = bands.has(t.band);
          return (
            <ChipToggle key={t.band} on={on} onClick={() => toggle(t.band)} {...TOGGLE}>
              <span
                aria-hidden
                className={cn("inline-block h-2.5 w-2.5 rounded-full", t.dot, !on && "opacity-30")}
              />
              {t.label}
            </ChipToggle>
          );
        })}
        {/* Hidden on phones, where the scrolled row is tight enough without it. */}
        <span aria-hidden className="mx-1 hidden h-5 w-px bg-at-border sm:inline-block" />
        <ChipToggle on={lines} onClick={() => setLines((v) => !v)} {...TOGGLE}>
          <span
            aria-hidden
            className={cn("inline-block h-0.5 w-3.5 bg-at-shore", !lines && "opacity-30")}
          />
          Route lines
        </ChipToggle>
      </ChipGroup>
      <div className={className} data-map-label="Live map of vehicles on the network">
        <LiveMap
          modes={modes}
          bands={bands}
          showLines={lines}
          route={route}
          className="h-full w-full"
        />
      </div>
    </div>
  );
}
