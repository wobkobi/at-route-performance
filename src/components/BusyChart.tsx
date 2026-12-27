// src/components/BusyChart.tsx
// The How busy page's chart: a column per hour of the service day, as tall as the
// most vehicles out at once in it, with the hour's on-time share in a strip beneath
// so busy hours and late hours line up. Plain HTML boxes, rendered on the server.

import { Panel } from "@/components/ui/Panel";
import { SwatchKey } from "@/components/ui/SwatchKey";
import { cn } from "@/lib/cn";
import { barPct, formatCount, formatPct, plural } from "@/lib/format";
import { hoverTip, TIP_ANCHOR, type Tip } from "@/lib/hover-tip";
import { nzHourLabel } from "@/lib/time/service-day";
import type { JSX } from "react";

/** One hour of the service day. */
export interface BusyHour {
  /** Auckland clock hour, 0-23. */
  hour: number;
  /** Whether the hour has begun. */
  started: boolean;
  /** The most buses and trains out at once, or null for an hour the count has not reached. */
  vehicles: number | null;
  /** The same hour on the day compared with, or null or absent without one. */
  against?: number | null;
  /** On-time share of the hour's arrivals, or null with none measured. */
  onTimePct: number | null;
}

/**
 * Whether the compared day's mark stands above the hour's column, so the hover card sits over
 * the higher of the two and covers neither.
 * @param h - The hour.
 * @returns True when the mark is the higher.
 */
function markIsHigher(h: BusyHour): boolean {
  return h.against != null && h.against > (h.vehicles ?? 0);
}

/**
 * Why an hour has no vehicle figure. Today's count can be older than the page, so an hour
 * already under way may not be in it yet.
 * @param h - An hour without a figure.
 * @returns The reason, in words that open a sentence.
 */
function missingText(h: BusyHour): string {
  return h.started ? "Not counted yet" : "Still to come";
}

/**
 * An hour's figures in words, for a screen reader.
 * @param h - The hour.
 * @param againstLabel - The day compared with, when there is one.
 * @returns E.g. "8am: 1,040 vehicles out at once, 64.2% on time, 387 on Sat 26 Dec".
 */
function hourText(h: BusyHour, againstLabel?: string): string {
  const against =
    againstLabel && h.against != null ? `, ${formatCount(h.against)} on ${againstLabel}` : "";
  const onTime = h.onTimePct === null ? "" : `, ${formatPct(h.onTimePct)} on time`;
  const out =
    h.vehicles === null
      ? missingText(h).toLowerCase()
      : `${plural(h.vehicles, "vehicle")} out at once`;
  return `${nzHourLabel(h.hour)}: ${out}${onTime}${against}`;
}

/**
 * An hour's hover card, which says what {@link hourText} does.
 * @param h - The hour.
 * @param busiest - Whether it is the day's busiest hour, whose column is darker.
 * @param againstLabel - The day compared with, when there is one.
 * @returns The card.
 */
function hourTip(h: BusyHour, busiest: boolean, againstLabel?: string): Tip {
  const rows = [];
  if (h.vehicles !== null) {
    rows.push({
      label: "Out at once",
      value: formatCount(h.vehicles),
      swatch: busiest ? "bg-at-ink" : "bg-at-shore",
    });
  }
  if (againstLabel && h.against != null) {
    rows.push({
      label: againstLabel,
      value: formatCount(h.against),
      swatch: "bg-at-disruption",
    });
  }
  if (h.onTimePct !== null) {
    rows.push({ label: "Arrivals on time", value: formatPct(h.onTimePct) });
  }
  const note =
    h.vehicles === null ? missingText(h) : busiest ? "The busiest hour of the day" : undefined;
  return { title: nzHourLabel(h.hour), rows, note };
}

/**
 * The hour-by-hour chart, from a zero baseline. The busiest hour's column is darker
 * than the rest. Each hour is one list item named with its figures, so the chart reads
 * as a list without the picture.
 * @param props - Component props.
 * @param props.hours - Every hour of the service day, in order.
 * @param props.showOnTime - Whether to draw the on-time strip; false while its read runs or when it gave nothing.
 * @param props.againstLabel - The day compared with, whose hours are drawn as a line over
 *   each column; absent without one.
 * @returns The chart.
 */
export function BusyChart({
  hours,
  showOnTime,
  againstLabel,
}: {
  hours: readonly BusyHour[];
  showOnTime: boolean;
  againstLabel?: string;
}): JSX.Element {
  const peak = Math.max(1, ...hours.map((h) => h.vehicles ?? 0));
  const most = Math.max(peak, ...hours.map((h) => h.against ?? 0));
  const busiest = hours.findIndex((h) => h.vehicles === peak);
  /**
   * Whether an hour keeps its label on a phone, whose columns are narrower than one. The
   * busiest hour always does, then every third hour far enough from it not to collide.
   * @param i - The hour's position.
   * @param hour - Its clock hour.
   * @returns True when the label shows at every width.
   */
  const labelledOnPhone = (i: number, hour: number): boolean =>
    i === busiest || ((hour + 2) % 3 === 0 && Math.abs(i - busiest) > 2);
  return (
    <Panel pad="lg">
      <p aria-hidden className="mb-2 text-xs text-at-muted">
        Most vehicles out at once, up to {formatCount(most)}
      </p>
      {againstLabel && (
        <div aria-hidden>
          <SwatchKey
            className="mb-3"
            items={[
              { swatch: <span className="size-3 bg-at-shore" />, label: "This day" },
              { swatch: <span className="h-1 w-4 bg-at-disruption" />, label: againstLabel },
            ]}
          />
        </div>
      )}
      <ol className="flex gap-0.5 sm:gap-1">
        {hours.map((h, i) => (
          // A 25-hour day repeats a clock hour, so the position is the key.
          <li
            key={i}
            className="group min-w-0 flex-1"
            {...hoverTip(hourTip(h, i === busiest, againstLabel))}
          >
            <span className="sr-only">{hourText(h, againstLabel)}</span>
            <span
              aria-hidden
              className="relative flex h-40 items-end border-b border-at-border transition-colors group-hover:bg-at-shore-pale sm:h-56"
            >
              {h.vehicles !== null && h.vehicles > 0 && (
                <span
                  {...(!markIsHigher(h) && TIP_ANCHOR)}
                  className={cn("block w-full", i === busiest ? "bg-at-ink" : "bg-at-shore")}
                  style={{ height: `${barPct((h.vehicles / most) * 100, 1)}%` }}
                />
              )}
              {h.against != null && (
                // The white edge keeps the line clear of the column it crosses.
                <span
                  {...(markIsHigher(h) && TIP_ANCHOR)}
                  className="absolute inset-x-0 h-1 translate-y-1/2 bg-at-disruption ring-1 ring-white"
                  style={{ bottom: `${(h.against / most) * 100}%` }}
                />
              )}
            </span>
            <span
              aria-hidden
              className={cn(
                "mt-1 flex justify-center text-xs leading-tight whitespace-nowrap",
                i === busiest ? "font-semibold text-at-ink" : "text-at-muted",
                !labelledOnPhone(i, h.hour) && "invisible sm:visible",
              )}
            >
              {nzHourLabel(h.hour)}
            </span>
          </li>
        ))}
      </ol>
      {showOnTime && (
        <div aria-hidden className="mt-4">
          <p className="mb-2 text-xs text-at-muted">Share of arrivals on time, 0 to 100%</p>
          <div className="flex gap-0.5 sm:gap-1">
            {hours.map((h, i) => (
              <div
                key={i}
                className="group min-w-0 flex-1"
                {...hoverTip(hourTip(h, i === busiest, againstLabel))}
              >
                <div className="flex h-12 items-end border-b border-at-border transition-colors group-hover:bg-at-shore-pale">
                  {h.onTimePct !== null && (
                    <div
                      className="w-full bg-at-shore"
                      style={{ height: `${barPct(h.onTimePct, 2)}%` }}
                    />
                  )}
                </div>
                <div className="mt-1 hidden text-center text-xs text-at-muted tabular-nums md:block">
                  {h.onTimePct === null ? "" : Math.round(h.onTimePct)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}
