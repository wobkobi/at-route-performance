// src/components/stop/StopHours.tsx
// A stop's day as one column per hour, so an hour's figures on the home card or
// the worst-stops board can be found on the page they link to.

import { OffScheduleValue } from "@/components/ui/OffScheduleValue";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { DotSwatch, SwatchKey } from "@/components/ui/SwatchKey";
import { cn } from "@/lib/cn";
import {
  barPct,
  formatCount,
  OFF_SCHEDULE_BAR_CLASS,
  type OffScheduleTone,
  offScheduleValue,
  plural,
} from "@/lib/format";
import { hoverTip, TIP_ANCHOR } from "@/lib/hover-tip";
import { nzHourLabel } from "@/lib/time/service-day";
import type { StopHour } from "@/types/api";
import Link from "next/link";
import type { JSX } from "react";

/** The key's words for each colour, in the order it lists them. */
const TONE_LABELS: readonly [OffScheduleTone, string][] = [
  ["ontime", "On time"],
  ["late", "Late"],
  ["early", "Early"],
  ["mixed", "Mixed"],
];

/** Props for {@link StopHours}. */
export interface StopHoursProps {
  /** Each hour with arrivals, in service-day order. */
  hours: readonly StopHour[];
  /** The hour picked, by the reader or by the link they followed, or null. */
  picked: number | null;
  /** The stop's main mode, whose on-time window colours the columns. */
  mode: string;
  /** This page with an hour picked, or with none for null. */
  hrefFor: (hour: number | null) => string;
}

/**
 * The hour-by-hour chart: a column's height is the hour's average distance from
 * the timetable, from zero. Picking an hour spells its figures out above, where the
 * sentence says the rest of the page covers the whole day. Each column is a link
 * named with its figures, so the chart reads as a list without the picture.
 * @param props - Component props.
 * @param props.hours - The hours with arrivals.
 * @param props.picked - The picked hour, or null.
 * @param props.mode - The stop's main mode.
 * @param props.hrefFor - The link that picks an hour.
 * @returns The chart, or null when no hour had an arrival.
 */
export function StopHours({ hours, picked, mode, hrefFor }: StopHoursProps): JSX.Element | null {
  const first = hours[0];
  const last = hours.at(-1);
  if (!first || !last) return null;
  const row = hours.find((h) => h.hour === picked);
  const worst = Math.max(...hours.map((h) => h.avg_abs_delay_sec));
  const byHour = new Map(hours.map((h) => [h.hour, h]));
  // Hours with no arrivals keep their place, or the axis would skip time.
  const span = ((last.hour - first.hour + 24) % 24) + 1;
  const slots = Array.from({ length: span }, (_, i) => (first.hour + i) % 24);
  const values = new Map(
    hours.map((h) => [h.hour, offScheduleValue(h.avg_delay_sec, h.avg_abs_delay_sec, mode)]),
  );
  const tones = new Set([...values.values()].map((v) => v.tone));

  return (
    <Panel pad="lg">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <SectionHeading>Hour by hour</SectionHeading>
        <SwatchKey
          items={TONE_LABELS.filter(([tone]) => tones.has(tone)).map(([tone, label]) => ({
            swatch: <DotSwatch className={OFF_SCHEDULE_BAR_CLASS[tone]} />,
            label,
          }))}
        />
      </div>
      <p className="mt-1 text-sm text-at-muted">
        {row ? (
          <>
            The <strong className="text-at-ink">{nzHourLabel(row.hour)} hour</strong> averaged{" "}
            <OffScheduleValue
              signedSec={row.avg_delay_sec}
              absSec={row.avg_abs_delay_sec}
              mode={mode}
            />{" "}
            over {plural(row.events, "arrival")}. The figures above cover the whole day.
          </>
        ) : (
          "How far off the timetable arrivals were on average. Pick an hour for its figures."
        )}
      </p>
      <ol className="mt-3 flex gap-0.5 sm:gap-1">
        {slots.map((hour, i) => {
          const h = byHour.get(hour);
          const value = values.get(hour);
          const isPicked = h !== undefined && h === row;
          // On a phone every third hour keeps its label, bar one beside the picked
          // hour's, since a label is wider than its column there.
          const besidePicked = row !== undefined && Math.abs(slots.indexOf(row.hour) - i) === 1;
          const keep = isPicked || (hour % 3 === 0 && !besidePicked);
          const label = (
            <span
              aria-hidden
              className={cn(
                "mt-1 flex justify-center text-xs leading-tight whitespace-nowrap",
                isPicked ? "font-semibold text-at-ink" : "text-at-muted",
                !keep && "invisible sm:visible",
              )}
            >
              {nzHourLabel(hour)}
            </span>
          );
          return (
            <li key={hour} className="min-w-0 flex-1">
              {h && value ? (
                <Link
                  href={hrefFor(isPicked ? null : hour)}
                  scroll={false}
                  prefetch={false}
                  aria-current={isPicked ? "true" : undefined}
                  aria-label={`${nzHourLabel(hour)}: ${value.text}, ${plural(h.events, "arrival")}`}
                  {...hoverTip({
                    title: nzHourLabel(hour),
                    rows: [
                      {
                        label: "On average",
                        value: value.text,
                        swatch: OFF_SCHEDULE_BAR_CLASS[value.tone],
                      },
                      { label: "Arrivals", value: formatCount(h.events) },
                    ],
                    note: isPicked ? "Select to show the whole day" : undefined,
                  })}
                  className="group block"
                >
                  <span className="flex h-24 items-end border-b border-at-border transition-colors group-hover:bg-at-shore-pale">
                    <span
                      {...TIP_ANCHOR}
                      className={cn(
                        "block w-full",
                        OFF_SCHEDULE_BAR_CLASS[value.tone],
                        row && !isPicked && "opacity-35",
                      )}
                      style={{
                        height: `${barPct(worst > 0 ? (h.avg_abs_delay_sec / worst) * 100 : 0, 2)}%`,
                      }}
                    />
                  </span>
                  {label}
                </Link>
              ) : (
                <>
                  <span className="sr-only">{nzHourLabel(hour)}: no arrivals</span>
                  <span aria-hidden className="block h-24 border-b border-at-border" />
                  {label}
                </>
              )}
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}
