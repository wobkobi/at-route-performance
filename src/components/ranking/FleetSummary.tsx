// src/components/ranking/FleetSummary.tsx
// Render the fleet KPI strip of arrivals, on-time %, average off-schedule,
// cancellations, and routes, and, where the view has it, AT's trip punctuality.
// The arrivals count is stop arrivals, not trips: one trip contributes one
// ArrivalEvent per stop it serves, so labelling it "trips" overstates it by the
// route's stop count. The cancelled
// count is of flagged trips; their effect on the percentages is already in the
// rows, as the wait for the next trip (lib/rider-wait.ts).

import { BusyStat, type BusyStatProps } from "@/components/BusyRating";
import { ChevronRight } from "@/components/icons";
import {
  PunctualityInfo,
  PunctualityStat,
  type PunctualityBreakdown,
} from "@/components/PunctualityStat";
import { SchoolAdded } from "@/components/SchoolAdded";
import { SplitBar } from "@/components/SplitBar";
import { TripPunctualityStatStreamed } from "@/components/TripPunctualityStat";
import { cn } from "@/lib/cn";
import { missedStopsNote, smallSampleNote } from "@/lib/copy";
import { formatCount, formatDuration, formatPct, UNKNOWN_VALUE } from "@/lib/format";
import { measuredArrivals } from "@/lib/rider-wait";
import type { SchoolDelta } from "@/lib/school-bus";
import { PUNCTUAL_LABEL, type PunctualityCounts } from "@/lib/trip/punctuality";
import { dayVerdict, LEAN_PHRASE, VERDICT_BANDS, verdictLean } from "@/lib/verdict";
import type { FleetSummary as FleetSummaryData } from "@/types/dashboard";
import Link from "next/link";
import type { JSX } from "react";

/** Props for {@link FleetSummary}. */
export interface FleetSummaryProps {
  /** Aggregated totals for the window. */
  data: FleetSummaryData;
  /**
   * Lead with a one-word verdict on the on-time share, which then moves out of
   * the strip into the verdict panel. Off by default, so the Routes page keeps
   * the plain five-cell strip.
   */
  verdict?: boolean;
  /**
   * How much the School buses filter added to each count, marked "+N" beside
   * it. Omitted, or null, while school services are left out.
   */
  schoolAdded?: SchoolDelta | null;
  /**
   * AT's trip punctuality over the same routes, still loading, as a fifth figure beside the
   * verdict's four. Omitted, or null, where the view cannot have it: a part of the day or a
   * kind of day, which the whole-day tallies cannot follow, or school services alone, which
   * have no stop times to judge their trips by. A promise of null is a read that failed.
   */
  tripPunctuality?: Promise<PunctualityCounts | null> | null;
  /**
   * Why the trip punctuality figure is left out, shown as a muted line in its
   * place (verdict strip only), so a filter that withholds it does not hide it
   * silently. Ignored while `tripPunctuality` is given.
   */
  tripPunctualityNote?: string | null;
  /**
   * "so far, to 12:02 pm" while the window is still running, from
   * `soFarPhrase`; omitted, or null, once it has closed.
   */
  soFar?: string | null;
  /**
   * The Cancellations page for the same window and filters, which turns the
   * "Flagged as cancelled" figure into a link to the trips behind it. Omitted,
   * or null, where the figure stays plain.
   */
  cancelledHref?: string | null;
  /**
   * The day, week or month's place among the busiest on record (verdict strip only). Omitted,
   * or null, where too little is on record or the view is only part of its days or areas.
   */
  busy?: Pick<BusyStatProps, "place" | "href"> | null;
}

const LABEL_CLASS = "at-eyebrow text-at-muted";

/**
 * The verdict strip's columns by how many figures it holds. Six are too narrow for their
 * labels until `xl`, so they take two rows of three before it.
 */
const STRIP_COLUMNS = {
  4: "lg:grid-cols-4",
  5: "lg:grid-cols-5",
  6: "lg:grid-cols-3 xl:grid-cols-6",
} as const;

/** How far the panel's sentence runs, from the third column to the last, per strip width. */
const SENTENCE_SPAN = {
  4: "lg:col-span-2",
  5: "lg:col-span-3",
  6: "lg:col-span-1 xl:col-span-4",
} as const;

/** The verdict scale as one line of prose, highest rung first: "Great 80%+, ..., Shit under 55%". */
const VERDICT_SCALE_LINE = VERDICT_BANDS.map((b, i) =>
  b.floor === 0
    ? `${b.label} under ${VERDICT_BANDS[i - 1]?.floor ?? 0}%`
    : `${b.label} ${b.floor}%+`,
).join(", ");

/**
 * The scale itself, listed under the on-time popover's footnote so the word
 * on the page is explained where the share behind it is.
 * @returns The scale list.
 */
function VerdictScale(): JSX.Element {
  return (
    <div className="mt-2 border-t border-at-border pt-2 text-xs">
      <p className="at-eyebrow text-at-muted">The verdict</p>
      <ul className="mt-1 space-y-0.5">
        {VERDICT_BANDS.map((b, i) => (
          <li key={b.label} className="flex justify-between gap-2">
            <span className={cn("font-semibold", b.toneClass)}>{b.label}</span>
            <span className="text-at-muted tabular-nums">
              {i === 0
                ? `${b.floor}% or more`
                : b.floor === 0
                  ? `under ${VERDICT_BANDS[i - 1]!.floor}%`
                  : `${b.floor} to ${VERDICT_BANDS[i - 1]!.floor}%`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The verdict panel: the word, the count and average it sits on, and the
 * three-band bar the word is read off. A window with no on-time share prints no
 * word or bar and says which kind of nothing it was. From `lg:` up the panel
 * shares the strip's grid, so the sentence starts on the same line as the third
 * figure below it.
 * @param props - Component props.
 * @param props.data - Aggregated totals for the window.
 * @param props.breakdown - The on-time split behind the popover.
 * @param props.columns - How many columns the strip below has.
 * @param props.soFar - "so far, to 12:02 pm" while the window runs, or null.
 * @returns The panel.
 */
function VerdictPanel({
  data,
  breakdown,
  columns,
  soFar,
}: {
  data: FleetSummaryData;
  breakdown: PunctualityBreakdown;
  columns: keyof typeof STRIP_COLUMNS;
  soFar: string | null;
}): JSX.Element {
  const band = dayVerdict(data.on_time_pct);
  const lean = band ? verdictLean(data.early_pct, data.late_pct) : null;
  // All three shares or none: they are one aggregation's output, and a bar drawn
  // from two of them would be short by the missing band and read as a bar that
  // does not add up.
  const split =
    data.on_time_pct !== null && data.late_pct !== null && data.early_pct !== null
      ? { onTime: data.on_time_pct, late: data.late_pct, early: data.early_pct }
      : null;
  return (
    <div className={cn("grid gap-x-6 gap-y-5 pb-6 lg:items-end", STRIP_COLUMNS[columns])}>
      <div className="min-w-0 lg:col-span-2">
        {/* Positioned, so the on-time popover drops from this row rather than from
            the foot of the whole panel. */}
        <div className={cn("relative flex items-center gap-1", LABEL_CLASS)}>
          Verdict
          <PunctualityInfo
            label="On time"
            breakdown={breakdown}
            variant="split"
            extra={<VerdictScale />}
          />
        </div>
        {/* One step down from the page's own h1: the question is the heading and
            this is its answer, so the two read as a pair rather than as two
            headlines competing at different sizes. */}
        <p
          className={cn(
            "mt-1 text-4xl leading-headline font-ultra tracking-zero sm:text-5xl",
            band?.toneClass ?? "text-at-muted",
          )}
        >
          {band?.label ?? UNKNOWN_VALUE}
        </p>
        {/* The word is one share of arrivals and hides which side missed: a day
            of buses leaving early and a day of buses stuck late score alike. */}
        {lean && (
          <p
            className={cn(
              "mt-1 text-lg font-semibold",
              lean === "early"
                ? "text-at-early-strong"
                : lean === "late"
                  ? "text-at-late"
                  : "text-at-muted",
            )}
          >
            {LEAN_PHRASE[lean]}
          </p>
        )}
        {/* The scale in one line, so the word is explained without opening the
            popover, which lists it again with the share behind it. Left off
            when there is no word to explain. */}
        {band && (
          <p className="mt-2 text-xs text-at-muted">
            The word is read off the on-time share: {VERDICT_SCALE_LINE}.
          </p>
        )}
      </div>
      <div className={cn("lg:max-w-sm", SENTENCE_SPAN[columns])}>
        {/* The arrivals count and the shares below have different denominators on
            purpose: the count is the readings measured, while every share also
            counts each stop a cancelled trip missed as a wait. "X% of N arrivals"
            welded them into one claim neither number supports, so the count is
            stated here and the shares are read off the bar. */}
        <p className="text-sm text-at-muted">
          {data.on_time_pct === null
            ? // Zero arrivals and too few measured ones both leave the share null,
              // and the verdict reads the same blank either way. Which one it was
              // is the difference between a quiet window and an unmeasurable one.
              data.events === 0
              ? "No arrivals were recorded, so there is no verdict to give."
              : "Too few measured arrivals for a verdict."
            : `${formatCount(measuredArrivals(data))} arrivals` +
              (soFar ? ` ${soFar}` : "") +
              (data.avg_abs_delay_sec === null
                ? ""
                : `, avg off by ${formatDuration(data.avg_abs_delay_sec)}`)}
        </p>
      </div>
      {split && <SplitBar {...split} mode={breakdown.mode} />}
    </div>
  );
}

/**
 * Render the fleet KPI strip (arrivals, on-time share, average off-schedule,
 * cancellations, routes, and AT's trip punctuality when given). The on-time and
 * "off by" cards open a punctuality breakdown, so a near-zero net average does
 * not look at odds with the on-time share. With `verdict`, the on-time share
 * leads as a word above the other figures.
 * @param props - Component props.
 * @param props.data - Aggregated totals for the window.
 * @param props.verdict - Lead with the verdict panel.
 * @param props.schoolAdded - How much including school services added to each count.
 * @param props.tripPunctuality - AT's trip punctuality, still loading (verdict strip only).
 * @param props.tripPunctualityNote - Why trip punctuality is left out, shown in its place.
 * @param props.soFar - "so far, to 12:02 pm" while the window runs (optional).
 * @param props.cancelledHref - The Cancellations page for the same window, linking that figure.
 * @param props.busy - The place among the busiest on record (verdict strip only).
 * @returns The KPI strip element.
 */
export function FleetSummary({
  data,
  verdict = false,
  schoolAdded = null,
  tripPunctuality = null,
  tripPunctualityNote = null,
  soFar = null,
  cancelledHref = null,
  busy = null,
}: FleetSummaryProps): JSX.Element {
  const breakdown: PunctualityBreakdown = {
    on_time_pct: data.on_time_pct,
    early_pct: data.early_pct,
    late_pct: data.late_pct,
    avg_delay_sec: data.avg_delay_sec,
    avg_abs_delay_sec: data.avg_abs_delay_sec,
    // The rankings rows these totals come from have already been through
    // applyRoutePenalties.
    cancellations: "counted",
  };

  // With the verdict, this is the home page's own band: no box, a hairline under
  // the verdict, and figures large enough to be read across the row. Without it,
  // the strip is still a bordered box on the pages that have not been rebuilt.
  const cell = verdict ? undefined : "p-3";
  // The home figures grow with the box gone; a bordered strip keeps its own
  // scale so its cells stay level with PunctualityStat's `sm` siblings.
  const valueClass = cn("at-figure", verdict ? "text-2xl sm:text-3xl" : "text-xl");
  const tripCell = verdict && tripPunctuality !== null;
  const withheldNote = verdict && !tripCell ? tripPunctualityNote : null;
  const busyCell = verdict ? busy : null;
  const extraCells = (tripCell || withheldNote ? 1 : 0) + (busyCell ? 1 : 0);
  const columns = extraCells === 2 ? 6 : extraCells === 1 ? 5 : 4;
  // On a phone an odd last figure takes the whole row; an even one pairs with its neighbour.
  const lastSpan = columns === 5 ? "col-span-2 lg:col-span-1" : undefined;
  const measured = measuredArrivals(data);
  // The verdict sentence already says "so far", so the strip under it does not repeat it.
  const arrivalNotes = [
    verdict ? null : soFar,
    missedStopsNote(data.missed_stops),
    smallSampleNote(measured),
  ].filter((n): n is string => n !== null);
  return (
    <div className={verdict ? undefined : "at-card"}>
      {verdict && (
        <VerdictPanel data={data} breakdown={breakdown} columns={columns} soFar={soFar} />
      )}
      <div
        className={cn(
          "grid grid-cols-2",
          verdict
            ? cn("gap-x-6 gap-y-5 border-t border-at-border pt-5", STRIP_COLUMNS[columns])
            : "sm:grid-cols-4",
        )}
      >
        <div className={cell}>
          <div className={LABEL_CLASS}>Arrivals</div>
          <div className={valueClass}>
            {formatCount(measured)}
            <SchoolAdded n={schoolAdded?.arrivals} />
          </div>
          {arrivalNotes.map((note) => (
            <div key={note} className="text-xs text-at-muted">
              {note}
            </div>
          ))}
        </div>
        {!verdict && (
          <PunctualityStat
            bare
            size="sm"
            variant="split"
            label="On time"
            value={formatPct(data.on_time_pct)}
            breakdown={breakdown}
          />
        )}
        <PunctualityStat
          bare
          size={verdict ? "md" : "sm"}
          variant="average"
          label="Avg off by"
          value={
            data.avg_abs_delay_sec === null ? UNKNOWN_VALUE : formatDuration(data.avg_abs_delay_sec)
          }
          breakdown={breakdown}
        />
        {/* One name with /cancellations, which counts the same flagged trips.
            The count is of AT's flags, not of trips that failed to run, so the
            note is part of the figure rather than a footnote to it. With an
            href the whole cell opens that page, on the same window. */}
        {cancelledHref ? (
          <Link
            href={cancelledHref}
            className={cn(cell, "group block hover:bg-at-shore-pale", verdict && "-m-2 p-2")}
          >
            <div className={cn(LABEL_CLASS, "group-hover:text-at-shore")}>
              Flagged as cancelled
              <ChevronRight aria-hidden className="ml-0.5 inline h-3 w-3 align-baseline" />
            </div>
            <div className={cn(valueClass, data.cancelled ? "text-at-late" : undefined)}>
              {data.cancelled === null ? UNKNOWN_VALUE : formatCount(data.cancelled)}
              <SchoolAdded n={schoolAdded?.cancelled} />
            </div>
            <div className="text-xs text-at-muted group-hover:underline">
              Includes trips that ran anyway
            </div>
          </Link>
        ) : (
          <div className={cell}>
            <div className={LABEL_CLASS}>Flagged as cancelled</div>
            <div className={cn(valueClass, data.cancelled ? "text-at-late" : undefined)}>
              {data.cancelled === null ? UNKNOWN_VALUE : formatCount(data.cancelled)}
              <SchoolAdded n={schoolAdded?.cancelled} />
            </div>
            <div className="text-xs text-at-muted">Includes trips that ran anyway</div>
          </div>
        )}
        {/* The bordered strip sits over the Routes page's own "N of M routes"
            count, which says the same number. */}
        {verdict && (
          <div className={cell}>
            <div className={LABEL_CLASS}>Routes</div>
            <div className={valueClass}>
              {formatCount(data.route_count)}
              <SchoolAdded n={schoolAdded?.route_count} />
            </div>
          </div>
        )}
        {busyCell && <BusyStat {...busyCell} className={lastSpan} />}
        {tripCell && tripPunctuality && (
          <TripPunctualityStatStreamed
            counts={tripPunctuality}
            size="md"
            className={lastSpan}
            align={columns === 6 ? "end" : "end-lg"}
          />
        )}
        {withheldNote && (
          <div className={lastSpan}>
            <div className={LABEL_CLASS}>{PUNCTUAL_LABEL}</div>
            <p className="mt-1 text-xs text-at-muted">{withheldNote}</p>
          </div>
        )}
      </div>
      {/* A route with cancellations but no arrivals still counts under Routes, so
          the strip can read a real 0 beside four dashes - and a filter that
          leaves only such routes makes that the whole strip. The dashes mean
          there is nothing to measure, not that the measurement is missing.
          Only without the verdict panel, whose own sentence says it already. */}
      {!verdict && data.events === 0 && (
        <p className="border-t border-at-border p-3 text-sm text-at-muted">
          {data.route_count === 0
            ? "No routes match, so there is nothing to summarise."
            : "None of these routes recorded an arrival, so the punctuality figures are blank rather than zero."}
        </p>
      )}
    </div>
  );
}
