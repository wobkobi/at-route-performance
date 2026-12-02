"use client";
// src/components/PunctualityStat.tsx
// Render a punctuality breakdown of early, on-time, and late share bars.

import { PopoverPanel, usePopover, type PopoverPanelProps } from "@/components/ui/Popover";
import { cn } from "@/lib/cn";
import { onTimeWindowSentence } from "@/lib/copy";
import { barPct, formatDelay, formatDuration, formatPct } from "@/lib/format";
import {
  CANCELLED_EXCLUDED_COPY,
  CANCELLED_SPLIT_COPY,
  type CancellationBasis,
} from "@/lib/on-time";
import { useRef, type JSX, type ReactNode } from "react";

/** The average "off by" magnitude split into the two sides it is built from. */
interface OffBySplit {
  /** Signed (net) average deviation in seconds, the two sides subtracted. */
  net: number;
  /** Average absolute deviation in seconds, the two sides added. */
  magnitude: number;
  /** Seconds of lateness per arrival. */
  late: number;
  /** Seconds of earliness per arrival. */
  early: number;
  /** The late side's share of the magnitude, for the bar. */
  latePct: number;
  /** The early side's share, for the bar. */
  earlyPct: number;
}

/**
 * Split the average "off by" magnitude into the lateness and the earliness it is
 * built from, per arrival.
 *
 * Exact rather than estimated, and it needs nothing beyond the two means already
 * stored. Writing `P` for the total of every late-side deviation and `N` for the
 * total of every early-side one over `n` arrivals, the net mean is `(P - N) / n`
 * and the magnitude mean is `(P + N) / n`. Add the two means and halve for
 * `P / n`; subtract and halve for `N / n`. So the halves sum to the magnitude
 * and differ by the net, which is what the rows under the bar show.
 *
 * Sides are the timetable's, not the on-time window's: a run 30 seconds late is
 * inside the window and still counts on the late side.
 * @param net - Signed average deviation in seconds (negative early, positive late), or null.
 * @param magnitude - Average absolute deviation in seconds, or null.
 * @returns The split, or null when either mean is missing.
 */
function offBySplit(net: number | null, magnitude: number | null): OffBySplit | null {
  if (net == null || magnitude == null) return null;
  // Clamped because the two means are computed independently: a pair where the
  // net exceeds the magnitude has no real split, and must not draw as a
  // negative width.
  const late = Math.max(0, (magnitude + net) / 2);
  const early = Math.max(0, (magnitude - net) / 2);
  const total = late + early;
  const latePct = total > 0 ? (late / total) * 100 : 0;
  const earlyPct = total > 0 ? (early / total) * 100 : 0;
  return { net, magnitude, late, early, latePct, earlyPct };
}

/** The on-time split + averages behind a punctuality KPI. */
export interface PunctualityBreakdown {
  on_time_pct: number | null;
  early_pct: number | null;
  late_pct: number | null;
  /** Signed (net) average deviation in seconds. */
  avg_delay_sec: number | null;
  /** Average absolute deviation in seconds (the "off by" magnitude). */
  avg_abs_delay_sec: number | null;
  /** Route mode for the net-average "on time" wording (omit for the fleet). */
  mode?: string;
  /**
   * Whether the cancellation penalty is inside these percentages. Required, and
   * deliberately not defaulted: the footnote states which it is, and a default
   * would let a surface keep the wrong claim by saying nothing. Every stop figure
   * is `"excluded"`; see {@link CANCELLED_SPLIT_COPY}.
   */
  cancellations: CancellationBasis;
}

/** Props for {@link PunctualityStat}. */
export interface PunctualityStatProps {
  /** KPI caption, e.g. "On time" or "Avg off by". */
  label: string;
  /** Pre-formatted KPI value. */
  value: string;
  /** Numbers shown in the click-to-open breakdown. */
  breakdown: PunctualityBreakdown;
  /**
   * Which detail to reveal: `split` shows the on-time/early/late share (for the
   * On-time card); `average` contrasts the net average with the "off by"
   * magnitude (for the Avg-off-by card). Keeps the two heroes' popovers distinct.
   */
  variant: "split" | "average";
  /**
   * Card size: `lg` for the route page heroes, `sm` for a KPI strip inside a
   * bordered box, `md` for the home strip, whose figures carry the page now that
   * the box around them has gone.
   */
  size?: "sm" | "md" | "lg";
  /** Drop the card's own border so it can sit inside a shared KPI box. */
  bare?: boolean;
}

/**
 * A row under a bar: a coloured swatch matching one of its segments, a label,
 * and that segment's figure.
 * @param root0 - Row props.
 * @param root0.colour - Tailwind background class for the swatch.
 * @param root0.label - Band or side name.
 * @param root0.value - Pre-formatted figure, a share or a duration.
 * @returns The row element.
 */
function BandRow({
  colour,
  label,
  value,
}: {
  colour: string;
  label: string;
  value: string;
}): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", colour)} />
      <span className="flex-1 text-at-muted">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}

/**
 * A figure the two halves add up to or cancel down to. No swatch: it is not a
 * segment of the bar, so it does not sit under one of its colours.
 * @param root0 - Row props.
 * @param root0.label - What the figure is.
 * @param root0.value - Pre-formatted figure.
 * @returns The row element.
 */
function TotalRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-at-muted">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}

/**
 * The Avg-off-by popover's body: the card's own figure, then the bar that takes
 * it apart into the lateness and the earliness it is built from (see
 * {@link offBySplit}), then what those two cancel down to.
 *
 * Read top to bottom it is a sentence - off by this much, of which this much
 * late and this much early, which balances out to this - so the rows can be
 * named in a couple of words each and the arithmetic needs no symbols.
 *
 * A bar of shares rather than of the bands the on-time card draws: these two
 * figures are means, so no reading belongs to one bucket or another, and what a
 * reader cannot see from a single average is which way a route misses.
 *
 * Every caller reads both means off one summary row, so they are known together
 * and a missing pair means nothing arrived - which is what the empty state says.
 * @param props - Component props.
 * @param props.net - Signed (net) average deviation in seconds, or null when nothing arrived.
 * @param props.magnitude - Average absolute deviation in seconds, or null when nothing arrived.
 * @returns The popover body.
 */
function AverageDetail({
  net,
  magnitude,
}: {
  net: number | null;
  magnitude: number | null;
}): JSX.Element {
  const split = offBySplit(net, magnitude);
  return (
    <>
      <p className="at-eyebrow text-at-muted">Of the typical arrival</p>
      {split === null ? (
        <p className="mt-2 text-sm text-at-muted">
          No arrivals were recorded in this window, so there is nothing to average.
        </p>
      ) : (
        <>
          {/* Neither total applies the on-time window: a route that runs as early as it runs
              late balances near zero, and "on time" above a magnitude of 9m would contradict it. */}
          <div className="mt-2 text-sm">
            {/* The card's own label, so the breakdown names the figure it explains. */}
            <TotalRow label="Avg off by" value={formatDuration(split.magnitude)} />
          </div>
          {/* What that figure is made of. The two halves always fill the bar, so its balance
              says which way the typical miss went - not how big it was, which is the figure
              above. Drawn only when there is a miss to split: at zero on both halves an empty
              bar would read as no data rather than as running to the minute. */}
          {split.magnitude > 0 && (
            <div className="mt-2 flex h-2 overflow-hidden bg-at-bg">
              <span className="bg-at-late" style={{ width: `${barPct(split.latePct)}%` }} />
              <span
                className="bg-at-early-strong"
                style={{ width: `${barPct(split.earlyPct)}%` }}
              />
            </div>
          )}
          <div className="mt-2 space-y-1 text-sm">
            <BandRow
              colour="bg-at-late"
              label="From running late"
              value={formatDuration(split.late)}
            />
            <BandRow
              colour="bg-at-early-strong"
              label="From running early"
              value={formatDuration(split.early)}
            />
          </div>
          <div className="mt-2 text-sm">
            <TotalRow label="On balance" value={formatDelay(split.net, { thresholdSec: 0 })} />
          </div>
          <p className="mt-2 text-xs leading-snug text-at-muted">
            Late plus early makes the off-by figure; late minus early makes the balance.
          </p>
        </>
      )}
    </>
  );
}

/**
 * A KPI card that opens a punctuality breakdown on click - the on-time / early /
 * late split plus the net average and the average "off by". Explains why a high
 * off-schedule share can sit beside a near-zero net average (earlies and lates
 * cancel). Other (non-punctuality) KPIs stay plain.
 * @param props - Component props.
 * @param props.label - KPI caption.
 * @param props.value - Pre-formatted KPI value.
 * @param props.breakdown - The on-time split + averages.
 * @param props.variant - Which detail to reveal (`split` or `average`).
 * @param props.size - Card size (`lg` route heroes, `md` the home strip, `sm` inside a bordered strip).
 * @param props.bare - Drop the card's own border (for a shared KPI box).
 * @returns The clickable KPI card with its popover.
 */
export function PunctualityStat({
  label,
  value,
  breakdown,
  variant,
  size = "lg",
  bare = false,
}: PunctualityStatProps): JSX.Element {
  return (
    <div
      className={cn(
        "relative bg-at-surface",
        bare ? "" : "border border-at-border",
        STAT_PAD[size],
      )}
    >
      {/* Card text stays plain (selectable); only the info button opens the popover. */}
      <div className="at-eyebrow flex items-center gap-1 text-at-muted">
        {label}
        <PunctualityInfo label={label} breakdown={breakdown} variant={variant} />
      </div>
      <span className={cn("at-figure block", STAT_TEXT[size])}>{value}</span>
    </div>
  );
}

/** Cell padding per {@link PunctualityStatProps.size}. */
const STAT_PAD = { lg: "p-4", md: "", sm: "p-3" } as const;

/** Figure size per {@link PunctualityStatProps.size}. */
const STAT_TEXT = { lg: "text-2xl", md: "text-2xl sm:text-3xl", sm: "text-xl" } as const;

/**
 * A plain figure with no breakdown behind it, padded and sized like a bare
 * {@link PunctualityStat} so the two sit side by side in one strip.
 * @param props - Component props.
 * @param props.label - What it counts.
 * @param props.size - Cell size, matching the stats beside it.
 * @param props.note - A line under the value, such as what it covers.
 * @param props.info - An {@link InfoPopover} beside the label, explaining the figure.
 * @param props.children - The value.
 * @returns The cell.
 */
export function StatCell({
  label,
  size = "lg",
  note,
  info,
  children,
}: {
  label: string;
  note?: ReactNode;
  info?: ReactNode;
  size?: NonNullable<PunctualityStatProps["size"]>;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className={cn(STAT_PAD[size], info && "relative")}>
      <div className="at-eyebrow flex items-center gap-1 text-at-muted">
        {label}
        {info}
      </div>
      <span className={cn("at-figure block", STAT_TEXT[size])}>{children}</span>
      {note && <p className="mt-0.5 text-xs text-at-muted">{note}</p>}
    </div>
  );
}

/** Props for {@link PunctualityInfo}. */
export interface PunctualityInfoProps {
  /** Caption the button and popover are named after. */
  label: string;
  /** Numbers shown in the popover. */
  breakdown: PunctualityBreakdown;
  /** Which detail to reveal; see {@link PunctualityStatProps.variant}. */
  variant: "split" | "average";
  /** Extra content under the split's footnote, such as the verdict scale. */
  extra?: ReactNode;
}

/**
 * The info button and the breakdown popover it opens. The popover anchors to
 * the nearest positioned ancestor, so the caller decides where it drops from by
 * making that container `relative`.
 * @param props - Component props.
 * @param props.label - Caption the button and popover are named after.
 * @param props.breakdown - The on-time split + averages.
 * @param props.variant - Which detail to reveal (`split` or `average`).
 * @param props.extra - Extra content under the split's footnote.
 * @returns The button and, while open, the popover.
 */
export function PunctualityInfo({
  label,
  breakdown,
  variant,
  extra,
}: PunctualityInfoProps): JSX.Element {
  const {
    on_time_pct,
    early_pct,
    late_pct,
    avg_delay_sec,
    avg_abs_delay_sec,
    mode,
    cancellations,
  } = breakdown;
  return (
    <InfoPopover label={label}>
      {variant === "split" ? (
        <>
          <p className="at-eyebrow text-at-muted">Of all arrivals</p>
          {on_time_pct == null ? (
            /* An unknown share is said in words: a bar drawn at 0% would read
               as nothing arriving on time rather than nothing being known, and
               would contradict the dashes in the rows beside it. */
            <p className="mt-2 text-sm text-at-muted">
              No arrivals were recorded in this window, so there is no split to show.
            </p>
          ) : (
            <>
              {/* Stacked share bar: on time / late / early. */}
              <div className="mt-2 flex h-2 overflow-hidden bg-at-bg">
                <span className="bg-at-ontime" style={{ width: `${barPct(on_time_pct)}%` }} />
                <span className="bg-at-late" style={{ width: `${barPct(late_pct)}%` }} />
                <span className="bg-at-early-strong" style={{ width: `${barPct(early_pct)}%` }} />
              </div>
              <div className="mt-2 space-y-1 text-sm">
                <BandRow colour="bg-at-ontime" label="On time" value={formatPct(on_time_pct)} />
                <BandRow colour="bg-at-late" label="Late" value={formatPct(late_pct)} />
                <BandRow colour="bg-at-early-strong" label="Early" value={formatPct(early_pct)} />
              </div>
            </>
          )}
          <p className="mt-2 text-xs leading-snug text-at-muted">
            {onTimeWindowSentence(mode)}{" "}
            {cancellations === "counted" ? CANCELLED_SPLIT_COPY : CANCELLED_EXCLUDED_COPY}
          </p>
          {extra}
        </>
      ) : (
        <AverageDetail net={avg_delay_sec} magnitude={avg_abs_delay_sec} />
      )}
    </InfoPopover>
  );
}

/**
 * An info button beside a figure's label and the breakdown popover it opens. The popover
 * anchors to the nearest positioned ancestor, so the caller makes that container `relative`.
 * @param props - Component props.
 * @param props.label - Caption the button and popover are named after.
 * @param props.align - Edge of the anchor the panel lines up with from `sm` up; `end` keeps a
 *   right-hand cell's panel on screen.
 * @param props.panelClassName - Extra panel classes, such as a breakpoint that flips the edge.
 * @param props.children - The popover's content.
 * @returns The button and, while open, the popover.
 */
export function InfoPopover({
  label,
  align,
  panelClassName,
  children,
}: {
  label: string;
  align?: PopoverPanelProps["align"];
  panelClassName?: string;
  children: ReactNode;
}): JSX.Element {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popover = usePopover(buttonRef);
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={popover.toggle}
        onKeyDown={popover.onKeyDown}
        aria-expanded={popover.open}
        aria-controls={popover.panelId}
        aria-label={`${label} breakdown`}
        className="hit-44 cursor-pointer text-at-muted transition-colors hover:text-at-ink"
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor" aria-hidden>
          <path d="M8 1.5A6.5 6.5 0 1 0 8 14.5 6.5 6.5 0 0 0 8 1.5Zm.8 9.7H7.2V7h1.6Zm0-5.2H7.2V4.8h1.6Z" />
        </svg>
      </button>

      {/* A phone gets a sheet across the bottom of the viewport rather than a
          256px panel anchored to the card: anchored, a right-hand KPI pushes
          most of it off screen, and there is nowhere on a 390px viewport for it
          to flip to. */}
      <PopoverPanel
        popover={popover}
        role="group"
        label={`${label} breakdown`}
        align={align}
        className={cn("p-3 sm:w-64", panelClassName)}
      >
        {children}
      </PopoverPanel>
    </>
  );
}
