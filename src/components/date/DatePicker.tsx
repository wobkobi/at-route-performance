"use client";
// src/components/date/DatePicker.tsx
// The date label of a day or period stepper as a button that opens a calendar,
// so a reader can jump straight to a date instead of stepping one at a time.

import { ChevronLeft, ChevronRight } from "@/components/icons";
import { PopoverPanel, usePopover } from "@/components/ui/Popover";
import { cn } from "@/lib/cn";
import { hoverTip } from "@/lib/hover-tip";
import type { RangeWindow } from "@/lib/page/range";
import {
  monthPickPeriod,
  monthShort,
  monthWeeks,
  weekPickPeriod,
  type PickerState,
} from "@/lib/time/calendar";
import {
  dayRangeLabel,
  mondayOf,
  monthLabel,
  monthLastDay,
  monthOf,
  serviceDayLabel,
  shiftDays,
  shiftMonth,
  weekdayShort,
  ymKey,
} from "@/lib/time/service-day";
import { buildHref } from "@/lib/utils";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from "react";

/** Weekday initials over the grid, Monday first, read off a known Monday's week. */
const WEEKDAYS = Array.from({ length: 7 }, (_, i) =>
  weekdayShort(shiftDays("2026-09-21", i)).charAt(0),
);

/** The panel's width from `sm` up (`sm:w-80`), for choosing which edge it anchors to. */
const PANEL_WIDTH_PX = 320;

/** The bounds a keyboard step is held inside: the first and last openable day. */
export interface CursorBounds {
  minDay: string;
  maxDay: string;
}

/**
 * A string held between two others; dates and month keys compare as strings.
 * @param v - The value.
 * @param lo - The lowest it may be.
 * @param hi - The highest it may be.
 * @returns `v`, or the bound it passed.
 */
function clampKey(v: string, lo: string, hi: string): string {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * The same day of the month a number of months on, held to that month's last
 * day (31 January plus one month is 28 or 29 February).
 * @param ymd - The date.
 * @param months - Months to move, negative for back.
 * @returns The date.
 */
function shiftDayByMonths(ymd: string, months: number): string {
  const last = monthLastDay(shiftMonth(monthOf(ymd), months));
  const day = `${last.slice(0, 8)}${ymd.slice(8)}`;
  return day > last ? last : day;
}

/** Day-view moves for the keys that step a fixed number of days. */
const DAY_STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -7,
  ArrowDown: 7,
};

/** Month-view moves, in months, on a grid three wide. */
const MONTH_STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -3,
  ArrowDown: 3,
  PageUp: -12,
  PageDown: 12,
};

/**
 * Where a key moves the calendar's focus, per the APG date picker. The Week
 * view's cursor is a week's Monday and moves a row at a time; the Month view's
 * is a month key on a three-wide grid where the pages are years. The result is
 * held inside the openable range, so focus never lands on a disabled cell.
 * @param mode - The picker's view.
 * @param cursor - The focused cell: a day, a week's Monday, or a month key.
 * @param key - The key pressed.
 * @param shift - Whether Shift was held.
 * @param bounds - The first and last openable day.
 * @returns The new cursor, or null for a key the grid does not use.
 */
export function stepCursor(
  mode: RangeWindow,
  cursor: string,
  key: string,
  shift: boolean,
  bounds: CursorBounds,
): string | null {
  const { minDay, maxDay } = bounds;
  if (mode === "month") {
    const year = cursor.slice(0, 4);
    const step = MONTH_STEPS[key];
    const to =
      step !== undefined
        ? shiftMonth(cursor, step)
        : key === "Home"
          ? `${year}-01`
          : key === "End"
            ? `${year}-12`
            : null;
    return to === null ? null : clampKey(to, monthOf(minDay), monthOf(maxDay));
  }
  const months = shift ? 12 : 1;
  const paged =
    key === "PageUp"
      ? shiftDayByMonths(cursor, -months)
      : key === "PageDown"
        ? shiftDayByMonths(cursor, months)
        : null;
  if (mode === "week") {
    const to =
      key === "ArrowUp"
        ? shiftDays(cursor, -7)
        : key === "ArrowDown"
          ? shiftDays(cursor, 7)
          : paged;
    // A week is openable when any of its days is, so take the Monday of the clamped day.
    return to === null ? null : mondayOf(clampKey(to, minDay, maxDay));
  }
  const step = DAY_STEPS[key];
  const to =
    step !== undefined
      ? shiftDays(cursor, step)
      : key === "Home"
        ? mondayOf(cursor)
        : key === "End"
          ? shiftDays(mondayOf(cursor), 6)
          : paged;
  return to === null ? null : clampKey(to, minDay, maxDay);
}

/**
 * The cell the calendar opens on: the end of the shown window, as a day, its
 * week's Monday, or its month, held inside the openable range.
 * @param mode - The picker's view.
 * @param calendar - The bounds and the shown window.
 * @returns The cursor.
 */
function openingCursor(mode: RangeWindow, calendar: PickerState): string {
  const day = clampKey(calendar.to, calendar.minDay, calendar.maxDay);
  return mode === "month" ? monthOf(day) : mode === "week" ? mondayOf(day) : day;
}

/** A step button in the panel's header: the stepper chip, as a button. */
const STEP =
  "chip chip-icon chip-off disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:border-at-border disabled:hover:text-at-ink";

/**
 * A stepper's date label that opens a calendar: a day, a week (a row) or a
 * month (from a year's grid) per view. Dates outside the range with data are
 * greyed out, and each pick navigates at once, keeping the page's other params.
 * The cells share one tab stop (roving tabindex), moved by the keys of {@link
 * stepCursor}.
 * @param props - Component props.
 * @param props.mode - What a pick chooses: a day, a week or a month.
 * @param props.calendar - The bounds, today, and the shown window's days.
 * @param props.basePath - Page path the picks navigate to.
 * @param props.preservedParams - The page's other params, carried on every pick; the
 *   picker sets `day`, `window` and `period` itself.
 * @param props.dayParam - The param a day pick sets. Only the page's own `day` is dropped for
 *   today, since a missing second date means none was chosen.
 * @param props.excludeDay - A day that cannot be picked and never reads as chosen, for a second
 *   date set against the page's own. It stays focusable, so the arrow keys can cross it.
 * @param props.hint - What the label covers, as hover text and the button's description.
 * @param props.className - Classes for the label button.
 * @param props.children - The label.
 * @returns The label and, while open, the calendar.
 */
export function DatePicker({
  mode,
  calendar,
  basePath,
  preservedParams,
  dayParam = "day",
  excludeDay,
  hint,
  className,
  children,
}: {
  mode: RangeWindow;
  calendar: PickerState;
  basePath: string;
  preservedParams: Record<string, string>;
  dayParam?: string;
  excludeDay?: string;
  hint?: string;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const router = useRouter();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popover = usePopover(buttonRef);
  const hintId = useId();
  const [alignEnd, setAlignEnd] = useState(false);
  const { today, minDay, maxDay, from, to } = calendar;
  // The month (or, on the Month view, the year) the panel shows; opens on the
  // one holding the end of the shown window.
  const [shown, setShown] = useState(monthOf(to));
  const minMonth = monthOf(minDay);
  const maxMonth = monthOf(maxDay);
  // The cell holding the tab stop, and whether it just moved, so the effect
  // below can focus it once the page it sits on has rendered.
  const [cursor, setCursor] = useState(() => openingCursor(mode, calendar));
  const moveFocus = useRef(false);
  const gridRef = useRef<HTMLDivElement | null>(null);

  /**
   * Open on the shown window's month, anchored to the label's right edge
   * when a left-anchored panel would run off the screen (the route page's
   * stepper sits at the right).
   */
  const openPanel = (): void => {
    const box = buttonRef.current?.getBoundingClientRect();
    setAlignEnd(box ? box.left + PANEL_WIDTH_PX > window.innerWidth - 16 : false);
    setShown(monthOf(to));
    setCursor(openingCursor(mode, calendar));
    moveFocus.current = true;
    popover.show();
  };

  const year = shown.slice(0, 4);
  const weeks = monthWeeks(shown);
  /**
   * Whether a cursor's cell is on the page shown.
   * @param c - A day, a week's Monday, or a month key.
   * @returns True when the page draws it.
   */
  const onPage = (c: string): boolean =>
    mode === "month"
      ? c.slice(0, 4) === year
      : mode === "week"
        ? weeks.some((w) => w[0] === c)
        : monthOf(c) === shown;
  // The tab stop on the page shown: the cursor when it is there, else the page's
  // first openable cell.
  const tabStop = onPage(cursor)
    ? cursor
    : mode === "month"
      ? clampKey(`${year}-01`, minMonth, maxMonth)
      : mode === "week"
        ? mondayOf(clampKey(`${shown}-01`, minDay, maxDay))
        : clampKey(`${shown}-01`, minDay, maxDay);

  // A child's effects run before its parent's, so this lands after the panel
  // has focused itself on opening.
  useEffect(() => {
    if (!moveFocus.current || !popover.open) return;
    moveFocus.current = false;
    gridRef.current?.querySelector<HTMLElement>(`[data-cell="${tabStop}"]`)?.focus();
  }, [tabStop, popover.open]);

  /**
   * Move the tab stop by key, turning the page when it leaves the one shown.
   * The Week view's Page keys turn a whole page, so the row lands on the next
   * month's page even when its Monday is still in this one.
   * @param e - The key event on a cell.
   */
  const onCellKey = (e: KeyboardEvent<HTMLButtonElement>): void => {
    const to = stepCursor(mode, tabStop, e.key, e.shiftKey, { minDay, maxDay });
    if (to === null) return;
    e.preventDefault();
    setCursor(to);
    if (mode === "month") setShown(to);
    else if (mode === "week" && (e.key === "PageUp" || e.key === "PageDown")) {
      const n = (e.key === "PageUp" ? -1 : 1) * (e.shiftKey ? 12 : 1);
      setShown(clampKey(shiftMonth(shown, n), minMonth, maxMonth));
    } else if (!onPage(to)) setShown(monthOf(to));
    moveFocus.current = true;
  };

  /**
   * Navigate to a pick and close.
   * @param set - The window params the pick sets.
   */
  const go = (set: Record<string, string | undefined>): void => {
    popover.hide();
    router.push(buildHref(basePath, { ...preservedParams, ...set }), { scroll: false });
  };

  const header =
    mode === "month" ? (
      <PanelHeader
        title={year}
        prevLabel="Previous year"
        nextLabel="Next year"
        canPrev={year > minMonth.slice(0, 4)}
        canNext={year < maxMonth.slice(0, 4)}
        onStep={(n) => setShown(shiftMonth(shown, n * 12))}
      />
    ) : (
      <PanelHeader
        title={monthLabel(shown)}
        prevLabel="Previous month"
        nextLabel="Next month"
        canPrev={shown > minMonth}
        canNext={shown < maxMonth}
        onStep={(n) => setShown(shiftMonth(shown, n))}
      />
    );

  return (
    <div className="relative inline-flex" onKeyDown={popover.onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (popover.open ? popover.close() : openPanel())}
        aria-haspopup="dialog"
        aria-expanded={popover.open}
        aria-controls={popover.panelId}
        aria-describedby={hint ? hintId : undefined}
        {...hoverTip(hint)}
        // max-sm:min-h-11 holds the 44px fingertip floor on a phone even where
        // the browser reports a fine pointer, which `tap-h` alone keys on.
        className={cn(
          "inline-flex tap-h items-center justify-center border border-transparent underline decoration-at-border decoration-dotted underline-offset-4 hover:border-at-shore hover:decoration-transparent max-sm:min-h-11",
          popover.open && "border-at-shore",
          className,
        )}
      >
        {children}
      </button>
      {hint && (
        <span id={hintId} hidden>
          {hint}
        </span>
      )}
      <PopoverPanel
        popover={popover}
        role="dialog"
        label={mode === "day" ? "Choose a day" : `Choose a ${mode}`}
        align={alignEnd ? "end" : "start"}
        className="p-3 sm:w-80"
      >
        {header}
        {mode === "month" ? (
          <div ref={gridRef} className="mt-3 grid grid-cols-3 gap-1">
            {Array.from({ length: 12 }, (_, i) => {
              const ym = ymKey(Number(year), i + 1);
              const on = ym === monthOf(from);
              return (
                <button
                  key={ym}
                  type="button"
                  disabled={ym < minMonth || ym > maxMonth}
                  aria-pressed={on}
                  data-cell={ym}
                  tabIndex={ym === tabStop ? 0 : -1}
                  onKeyDown={onCellKey}
                  onClick={() =>
                    go({ window: "month", period: monthPickPeriod(ym, today) ?? undefined })
                  }
                  className={cn("h-11 text-sm font-semibold", cellClass(on))}
                >
                  {monthShort(ym)}
                </button>
              );
            })}
          </div>
        ) : (
          <div ref={gridRef} className="mt-3">
            <div className="grid grid-cols-7 pb-1 text-center text-xs text-at-muted">
              {WEEKDAYS.map((d, i) => (
                <span key={i} aria-hidden>
                  {d}
                </span>
              ))}
            </div>
            {weeks.map((week) =>
              mode === "week" ? (
                <WeekRow
                  key={week[0]}
                  week={week}
                  month={shown}
                  calendar={calendar}
                  tabbable={week[0] === tabStop}
                  onKeyDown={onCellKey}
                  onPick={() =>
                    go({
                      window: "week",
                      period: weekPickPeriod(week[0]!, today) ?? undefined,
                    })
                  }
                />
              ) : (
                <div key={week[0]} className="grid grid-cols-7 gap-0.5 pb-0.5">
                  {week.map((d) => {
                    const excluded = d === excludeDay;
                    const on = !excluded && d >= from && d <= to;
                    return (
                      <button
                        key={d}
                        type="button"
                        disabled={d < minDay || d > maxDay}
                        aria-disabled={excluded || undefined}
                        aria-pressed={on}
                        data-cell={d}
                        tabIndex={d === tabStop ? 0 : -1}
                        onKeyDown={onCellKey}
                        aria-label={
                          d === today ? `${serviceDayLabel(d)}, today` : serviceDayLabel(d)
                        }
                        onClick={() => {
                          if (excluded) return;
                          go({ [dayParam]: dayParam === "day" && d === today ? undefined : d });
                        }}
                        className={cn(
                          "h-11 text-sm tabular-nums",
                          cellClass(on),
                          excluded && "cursor-not-allowed opacity-30",
                          !on && monthOf(d) !== shown && "text-at-muted",
                          d === today && !on && "font-semibold text-at-shore",
                        )}
                      >
                        {Number(d.slice(8))}
                      </button>
                    );
                  })}
                </div>
              ),
            )}
          </div>
        )}
      </PopoverPanel>
    </div>
  );
}

/**
 * Colours for a pickable cell: filled when it is the shown window, plain
 * otherwise, faded when out of bounds.
 * @param on - Whether the cell is in the shown window.
 * @returns The classes.
 */
function cellClass(on: boolean): string {
  return cn(
    "border transition-colors disabled:cursor-not-allowed disabled:opacity-30",
    on
      ? "chip-on border-at-shore"
      : "border-transparent hover:border-at-shore enabled:hover:text-at-shore",
  );
}

/**
 * The panel's title between its two step buttons.
 * @param props - Component props.
 * @param props.title - The month or year shown.
 * @param props.prevLabel - Accessible name of the back button.
 * @param props.nextLabel - Accessible name of the forward button.
 * @param props.canPrev - Whether an earlier page has pickable dates.
 * @param props.canNext - Whether a later page has pickable dates.
 * @param props.onStep - Step by -1 or 1.
 * @returns The header.
 */
function PanelHeader({
  title,
  prevLabel,
  nextLabel,
  canPrev,
  canNext,
  onStep,
}: {
  title: string;
  prevLabel: string;
  nextLabel: string;
  canPrev: boolean;
  canNext: boolean;
  onStep: (n: -1 | 1) => void;
}): JSX.Element {
  return (
    <div className="flex items-center justify-between">
      <button
        type="button"
        className={STEP}
        disabled={!canPrev}
        aria-label={prevLabel}
        onClick={() => onStep(-1)}
      >
        <ChevronLeft />
      </button>
      <span className="text-sm font-semibold" aria-live="polite">
        {title}
      </span>
      <button
        type="button"
        className={STEP}
        disabled={!canNext}
        aria-label={nextLabel}
        onClick={() => onStep(1)}
      >
        <ChevronRight />
      </button>
    </div>
  );
}

/**
 * One week of the Week view's grid, picked as a whole: the row is one button,
 * so hovering anywhere on it marks the week a click would open.
 * @param props - Component props.
 * @param props.week - The row's seven dates, Monday first.
 * @param props.month - The month the grid shows, for muting days either side.
 * @param props.calendar - The bounds and the shown week.
 * @param props.tabbable - Whether the row holds the grid's one tab stop.
 * @param props.onKeyDown - Moves the tab stop between rows.
 * @param props.onPick - Open the row's week.
 * @returns The row.
 */
function WeekRow({
  week,
  month,
  calendar,
  tabbable,
  onKeyDown,
  onPick,
}: {
  week: readonly string[];
  month: string;
  calendar: PickerState;
  tabbable: boolean;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onPick: () => void;
}): JSX.Element {
  const { today, minDay, maxDay, from, to } = calendar;
  const first = week[0]!;
  const last = week[6]!;
  // A week opens when any of its days can: a first week the archive starts
  // part-way through still has data.
  const disabled = last < minDay || first > maxDay;
  const on = from === first && to === last;
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={on}
      data-cell={first}
      tabIndex={tabbable ? 0 : -1}
      onKeyDown={onKeyDown}
      aria-label={
        first <= today && today <= last
          ? `${dayRangeLabel(first, last)}, this week`
          : dayRangeLabel(first, last)
      }
      onClick={onPick}
      className={cn(
        "mb-0.5 grid w-full grid-cols-7 gap-0.5 border text-sm tabular-nums transition-colors",
        "disabled:cursor-not-allowed disabled:opacity-30",
        on
          ? "chip-on border-at-shore"
          : "border-transparent enabled:hover:border-at-shore enabled:hover:bg-at-shore-pale",
      )}
    >
      {week.map((d) => (
        <span
          key={d}
          className={cn(
            "flex h-11 items-center justify-center",
            // Inside the rolling week the days that fall in it are filled on
            // their own, since it rarely lines up with a Monday-to-Sunday row.
            !on && d >= from && d <= to && "chip-on",
            !on && !(d >= from && d <= to) && monthOf(d) !== month && "text-at-muted",
            !on && d === today && !(d >= from && d <= to) && "font-semibold text-at-shore",
          )}
        >
          {Number(d.slice(8))}
        </span>
      ))}
    </button>
  );
}
