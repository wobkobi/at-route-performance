// src/components/BusyWeek.tsx
// The How busy page's week: each day's vehicles, most at once, trips and
// cancellations side by side, as a chart and a table linking to each day.

import { DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { EmptyState, NoRecords } from "@/components/ui/EmptyState";
import { Figure, FigureStrip } from "@/components/ui/FigureStrip";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { SwatchKey } from "@/components/ui/SwatchKey";
import { STILL_COUNTING, VEHICLE_COUNT_WAIT_MS } from "@/components/VehiclesSection";
import { getCancelledCount, getDayBusyness, getVehicleCounts, TODAY_REVALIDATE } from "@/lib/data";
import { readFallback } from "@/lib/db";
import { barPct, formatCount, UNKNOWN_VALUE } from "@/lib/format";
import { hoverTip, TIP_ANCHOR, type Tip } from "@/lib/hover-tip";
import type { Mode } from "@/lib/mode";
import { windowPhrase, type RangeNav } from "@/lib/page/range";
import { schoolFilterParam, type SchoolFilter } from "@/lib/school-bus";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { dayLinkParam } from "@/lib/time/day-url";
import { nzClockTime } from "@/lib/time/format";
import {
  nzServiceDayRange,
  serviceDatesInRange,
  serviceDayLabel,
  weekdayShort,
  type DateRange,
} from "@/lib/time/service-day";
import { buildHref, settleWithin } from "@/lib/utils";
import type { DayBusyness } from "@/lib/vehicle/concurrency";
import Link from "next/link";
import { after } from "next/server";
import type { JSX } from "react";

/** One day of the week. */
interface WeekDay {
  date: string;
  /** Null when the day's count failed or did not finish in time. */
  busy: DayBusyness | null;
  /** Whether the count failed, rather than ran out of time. */
  failed: boolean;
  cancelled: number | null;
}

/** Props for {@link BusyWeek}. */
export interface BusyWeekProps {
  range: DateRange;
  nav: RangeNav;
  /** The `period` param, or null for the last seven days. */
  period: string | null;
  mode: Mode | null;
  schools: SchoolFilter;
  /** Today's service date. */
  today: string;
}

/**
 * The week's figures, chart and table. Each day waits at most {@link VEHICLE_COUNT_WAIT_MS};
 * one cut off shows a dash and runs on after the response (`after`) to fill its cache.
 * @param props - Component props.
 * @param props.range - The week shown.
 * @param props.nav - The page's window controls.
 * @param props.period - The `period` param, or null for the last seven days.
 * @param props.mode - Mode filter, or null for every mode.
 * @param props.schools - Which school services count.
 * @param props.today - Today's service date.
 * @returns The sections, or why there are none.
 */
export async function BusyWeek({
  range,
  nav,
  period,
  mode,
  schools,
  today,
}: BusyWeekProps): Promise<JSX.Element> {
  const filter = { mode, schools };
  const filters = { mode: mode ?? undefined, school: schoolFilterParam(schools) };
  const dates = serviceDatesInRange(range).filter((d) => d >= DATA_START_DAY && d <= today);
  const busyReads = dates.map((date) =>
    getDayBusyness(date, filter, TODAY_REVALIDATE).catch(
      readFallback("day-busyness", "failed" as const),
    ),
  );
  const totalRead = getVehicleCounts(range, filter, TODAY_REVALIDATE).catch(
    readFallback("getVehicleCounts", null),
  );
  after(() => Promise.all([...busyReads, totalRead]));
  const [days, total] = await Promise.all([
    Promise.all(
      dates.map(async (date, i): Promise<WeekDay> => {
        const [read, cancelled] = await Promise.all([
          settleWithin(busyReads[i] ?? Promise.resolve(null), VEHICLE_COUNT_WAIT_MS),
          settleWithin(
            getCancelledCount(nzServiceDayRange(date), filter, TODAY_REVALIDATE).catch(
              readFallback("cancelled-count", null),
            ),
            VEHICLE_COUNT_WAIT_MS,
          ),
        ]);
        const failed = read === "failed";
        return { date, busy: failed ? null : read, failed, cancelled };
      }),
    ),
    settleWithin(totalRead, VEHICLE_COUNT_WAIT_MS),
  ]);

  const counted = days.flatMap((d) => (d.busy ? [{ date: d.date, busy: d.busy }] : []));
  const failed = days.some((d) => d.failed);
  if (days.length > 0 && counted.length === 0) {
    return (
      <EmptyState>
        {failed ? "The figures could not be read just now. Try again in a minute." : STILL_COUNTING}
      </EmptyState>
    );
  }
  if (counted.length === days.length && counted.every((d) => d.busy.vehicles === 0)) {
    return (
      <NoRecords range={range} nav={nav} todayHref={buildHref("/busy", filters)}>
        No vehicles recorded {windowPhrase(nav, period)}.
      </NoRecords>
    );
  }
  // A sum or a "busiest" over some of the days would be wrong, so both wait for every day.
  const complete = counted.length === days.length;
  const busiest = complete
    ? counted.reduce((a, b) => (b.busy.vehicles > a.busy.vehicles ? b : a))
    : null;
  const cancelled = days.every((d) => d.cancelled !== null)
    ? days.reduce((n, d) => n + (d.cancelled ?? 0), 0)
    : null;
  /**
   * The day view for one date, keeping the filters.
   * @param date - The service date.
   * @returns The href.
   */
  const hrefFor = (date: string): string =>
    buildHref("/busy", { day: dayLinkParam(date, today), ...filters });

  return (
    <div className="space-y-6">
      <FigureStrip className="lg:grid-cols-4">
        <Figure label="Different vehicles" note="each counted once">
          {total ? formatCount(total.BUS + total.TRAIN + total.FERRY) : UNKNOWN_VALUE}
        </Figure>
        <Figure
          label="Busiest day"
          note={busiest && `${formatCount(busiest.busy.vehicles)} vehicles`}
        >
          {busiest ? (
            <Link href={hrefFor(busiest.date)} className="at-link">
              {serviceDayLabel(busiest.date)}
            </Link>
          ) : (
            UNKNOWN_VALUE
          )}
        </Figure>
        <Figure label="Trips run">
          {complete ? formatCount(counted.reduce((n, d) => n + d.busy.trips, 0)) : UNKNOWN_VALUE}
        </Figure>
        <Figure label="Flagged cancelled">
          <Link
            href={buildHref("/cancellations", {
              window: "week",
              period: period ?? undefined,
              ...filters,
            })}
            className="at-link"
          >
            {cancelled === null ? UNKNOWN_VALUE : formatCount(cancelled)}
          </Link>
        </Figure>
      </FigureStrip>

      <section aria-labelledby="busy-days" className="space-y-3">
        <SectionHeading id="busy-days">Day by day</SectionHeading>
        <WeekChart days={days} today={today} hrefFor={hrefFor} />
        <DataTable caption="Each day's vehicles, most at once, trips and cancellations">
          <thead>
            <tr className="at-th-row">
              <th scope="col" className="p-3 text-left font-semibold">
                Day
              </th>
              <th scope="col" className="p-3 text-right font-semibold">
                Vehicles
              </th>
              <th scope="col" className="p-3 text-right font-semibold">
                Most at once
              </th>
              <th scope="col" className="p-3 text-right font-semibold">
                Trips
              </th>
              <th scope="col" className="hidden p-3 text-right font-semibold sm:table-cell">
                Flagged cancelled
              </th>
            </tr>
          </thead>
          <tbody>
            {days.toReversed().map(({ date, busy, cancelled: off }) => (
              <tr key={date} className={ROW_CLASS}>
                <th scope="row" className="p-3 text-left font-semibold">
                  <Link href={hrefFor(date)} className="at-link">
                    {serviceDayLabel(date)}
                  </Link>
                  {date === today && (
                    <span className="block text-xs font-normal text-at-muted sm:ml-2 sm:inline">
                      so far
                    </span>
                  )}
                </th>
                <td className="p-3 text-right tabular-nums">
                  {busy ? formatCount(busy.vehicles) : UNKNOWN_VALUE}
                </td>
                <td className="p-3 text-right tabular-nums">
                  {busy?.peak ? formatCount(busy.peak.count) : UNKNOWN_VALUE}
                  {busy?.peak && (
                    <span className="block text-xs text-at-muted sm:ml-2 sm:inline">
                      at{" "}
                      {nzClockTime(
                        new Date(
                          nzServiceDayRange(date).start.getTime() + busy.peak.minute * 60_000,
                        ),
                      )}
                    </span>
                  )}
                </td>
                <td className="p-3 text-right tabular-nums">
                  {busy ? formatCount(busy.trips) : UNKNOWN_VALUE}
                </td>
                <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                  {off === null ? UNKNOWN_VALUE : formatCount(off)}
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
        {!complete && (
          <p className="text-sm text-at-muted">
            {failed
              ? "Some days could not be read just now. Try again in a minute."
              : "Some days are still being counted. They show on a later visit."}
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * A day's hover card: the figures its row in the table holds.
 * @param day - The day.
 * @param today - Today's service date.
 * @returns The card.
 */
function dayTip(day: WeekDay, today: string): Tip {
  const { date, busy, failed, cancelled } = day;
  const title = `${serviceDayLabel(date)}${date === today ? ", so far" : ""}`;
  if (!busy) return { title, note: failed ? "Could not be read just now" : "Still counting" };
  return {
    title,
    rows: [
      {
        label: "Vehicles that ran",
        value: formatCount(busy.vehicles),
        swatch: "border border-at-shore bg-at-shore-pale",
      },
      ...(busy.peak
        ? [{ label: "Most at once", value: formatCount(busy.peak.count), swatch: "bg-at-shore" }]
        : []),
      { label: "Trips", value: formatCount(busy.trips) },
      ...(cancelled === null
        ? []
        : [{ label: "Flagged cancelled", value: formatCount(cancelled) }]),
    ],
  };
}

/**
 * A column per day from a zero baseline: its height is the vehicles that ran, and the darker
 * part the most out at once. A picture of the table beneath it, so it is hidden from the
 * accessibility tree and its links from the tab order.
 * @param props - Component props.
 * @param props.days - The week's days, earliest first.
 * @param props.today - Today's service date, whose column is still filling.
 * @param props.hrefFor - The link for a day's column.
 * @returns The chart.
 */
function WeekChart({
  days,
  today,
  hrefFor,
}: {
  days: readonly WeekDay[];
  today: string;
  hrefFor: (date: string) => string;
}): JSX.Element {
  const most = Math.max(1, ...days.map((d) => d.busy?.vehicles ?? 0));
  const timed = days.some((d) => d.busy?.peak);
  return (
    <Panel as="div" aria-hidden pad="lg">
      <SwatchKey
        className="mb-4"
        items={[
          {
            swatch: <span className="size-3 border border-at-shore bg-at-shore-pale" />,
            label: "Vehicles that ran",
          },
          ...(timed
            ? [{ swatch: <span className="size-3 bg-at-shore" />, label: "Most out at once" }]
            : []),
        ]}
      />
      <div className="flex gap-1 sm:gap-3">
        {days.map((day) => {
          const { date, busy } = day;
          return (
            <div
              key={date}
              className="min-w-0 flex-1 text-center"
              {...hoverTip(dayTip(day, today))}
            >
              <div className="flex h-48 flex-col justify-end border-b border-at-border sm:h-56">
                <span {...TIP_ANCHOR} className="text-xs text-at-ink tabular-nums">
                  {busy ? formatCount(busy.vehicles) : UNKNOWN_VALUE}
                </span>
                {busy && busy.vehicles > 0 && (
                  // 90%, so the tallest column leaves room for its own label.
                  <Link
                    href={hrefFor(date)}
                    tabIndex={-1}
                    className="flex w-full items-end border border-b-0 border-at-shore bg-at-shore-pale hover:opacity-80"
                    style={{ height: `${barPct((busy.vehicles / most) * 90, 1)}%` }}
                  >
                    {busy.peak && (
                      <span
                        className="block w-full bg-at-shore"
                        style={{ height: `${(busy.peak.count / busy.vehicles) * 100}%` }}
                      />
                    )}
                  </Link>
                )}
              </div>
              <p className="mt-1 text-xs leading-tight text-at-muted">
                {weekdayShort(date)} {Number(date.slice(8))}
                {date === today && <span className="block">so far</span>}
              </p>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
