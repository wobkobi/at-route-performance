// src/components/BusyRating.tsx
// Where a day ranks among the busiest on record: one sentence for the How busy page,
// and a cell for the home page's headline strip.

import { ChevronRight } from "@/components/icons";
import { cn } from "@/lib/cn";
import type { BusyStanding } from "@/lib/data";
import { formatCount, UNKNOWN_VALUE } from "@/lib/format";
import { headlineRank, ordinal, placeText } from "@/lib/vehicle/busy-rank";
import Link from "next/link";
import { Fragment, Suspense, type JSX } from "react";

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
 * The place itself, once ranked. A dash always says why there is no place.
 * @param props - Component props.
 * @param props.read - The ranking, already given its limited wait.
 * @returns The figure and notes.
 */
async function BusyPlace({ read }: Pick<BusyStatProps, "read">): Promise<JSX.Element> {
  const standing = await read;
  if (!standing) return <BusyFigure value={UNKNOWN_VALUE} notes={["Not available"]} />;
  const { ranks, projected, early } = standing;
  if (early) {
    return <BusyFigure value={UNKNOWN_VALUE} notes={["Too early to say"]} />;
  }
  const first = headlineRank(ranks);
  if (!first) return <BusyFigure value={UNKNOWN_VALUE} notes={["No other days to compare"]} />;
  // A projection is too rough to call a tie.
  const equal = first.tied && projected === null ? "equal " : "";
  const notes = [`${equal}busiest of ${formatCount(first.of)} ${first.group}`];
  if (projected !== null) notes.push(`Projected, about ${aboutCount(projected)} vehicles`);
  return <BusyFigure value={ordinal(first.place)} notes={notes} />;
}

/** The headline cell's reads and link. */
export interface BusyStatProps {
  /** The ranking, already given its limited wait. */
  read: Promise<BusyStanding | null>;
  /** The How busy page for the same day and filters. */
  href: string;
  /** Wrapper classes, such as a column span. */
  className?: string;
}

/**
 * The day's place among the busiest on record as a headline cell, opening the How busy page.
 * The place streams in, so ranking a running day never holds up the strip around it.
 * @param props - Component props.
 * @param props.read - The ranking, already given its limited wait.
 * @param props.href - The How busy page for the same day and filters.
 * @param props.className - Wrapper classes.
 * @returns The cell.
 */
export function BusyStat({ read, href, className }: BusyStatProps): JSX.Element {
  return (
    <Link href={href} className={cn("group -m-2 block p-2 hover:bg-at-shore-pale", className)}>
      <div className="at-eyebrow text-at-muted group-hover:text-at-shore">
        How busy
        <ChevronRight aria-hidden className="ml-0.5 inline h-3 w-3 align-baseline" />
      </div>
      <Suspense fallback={<BusyFigure value={UNKNOWN_VALUE} notes={["Loading"]} />}>
        <BusyPlace read={read} />
      </Suspense>
    </Link>
  );
}
