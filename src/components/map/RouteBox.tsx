"use client";

import { cn } from "@/lib/cn";
import { matchRouteOptions, type RouteOption } from "@/lib/map/route-match";
import { useId, useState, type JSX, type KeyboardEvent } from "react";

/**
 * The live map's route box: a text box whose matching routes drop below it as
 * the reader types, each number with its end points. The browser's own
 * suggestion list could not be styled and matched numbers anywhere, so "7"
 * offered S007A ahead of route 7; this one ranks through
 * {@link matchRouteOptions}.
 *
 * Follows the ARIA combobox pattern: focus stays in the box, the arrow keys
 * move the highlighted option, Enter picks it and Escape closes the list. An
 * option is picked on mousedown with the default prevented, so the box keeps
 * focus and its blur does not close the list before the pick lands.
 * @param props - Component props.
 * @param props.id - The input's id, for its label.
 * @param props.value - The box's text.
 * @param props.onChange - Called with the new text, typed or picked.
 * @param props.options - The routes on offer.
 * @returns The box and its list.
 */
export function RouteBox({
  id,
  value,
  onChange,
  options,
}: {
  id: string;
  value: string;
  onChange: (text: string) => void;
  options: readonly RouteOption[];
}): JSX.Element {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const matches = matchRouteOptions(options, value);
  // A box already holding a picked route needs no list of just that route.
  const settled =
    matches.length === 1 && matches[0]?.slug.toUpperCase() === value.trim().toUpperCase();
  const showing = open && matches.length > 0 && !settled;
  /**
   * An option's element id, for the box's `aria-activedescendant`.
   * @param i - The option's place in the list.
   * @returns The id.
   */
  const optionId = (i: number): string => `${listId}-${i}`;

  /**
   * Put a route in the box and close the list.
   * @param slug - The route picked.
   */
  const pick = (slug: string): void => {
    onChange(slug);
    setOpen(false);
    setActive(-1);
  };

  /**
   * Arrow keys move the highlight, wrapping at either end; Enter picks the
   * highlighted route; Escape closes an open list, and with it closed falls
   * through to the search box's own clear.
   * @param e - The key event.
   */
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (matches.length === 0) return;
      e.preventDefault();
      setOpen(true);
      const n = matches.length;
      const down = e.key === "ArrowDown";
      setActive((at) => {
        if (at < 0) return down ? 0 : n - 1;
        return (at + (down ? 1 : -1) + n) % n;
      });
    } else if (e.key === "Enter" && showing && active >= 0) {
      e.preventDefault();
      const chosen = matches[active];
      if (chosen) pick(chosen.slug);
    } else if (e.key === "Escape" && showing) {
      e.preventDefault();
      setOpen(false);
      setActive(-1);
    }
  };

  return (
    <div className="relative">
      <input
        id={id}
        type="search"
        role="combobox"
        aria-expanded={showing}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showing && active >= 0 ? optionId(active) : undefined}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        placeholder="All routes"
        autoComplete="off"
        spellCheck={false}
        maxLength={10}
        className="at-field w-32 px-2"
      />
      {/* Above Leaflet's panes and controls, which reach z-index 1000. */}
      <ul
        id={listId}
        role="listbox"
        aria-label="Matching routes"
        hidden={!showing}
        className="absolute top-full left-0 z-1100 mt-1 w-72 max-w-[calc(100vw-2rem)] divide-y divide-at-border border border-at-border bg-at-surface shadow-md"
      >
        {showing &&
          matches.map((o, i) => (
            <li
              key={o.slug}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o.slug);
              }}
              onMouseEnter={() => setActive(i)}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm",
                i === active && "bg-at-shore/10",
              )}
            >
              <span className="shrink-0 font-semibold text-at-ink tabular-nums">{o.slug}</span>
              <span className="min-w-0 truncate text-at-muted">{o.label}</span>
            </li>
          ))}
      </ul>
    </div>
  );
}
