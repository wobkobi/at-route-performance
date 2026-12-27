// src/components/VehiclesSection.tsx
// The home page's vehicles band: how many buses, trains and ferries ran the
// routes, over the page's window and since the archive began.

import { ModeIcon } from "@/components/ModeIcon";
import { SectionLink } from "@/components/SectionLink";
import { MoreLink } from "@/components/ui/MoreLink";
import {
  getBusyStanding,
  getDayBusyness,
  getVehicleCounts,
  getVehicleCountsAllTime,
  getVehicleTotalsByDay,
  TODAY_REVALIDATE,
  type BusyStanding,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { formatCount } from "@/lib/format";
import { MODES, modeWord, type Mode } from "@/lib/mode";
import { schoolFilterParam, type SchoolFilter } from "@/lib/school-bus";
import { DATA_START_SHORT } from "@/lib/time/data-start";
import { nzClockTime } from "@/lib/time/format";
import { nzServiceDayRange, serviceDayLabel, type DateRange } from "@/lib/time/service-day";
import { hourRangeClock, type HourRange } from "@/lib/time/time-of-day";
import { buildHref, settleWithin } from "@/lib/utils";
import type { DayTotal } from "@/lib/vehicle/busy-rank";
import type { CountedDay, DayBusyness } from "@/lib/vehicle/concurrency";
import type { VehicleCounts } from "@/lib/vehicle/counts";
import Link from "next/link";
import { after } from "next/server";
import { Suspense, type JSX, type ReactNode } from "react";

/**
 * The modes a filtered page shows: just the chosen one, or all three.
 * @param mode - Mode filter, or null for every mode.
 * @returns The modes in display order.
 */
export function vehicleModesShown(mode: Mode | null): readonly Mode[] {
  return mode ? [mode] : MODES;
}

/**
 * Coupled trains need a word: AT's feed puts each run on one unit, so a train
 * is counted by that unit and a unit coupled behind it is never seen.
 */
export const TRAIN_COUNT_NOTE =
  "Trains are counted by the unit carrying each trip; a unit coupled behind it is not seen.";

/**
 * How long a card waits for its count before showing {@link STILL_COUNTING}. A cold count
 * reads every day it covers from the raw arrivals, minutes on a cold disk, and the page's
 * stream cannot finish until every card has rendered. The count keeps running and fills
 * the day caches, so a later visit shows the figures.
 */
export const VEHICLE_COUNT_WAIT_MS = 12_000;

/** Shown in place of a card's figures while its count is still being read. */
export const STILL_COUNTING = "Still counting. The figures show on a later visit.";

/**
 * One span's figures: an eyebrow naming the span on a hairline, then a figure
 * per mode. Same shape as the fleet strip - a rule, a label, then the numbers -
 * so the two read as one set rather than as two kinds of container.
 * @param props - Component props.
 * @param props.eyebrow - The span the figures cover.
 * @param props.counts - Distinct vehicles per mode, or null while still being counted.
 * @param props.modes - Which modes to show.
 * @param props.children - A line under the figures.
 * @returns The column.
 */
function VehicleCard({
  eyebrow,
  counts,
  modes,
  children,
}: {
  eyebrow: string;
  counts: VehicleCounts | null;
  modes: readonly Mode[];
  children?: ReactNode;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-4 border-t border-at-border pt-4">
      <p className="at-eyebrow text-at-muted">{eyebrow}</p>
      {counts ? (
        <VehicleFigures counts={counts} modes={modes} />
      ) : (
        <p className="text-sm text-at-muted">{STILL_COUNTING}</p>
      )}
      {children}
    </div>
  );
}

/**
 * A figure per mode.
 * @param props - Component props.
 * @param props.counts - Distinct vehicles per mode.
 * @param props.modes - Which modes to show.
 * @returns The figures.
 */
function VehicleFigures({
  counts,
  modes,
}: {
  counts: VehicleCounts;
  modes: readonly Mode[];
}): JSX.Element {
  return (
    <dl className="grid grid-cols-3 gap-4">
      {modes.map((m) => (
        <div key={m} className="flex flex-col gap-1">
          <dt className="at-eyebrow flex items-center gap-1.5 text-at-muted">
            <ModeIcon mode={m} className="h-4 w-4" decorative />
            {modeWord(m, counts[m] !== 1)}
          </dt>
          <dd className="text-2xl font-ultra tracking-zero text-at-ink tabular-nums sm:text-3xl">
            {formatCount(counts[m])}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The day a card sums up, for its line on how busy it was. */
export interface BusyDay {
  /** Service date (`YYYY-MM-DD`). */
  date: string;
  /** The How busy page for the day, carrying the filters. */
  href: string;
  /** The day's reads, already running; null with a part of the day set. */
  reads: BusyReads | null;
}

/** What a day's ranking is made from, as running reads; null when one failed. */
export interface BusyReads {
  busy: Promise<CountedDay | null>;
  totals: Promise<DayTotal[] | null>;
  standing: Promise<BusyStanding | null>;
}

/**
 * Start the read of each finished day's vehicles, which {@link VehicleCards} keeps alive past
 * the response.
 * @param filter - The page's mode and school filter.
 * @param filter.mode - Mode filter, or null for every mode.
 * @param filter.schools - Which school services count.
 * @returns The running read, null when it failed.
 */
export function startVehicleTotals(filter: {
  mode: Mode | null;
  schools: SchoolFilter;
}): Promise<DayTotal[] | null> {
  return getVehicleTotalsByDay(filter, TODAY_REVALIDATE).catch(
    readFallback("vehicle-totals-by-day", null),
  );
}

/**
 * Start a day's activity and ranking, so the headline strip and {@link VehicleCards} share
 * one set of reads. The cards keep them alive past the response.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param filter - The page's mode and school filter.
 * @param filter.mode - Mode filter, or null for every mode.
 * @param filter.schools - Which school services count.
 * @param now - The request's clock.
 * @returns The running reads.
 */
export function startBusyReads(
  date: string,
  filter: { mode: Mode | null; schools: SchoolFilter },
  now: Date,
): BusyReads {
  const busy = getDayBusyness(date, filter, TODAY_REVALIDATE).catch(
    readFallback("day-busyness", null),
  );
  const totals = startVehicleTotals(filter);
  const standing = getBusyStanding(date, filter, { busy, totals }, now, TODAY_REVALIDATE).catch(
    readFallback("busy-standing", null),
  );
  return { busy, totals, standing };
}

/**
 * The most vehicles out at once on a day, with the time, for the end of a card's line.
 * @param props - Component props.
 * @param props.date - Service date (`YYYY-MM-DD`).
 * @param props.read - The day's activity, already given its limited wait.
 * @returns The phrase, or null when the count failed, is still running or found nothing.
 */
async function MostAtOnce({
  date,
  read,
}: {
  date: string;
  read: Promise<DayBusyness | null>;
}): Promise<JSX.Element | null> {
  const peak = (await read)?.peak;
  if (!peak) return null;
  const at = new Date(nzServiceDayRange(date).start.getTime() + peak.minute * 60_000);
  return (
    <>
      , with <strong className="text-at-ink">{formatCount(peak.count)}</strong> out at once at{" "}
      {nzClockTime(at)}
    </>
  );
}

/**
 * The finished day that ran the most vehicles on record, for the all-time card.
 * @param props - Component props.
 * @param props.read - Each finished day's vehicles, already given its limited wait.
 * @param props.hrefFor - The How busy page for a day, carrying the filters.
 * @returns The line, or null with no day read in time.
 */
async function BusiestDay({
  read,
  hrefFor,
}: {
  read: Promise<DayTotal[] | null>;
  hrefFor: (date: string) => string;
}): Promise<JSX.Element | null> {
  const days = ((await read) ?? []).filter((d) => d.vehicles > 0);
  if (days.length === 0) return null;
  const top = days.reduce((a, b) => (b.vehicles > a.vehicles ? b : a));
  return (
    <p className="text-sm text-at-muted">
      Busiest full day:{" "}
      <Link href={hrefFor(top.date)} className="at-link">
        {serviceDayLabel(top.date)}
      </Link>
      , with <strong className="text-at-ink">{formatCount(top.vehicles)}</strong> in all
    </p>
  );
}

/** The two counts behind {@link VehicleCards}, as running reads; null when a count failed. */
export interface VehicleCountReads {
  windowCount: Promise<VehicleCounts | null>;
  allTimeCount: Promise<VehicleCounts | null>;
}

/**
 * Start the two counts {@link VehicleCards} shows, so a page can begin them before
 * its own reads and hand them down rather than wait for the cards to render. The
 * window's count starts first, so its day reads hold the shared in-flight entries.
 * @param range - The window the page shows.
 * @param mode - Mode filter, or null for every mode.
 * @param schools - Which school services count.
 * @param hours - Part of the day to count, or null for all of it.
 * @returns The running reads.
 */
export function startVehicleCounts(
  range: DateRange,
  mode: Mode | null,
  schools: SchoolFilter,
  hours: HourRange | null = null,
): VehicleCountReads {
  const filter = { mode, schools };
  return {
    windowCount: getVehicleCounts(range, filter, TODAY_REVALIDATE, hours).catch(
      readFallback("getVehicleCounts", null),
    ),
    allTimeCount: getVehicleCountsAllTime(filter, TODAY_REVALIDATE, hours).catch(
      readFallback("getVehicleCountsAllTime", null),
    ),
  };
}

/**
 * The two vehicle cards, one for the page's window and one since the archive
 * began, under the page's filters, then the train note. With a part of the day
 * set, both count only vehicles on runs due in those hours. Each card waits at
 * most {@link VEHICLE_COUNT_WAIT_MS} for its count; one cut off by the wait
 * runs on after the response (`after`) to fill the day caches.
 * @param props - Component props.
 * @param props.range - The window the page shows.
 * @param props.label - How the window is named on its card ("Today", a date, a week).
 * @param props.mode - Mode filter, or null for every mode.
 * @param props.schools - Which school services count (default leave them out).
 * @param props.hours - Part of the day to count, or null/undefined for all of it.
 * @param props.live - Whether the window is the day still under way, so a range
 *   running to the day's end reads "to now".
 * @param props.counts - The counts, already started by the page ({@link startVehicleCounts});
 *   started here when absent.
 * @param props.busyDay - The day the window is, to add its total and most at once with a link
 *   to the How busy page. Left out with a part of the day set, which that page cannot show.
 * @param props.totals - Each finished day's vehicles, already started by the page
 *   ({@link startVehicleTotals}); started here when absent.
 * @returns The cards.
 */
export async function VehicleCards({
  range,
  label,
  mode,
  schools,
  hours = null,
  live = false,
  counts,
  busyDay,
  totals,
}: {
  range: DateRange;
  label: string;
  mode: Mode | null;
  schools: SchoolFilter;
  hours?: HourRange | null;
  live?: boolean;
  counts?: VehicleCountReads;
  busyDay?: BusyDay;
  totals?: Promise<DayTotal[] | null>;
}): Promise<JSX.Element> {
  const { windowCount, allTimeCount } = counts ?? startVehicleCounts(range, mode, schools, hours);
  const busyRead = busyDay?.reads?.busy ?? null;
  // Whole days only, so the busiest day is not named beside a part of the day.
  const totalsRead = hours
    ? null
    : (totals ?? busyDay?.reads?.totals ?? startVehicleTotals({ mode, schools }));
  const busyInTime = busyRead && settleWithin(busyRead, VEHICLE_COUNT_WAIT_MS);
  const totalsInTime = totalsRead && settleWithin(totalsRead, VEHICLE_COUNT_WAIT_MS);
  // Keep the function alive past the response until every count lands, so a count
  // cut off by the wait still fills the day caches for the next visit.
  after(() => Promise.all([windowCount, allTimeCount, totalsRead, busyDay?.reads?.standing]));
  const [inWindow, allTime] = await Promise.all([
    settleWithin(windowCount, VEHICLE_COUNT_WAIT_MS),
    settleWithin(allTimeCount, VEHICLE_COUNT_WAIT_MS),
  ]);
  const modes = vehicleModesShown(mode);
  /**
   * The eyebrow's suffix naming the part of the day, or nothing with none set.
   * All time passes false: every earlier day ran to its end, never "to now".
   * @param runsLive - Whether the span runs into the day still under way.
   * @returns E.g. ", 7am to 10am".
   */
  const within = (runsLive: boolean): string =>
    hours ? `, ${hourRangeClock(hours, runsLive)}` : "";
  return (
    <>
      <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
        <VehicleCard eyebrow={`${label}${within(live)}`} counts={inWindow} modes={modes}>
          {busyDay && !hours && inWindow && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p className="text-sm text-at-muted">
                <strong className="text-at-ink">
                  {formatCount(modes.reduce((n, m) => n + inWindow[m], 0))}
                </strong>{" "}
                in all
                {busyInTime && (
                  <Suspense fallback={null}>
                    <MostAtOnce date={busyDay.date} read={busyInTime} />
                  </Suspense>
                )}
              </p>
              <MoreLink href={busyDay.href}>How busy it was</MoreLink>
            </div>
          )}
        </VehicleCard>
        <VehicleCard
          eyebrow={`All time, since ${DATA_START_SHORT}${within(false)}`}
          counts={allTime}
          modes={modes}
        >
          {totalsInTime && (
            <Suspense fallback={null}>
              <BusiestDay
                read={totalsInTime}
                hrefFor={(day) =>
                  buildHref("/busy", {
                    day,
                    mode: mode ?? undefined,
                    school: schoolFilterParam(schools),
                  })
                }
              />
            </Suspense>
          )}
        </VehicleCard>
      </div>
      {modes.includes("TRAIN") && <p className="text-xs text-at-muted">{TRAIN_COUNT_NOTE}</p>}
    </>
  );
}

/**
 * The vehicles band's heading, linking to the hardest-worked vehicles board. It
 * sits outside the Suspense boundary so it never waits on the counts.
 * @param props - Component props.
 * @param props.href - The vehicles board, carrying the page's window and filters.
 * @returns The heading.
 */
export function VehiclesHeading({ href }: { href: string }): JSX.Element {
  return <SectionLink title="Vehicles on the routes" href={href} />;
}
