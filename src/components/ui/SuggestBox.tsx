"use client";

import { cn } from "@/lib/cn";
import { useId, useState, type JSX, type KeyboardEvent, type ReactNode } from "react";

/** One row in a {@link SuggestBox}'s list. */
export interface Suggestion {
  /** What a pick puts in the box. */
  value: string;
  /** The row's lead text, in bold. */
  primary: ReactNode;
  /** Muted text after it. */
  secondary?: ReactNode;
}

/**
 * A text box whose suggestions drop below it as the reader types. It replaces
 * the browser's suggestion list, which cannot be styled and matches anywhere in
 * a word. Follows the ARIA combobox pattern; a row is picked on mousedown with
 * the default prevented, so the box keeps focus and blur does not close the
 * list first. The caller narrows the suggestions to what is typed.
 * @param props - Component props.
 * @param props.id - The input's id, for its label.
 * @param props.name - The input's form field name, when it sits in a form.
 * @param props.value - The box's text.
 * @param props.onChange - Called with the new text, typed or picked.
 * @param props.onPick - Called after a row is picked, with its value.
 * @param props.suggestions - The rows to offer for the text as it stands.
 * @param props.listLabel - The list's accessible name.
 * @param props.placeholder - The empty box's hint.
 * @param props.ariaLabel - The box's accessible name, when no label points at `id`.
 * @param props.maxLength - Longest text the box takes.
 * @param props.className - The input's classes; also sets its width.
 * @param props.listClassName - Extra list classes, such as a z-index or width.
 * @param props.keep - Which half of a row stays whole when it runs out of room:
 *   a short code in front (`primary`) or a short note after a long name (`secondary`).
 * @returns The box and its list.
 */
export function SuggestBox({
  id,
  name,
  value,
  onChange,
  onPick,
  suggestions,
  listLabel,
  placeholder,
  ariaLabel,
  maxLength,
  className,
  listClassName,
  keep = "primary",
}: {
  id?: string;
  name?: string;
  value: string;
  onChange: (text: string) => void;
  onPick?: (value: string) => void;
  suggestions: readonly Suggestion[];
  listLabel: string;
  placeholder?: string;
  ariaLabel?: string;
  maxLength?: number;
  className?: string;
  listClassName?: string;
  keep?: "primary" | "secondary";
}): JSX.Element {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // A box already holding the one suggestion needs no list of just that.
  const settled =
    suggestions.length === 1 && suggestions[0]?.value.toUpperCase() === value.trim().toUpperCase();
  const showing = open && suggestions.length > 0 && !settled;
  /**
   * A row's element id, for the box's `aria-activedescendant`.
   * @param i - The row's place in the list.
   * @returns The id.
   */
  const optionId = (i: number): string => `${listId}-${i}`;

  /**
   * Put a suggestion in the box and close the list.
   * @param picked - The suggestion's value.
   */
  const pick = (picked: string): void => {
    onChange(picked);
    setOpen(false);
    setActive(-1);
    onPick?.(picked);
  };

  /**
   * Arrow keys move the highlight, wrapping at either end; Enter picks the
   * highlighted row; Escape closes an open list, and with it closed falls
   * through to the search box's own clear.
   * @param e - The key event.
   */
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (suggestions.length === 0) return;
      e.preventDefault();
      setOpen(true);
      const n = suggestions.length;
      const down = e.key === "ArrowDown";
      setActive((at) => {
        if (at < 0) return down ? 0 : n - 1;
        return (at + (down ? 1 : -1) + n) % n;
      });
    } else if (e.key === "Enter" && showing && active >= 0) {
      e.preventDefault();
      const chosen = suggestions[active];
      if (chosen) pick(chosen.value);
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
        name={name}
        type="search"
        role="combobox"
        aria-label={ariaLabel}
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
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        maxLength={maxLength}
        className={cn("at-field", className)}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={listLabel}
        hidden={!showing}
        className={cn(
          "absolute top-full left-0 z-50 mt-1 w-72 max-w-[calc(100vw-2rem)] divide-y divide-at-border border border-at-border bg-at-surface shadow-md",
          listClassName,
        )}
      >
        {showing &&
          suggestions.map((s, i) => (
            <li
              key={`${i}|${s.value}`}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s.value);
              }}
              onMouseEnter={() => setActive(i)}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm",
                i === active && "bg-at-shore/10",
              )}
            >
              <span
                className={cn(
                  "font-semibold text-at-ink tabular-nums",
                  keep === "primary" ? "shrink-0" : "min-w-0 truncate",
                )}
              >
                {s.primary}
              </span>
              {s.secondary && (
                <span
                  className={cn(
                    "text-at-muted",
                    keep === "secondary" ? "ml-auto shrink-0" : "min-w-0 truncate",
                  )}
                >
                  {s.secondary}
                </span>
              )}
            </li>
          ))}
      </ul>
    </div>
  );
}
