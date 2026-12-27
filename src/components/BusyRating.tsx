// src/components/BusyRating.tsx
// Where a day, week or month ranks among the busiest on record: one sentence for the How busy
// page, and a cell for the home page's headline strip.

import { ChevronRight } from "@/components/icons";
import { cn } from "@/lib/cn";
import type { BusyStanding } from "@/lib/data";
import { formatCount, UNKNOWN_VALUE } from "@/lib/format";
import {
  headlineRank,
  ordinal,
  placeText,
  type BusyRank,
  type PeriodStanding,
} from "@/lib/vehicle/busy-rank";
import Link from "next/link";
import { Fragment, Suspense, type JSX, type ReactNode } from "react";

/**
 * A projected total to print. A large one is rounded, since it is only an estimate, and up,
 * so it never reads as fewer vehicles than have already run.
 * @param projected - The projected vehicles.
 * @returns The figure to print.
 */
function aboutCount(projected: number): string {
  return formatCount(projected < 100 ? projected : Math.ceil(projected / 10) * 10);
}

/**
 * The day's place by vehicles that ran. A day under way is ranked on its projected total.
 * @param props - Component props.
 * @param props.read - The ranking, already given its limited wait.
 * @returns The sentence, or null with nothing to rank against or no ranking in time.
 */
export async function BusyRating({
  read,
}: {
  read: Promise<BusyStanding | null>;
}): Promise<JSX.Element | null> {
  const standing = await read;
  if (!standing) return null;
  const { ranks, projected, early } = standing;
  if (early) {
    return <p className="text-sm text-at-muted">Too early to say how busy today will be.</p>;
  }
  if (ranks.length === 0) return null;
  return (
    <p className="text-sm text-at-muted">
      {projected === null ? (
        "By vehicles that ran, this was the "
      ) : (
        <>
          Projected to reach about <strong className="text-at-ink">{aboutCount(projected)}</strong>{" "}
          vehicles, which would be the{" "}
        </>
      )}
      {ranks.map((r, i) => (
        <Fragment key={r.group}>
          {i > 0 && (i === ranks.length - 1 ? " and the " : ", the ")}
          <strong className="text-at-ink">
            {/* A projection is too rough to call a tie. */}
            {r.tied && projected === null && "equal "}
            {placeText(r.place)}
          </strong>{" "}
          of {formatCount(r.of)} {r.group}
        </Fragment>
      ))}
      .
    </p>
  );
}

/**
 * A headline figure with its notes, sized to match the strip's other cells.
 * @param props - Component props.
 * @param props.value - The figure.
 * @param props.notes - Lines under it.
 * @returns The figure and notes.
 */
function BusyFigure({ value, notes }: { value: string; notes: readonly string[] }): JSX.Element {
  return (
    <>
      <div className="at-figure text-2xl sm:text-3xl">{value}</div>
      {notes.map((note) => (
        <div key={note} className="text-xs text-at-muted">
          {note}
        </div>
      ))}
    </>
  );
}

/**
 * What a place is of, for the line under it: "busiest of 12 Sundays".
 * @param rank - The rank.
 * @param rough - Whether it rests on a projection, which is too rough to call a tie.
 * @returns The line.
 */
function placeNote(rank: BusyRank, rough = false): string {
  return `${rank.tied && !rough ? "equal " : ""}busiest of ${formatCount(rank.of)} ${rank.group}`;
}

/**
 * The day's place itself, once ranked. A dash always says why there is no place.
 * @param props - Component props.
 * @param props.read - The ranking, already given its limited wait.
 * @returns The figure and notes.
 */
async function DayPlace({ read }: { read: Promise<BusyStanding | null> }): Promise<JSX.Element> {
  const standing = await read;
  if (!standing) return <BusyFigure value={UNKNOWN_VALUE} notes={["Not available"]} />;
  const { ranks, projected, early, tooFew } = standing;
  if (early) {
    return <BusyFigure value={UNKNOWN_VALUE} notes={["Too early to say"]} />;
  }
  const first = tooFew ? null : headlineRank(ranks);
  if (!first) return <BusyFigure value={UNKNOWN_VALUE} notes={["Too few days to compare"]} />;
  const notes = [placeNote(first, projected !== null)];
  if (projected !== null) notes.push(`Projected, about ${aboutCount(projected)} vehicles`);
  return <BusyFigure value={ordinal(first.place)} notes={notes} />;
}

/**
 * A day's place for {@link BusyStat}. It streams in, so ranking a running day never holds up
 * the strip around it.
 * @param props - Component props.
 * @param props.read - The ranking, already given its limited wait.
 * @returns The figure and notes.
 */
export function BusyDayPlace({ read }: { read: Promise<BusyStanding | null> }): JSX.Element {
  return (
    <Suspense fallback={<BusyFigure value={UNKNOWN_VALUE} notes={["Loading"]} />}>
      <DayPlace read={read} />
    </Suspense>
  );
}

/**
 * A finished week or month's place for {@link BusyStat}.
 * @param props - Component props.
 * @param props.standing - The ranking.
 * @returns The figure and notes.
 */
export function BusyPeriodPlace({ standing }: { standing: PeriodStanding }): JSX.Element {
  const { rank, perDay } = standing;
  return (
    <BusyFigure
      value={ordinal(rank.place)}
      notes={[placeNote(rank), `About ${formatCount(perDay)} vehicles a day`]}
    />
  );
}

/** The headline cell's figure and link. */
export interface BusyStatProps {
  /** The place: {@link BusyDayPlace} or {@link BusyPeriodPlace}. */
  place: ReactNode;
  /** The page showing the same day or period, with its filters. */
  href: string;
  /** Wrapper classes, such as a column span. */
  className?: string;
}

/**
 * The place among the busiest on record as a headline cell, opening the page behind it.
 * @param props - Component props.
 * @param props.place - The figure and notes.
 * @param props.href - The page showing the same day or period, with its filters.
 * @param props.className - Wrapper classes.
 * @returns The cell.
 */
export function BusyStat({ place, href, className }: BusyStatProps): JSX.Element {
  return (
    <Link href={href} className={cn("group -m-2 block p-2 hover:bg-at-shore-pale", className)}>
      <div className="at-eyebrow text-at-muted group-hover:text-at-shore">
        How busy
        <ChevronRight aria-hidden className="ml-0.5 inline h-3 w-3 align-baseline" />
      </div>
      {place}
    </Link>
  );
}
