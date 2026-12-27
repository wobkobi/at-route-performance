// src/app/busy/page.tsx
// How busy: one service day's activity. How many vehicles ran, how many were out
// at once and when, the same hour by hour beside the on-time share, then the day
// by type and by route. One read supplies every vehicle figure, so they agree.

import { BusyChart, type BusyHour } from "@/components/BusyChart";
import { BusyRating } from "@/components/BusyRating";
import { BusyWeek } from "@/components/BusyWeek";
import { DatePicker } from "@/components/date/DatePicker";
import { RangeControls } from "@/components/date/RangeControls";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { SchoolBusToggle } from "@/components/filter/SchoolBusToggle";
import { LoadingBlock } from "@/components/Loading";
import { ModeIcon } from "@/components/ModeIcon";
import { DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { EmptyState, NoRecords } from "@/components/ui/EmptyState";
import { Figure, FigureStrip } from "@/components/ui/FigureStrip";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import { SectionHeading } from "@/components/ui/SectionHeading";
import {
  STILL_COUNTING,
  TRAIN_COUNT_NOTE,
  VEHICLE_COUNT_WAIT_MS,
} from "@/components/VehiclesSection";
import {
  archiveIsEmpty,
  getBusyStanding,
  getCancelledCount,
  getDayBusyness,
  getEarliestDataDay,
  getLatestEventDate,
  getOnTimeByHour,
  getRouteNames,
  getVehicleCounts,
  getVehicleTotalsByDay,
  TODAY_REVALIDATE,
  worstStopRouteIds,
  type HourOnTime,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import { formatCount, formatPct, UNKNOWN_VALUE } from "@/lib/format";
import { onARun } from "@/lib/live-routes";
import { MODE_NOUN, parseMode, type Mode } from "@/lib/mode";
import { pageMetadata } from "@/lib/og";
import { routeHref } from "@/lib/page/hrefs";
import { resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import {
  dayRangeNav,
  parseRangeWindow,
  periodForCarriedDay,
  periodRangeNav,
  windowPhrase,
  type RangeNav,
  type RangeWindow,
} from "@/lib/page/range";
import { parseSchoolFilter, schoolFilterParam, type SchoolFilter } from "@/lib/school-bus";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { nzClockTime, soFarPhrase } from "@/lib/time/format";
import { requestNow } from "@/lib/time/request-now";
import {
  MS_PER_HOUR,
  nzHourLabel,
  nzLocalHour,
  nzServiceDayRange,
  nzServiceDayString,
  serviceDayLabel,
  shiftDays,
  type DateRange,
} from "@/lib/time/service-day";
import { buildHref, settleWithin, stripUnset } from "@/lib/utils";
import type { CountedDay, Peak } from "@/lib/vehicle/concurrency";
import type { VehicleCounts } from "@/lib/vehicle/counts";
import type { Metadata } from "next";
import Link from "next/link";
import { after } from "next/server";
import { Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

export const metadata: Metadata = pageMetadata({
  path: "/busy",
  title: "How busy",
  description:
    "How many of Auckland's buses, trains and ferries ran in a day, how many were out at once, and which hours were busiest.",
});

/** Arrivals an hour needs before it can be named the least on time. */
const MIN_HOUR_ARRIVALS = 100;

/** The window tabs offered. A month would read thirty days of arrivals on a cold cache. */
const WINDOWS: readonly RangeWindow[] = ["day", "week"];

/** Query params for the How busy page. */
interface BusySearchParams {
  window?: string;
  day?: string;
  period?: string;
  /** The day the shown one is compared with. */
  vs?: string;
  mode?: string;
  school?: string;
}

/** What the page's sections share. */
interface BusyView {
  serviceDate: string;
  range: DateRange;
  nav: Extract<RangeNav, { window: "day" }>;
  /** The `day` param links carry; undefined for today. */
  linkDay: string | undefined;
  /** The day compared with, or null for none. */
  against: string | null;
  mode: Mode | null;
  schools: SchoolFilter;
  /** The request's clock. */
  now: Date;
}

/**
 * How busy page.
 * @param root0 - Page props.
 * @param root0.searchParams - The view (`window`, `day`, `period`), the day compared with
 *   (`vs`) and the filters (`mode`, `school`).
 * @returns Page markup.
 */
export default async function BusyPage({
  searchParams,
}: {
  searchParams?: Promise<BusySearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const now = await requestNow();
  const today = nzServiceDayString(now);
  clampDayParam("/busy", sp, today);
  dropTodayParam("/busy", sp, today);
  const mode = parseMode(sp.mode);
  const schools = parseSchoolFilter(sp.school);
  const filters = { mode: mode ?? undefined, school: schoolFilterParam(schools) };
  // Anything but a week is a day: a month carried over from another page has no view here.
  const week = parseRangeWindow(sp.window) === "week";
  const [shown, earliest, latest] = await Promise.all([
    resolveShownDay(resolveRequestedDay(sp.day), today),
    getEarliestDataDay(1),
    week ? getLatestEventDate() : null,
  ]);
  const weekView = week
    ? periodRangeNav(
        "/busy",
        "week",
        periodForCarriedDay("week", sp.period, sp.day, today),
        latest ?? now,
        earliest,
        today,
      )
    : null;
  const nav = dayRangeNav(shown, earliest, today);
  const linkDay = dayLinkParam(shown.serviceDate, today);
  const requestedVs = resolveRequestedDay(sp.vs);
  const against =
    requestedVs !== null &&
    requestedVs !== shown.serviceDate &&
    requestedVs >= nav.calendar.minDay &&
    requestedVs <= today
      ? requestedVs
      : null;
  const view = weekView
    ? { window: "week", period: weekView.period ?? undefined }
    : { day: linkDay, vs: against ?? undefined };

  return (
    <main className="space-y-4">
      <PageHeader
        title="How busy"
        subtitle="How many vehicles ran, how many were out at once, and which hours were busiest."
        actions={<RangeControls basePath="/busy" nav={weekView?.nav ?? nav} windows={WINDOWS} />}
      />

      <div className="flex flex-wrap items-center gap-3">
        <ModeFilter
          active={mode}
          basePath="/busy"
          preservedParams={stripUnset({ ...view, school: filters.school })}
        />
        <SchoolBusToggle
          value={schools}
          basePath="/busy"
          preservedParams={stripUnset({ ...view, mode: filters.mode })}
        />
        {!weekView && (
          <div className="flex items-center gap-1 text-sm">
            {/* Named again inside the button, which is read out on its own. */}
            <span aria-hidden className="text-at-muted">
              Compare with
            </span>
            <DatePicker
              // Remounted on a new day, so the calendar opens on the date it names.
              key={against ?? shown.serviceDate}
              mode="day"
              dayParam="vs"
              excludeDay={shown.serviceDate}
              calendar={{
                ...nav.calendar,
                from: against ?? shown.serviceDate,
                to: against ?? shown.serviceDate,
              }}
              basePath="/busy"
              preservedParams={stripUnset({ day: linkDay, ...filters })}
              hint="Choose a day to compare with"
              className="px-2 py-1 font-semibold tabular-nums"
            >
              <span className="sr-only">Compare with </span>
              {against ? serviceDayLabel(against) : "another day"}
            </DatePicker>
            {against && (
              <Link
                href={buildHref("/busy", { day: linkDay, ...filters })}
                scroll={false}
                className="at-link"
              >
                Stop comparing
              </Link>
            )}
          </div>
        )}
      </div>

      <Suspense
        key={`${weekView ? `week:${weekView.period}` : shown.serviceDate}:${against}:${mode ?? "all"}:${schools}`}
        fallback={<LoadingBlock label="Counting the vehicles" />}
      >
        {weekView ? (
          <BusyWeek
            range={weekView.range}
            nav={weekView.nav}
            period={weekView.period}
            mode={mode}
            schools={schools}
            today={today}
          />
        ) : (
          <BusyBody
            view={{
              serviceDate: shown.serviceDate,
              range: shown.range,
              nav,
              linkDay,
              against,
              mode,
              schools,
              now,
            }}
          />
        )}
      </Suspense>

      <p className="text-xs text-at-muted">
        A vehicle is out while it is on a trip, from its first recorded stop to its last, so one
        waiting between trips is not counted and the figures are close rather than exact.
        {(mode === null || mode === "FERRY") &&
          " Ferries are left out of the at-once figures: AT often records a ferry trip at only one stop, so how long it was out is not known."}
        {!weekView &&
          nav.isToday &&
          " Today's figures can still rise. The projection takes the share of vehicles usually out by this time on recent weekdays or weekends. On a trip now comes from AT's live feed, which counts vehicles differently and includes ferries, so it can be above the most at once."}
        {(mode === null || mode === "TRAIN") && ` ${TRAIN_COUNT_NOTE}`}
      </p>
    </main>
  );
}

/**
 * The day's figures, chart and tables. The vehicle read is given a limited wait: a cold
 * past day is a full scan, and the page's stream cannot finish until this renders. One cut
 * off runs on after the response (`after`) and fills the cache for the next visit.
 * @param props - Component props.
 * @param props.view - The day and filters shown.
 * @returns The sections, or why there are none.
 */
async function BusyBody({ view }: { view: BusyView }): Promise<JSX.Element> {
  const { serviceDate, range, nav, linkDay, against, mode, schools, now } = view;
  const filter = { mode, schools };
  const busyRead = getDayBusyness(serviceDate, filter, TODAY_REVALIDATE).catch(
    readFallback("day-busyness", "failed" as const),
  );
  const onTimeRead = getOnTimeByHour(serviceDate, filter, TODAY_REVALIDATE).catch(
    readFallback("on-time-by-hour", "failed" as const),
  );
  const before = shiftDays(serviceDate, -7);
  const beforeRead =
    nav.isToday || against || before < DATA_START_DAY
      ? Promise.resolve(null)
      : getVehicleCounts(nzServiceDayRange(before), filter, TODAY_REVALIDATE).catch(
          readFallback("getVehicleCounts", null),
        );
  const againstRead = against
    ? getDayBusyness(against, filter, TODAY_REVALIDATE).catch(readFallback("day-busyness", null))
    : Promise.resolve(null);
  const totalsRead = getVehicleTotalsByDay(filter, TODAY_REVALIDATE).catch(
    readFallback("vehicle-totals-by-day", null),
  );
  const standingRead = getBusyStanding(
    serviceDate,
    filter,
    { busy: busyRead.then((b) => (b === "failed" ? null : b)), totals: totalsRead },
    now,
    TODAY_REVALIDATE,
  ).catch(readFallback("busy-standing", null));
  const cancelledRead = getCancelledCount(range, filter, TODAY_REVALIDATE).catch(
    readFallback("cancelled-count", null),
  );
  after(() => Promise.all([busyRead, onTimeRead, beforeRead, againstRead, standingRead]));
  const standingInTime = settleWithin(standingRead, VEHICLE_COUNT_WAIT_MS);
  // Every wait starts here, so the sections streamed later do not add their own to it.
  const onTimeInTime = settleWithin(onTimeRead, VEHICLE_COUNT_WAIT_MS);
  const beforeInTime = settleWithin(beforeRead, VEHICLE_COUNT_WAIT_MS);
  const [busy, cancelled, other, otherCancelled] = await Promise.all([
    settleWithin(busyRead, VEHICLE_COUNT_WAIT_MS),
    settleWithin(cancelledRead, VEHICLE_COUNT_WAIT_MS),
    settleWithin(againstRead, VEHICLE_COUNT_WAIT_MS),
    against
      ? settleWithin(
          getCancelledCount(nzServiceDayRange(against), filter, TODAY_REVALIDATE).catch(
            readFallback("cancelled-count", null),
          ),
          VEHICLE_COUNT_WAIT_MS,
        )
      : null,
  ]);
  if (busy === null) return <EmptyState>{STILL_COUNTING}</EmptyState>;
  if (busy === "failed") {
    return <EmptyState>The figures could not be read just now. Try again in a minute.</EmptyState>;
  }
  const filters = { mode: mode ?? undefined, school: schoolFilterParam(schools) };
  if (busy.vehicles === 0) {
    return (
      <NoRecords range={range} nav={nav} todayHref={buildHref("/busy", filters)}>
        No vehicles recorded {windowPhrase(nav, null)}.
      </NoRecords>
    );
  }
  const names = await getRouteNames(busy.routes.map((r) => r.routeId));
  const againstLabel = against
    ? `${serviceDayLabel(against)}${against === nzServiceDayString(now) ? " so far" : ""}`
    : undefined;
  /**
   * The compared day's figure, for the note under the shown day's.
   * @param n - The figure, or null when it was not read in time.
   * @returns E.g. "930 on Sat 26 Dec", or null without one.
   */
  const versus = (n: number | null | undefined): string | null =>
    againstLabel && n != null ? `${formatCount(n)} on ${againstLabel}` : null;
  // Timed to the count, which can be behind the clock.
  const soFar = nav.isToday ? soFarPhrase(range.end, new Date(busy.asOf)) : null;
  const chart = {
    againstLabel: other ? againstLabel : undefined,
    against: other && against ? chartHours(other, nzServiceDayRange(against), now, null) : null,
  };

  return (
    <div className="space-y-6">
      <FigureStrip className={nav.isToday ? undefined : "lg:grid-cols-4"}>
        <Figure
          label="Vehicles ran"
          note={
            againstLabel ? (
              [soFar, versus(other?.vehicles)].filter(Boolean).join(", ")
            ) : soFar ? (
              soFar
            ) : (
              <Suspense fallback={null}>
                <WeekBefore read={beforeInTime} vehicles={busy.vehicles} />
              </Suspense>
            )
          }
        >
          {formatCount(busy.vehicles)}
        </Figure>
        <Figure
          label="Most at once"
          note={
            busy.peak &&
            [`at ${peakClock(range, busy.peak)}`, versus(other?.peak?.count)]
              .filter(Boolean)
              .join(", ")
          }
        >
          {busy.peak ? formatCount(busy.peak.count) : UNKNOWN_VALUE}
        </Figure>
        <Figure label="Trips run" note={versus(other?.trips)}>
          {formatCount(busy.trips)}
        </Figure>
        <Figure label="Flagged cancelled" note={versus(otherCancelled)}>
          <Link
            href={buildHref("/cancellations", { day: linkDay, ...filters })}
            className="at-link"
          >
            {cancelled === null ? UNKNOWN_VALUE : formatCount(cancelled)}
          </Link>
        </Figure>
        {nav.isToday && (
          <Figure label="On a trip now" note="by AT's live feed">
            <Link href={buildHref("/live", { mode: filters.mode })} className="at-link">
              <Suspense fallback={UNKNOWN_VALUE}>
                <LiveNow mode={mode} schools={schools} />
              </Suspense>
            </Link>
          </Figure>
        )}
      </FigureStrip>

      <Suspense fallback={null}>
        <BusyRating read={standingInTime} />
      </Suspense>

      {against && !other && (
        <p className="text-sm text-at-muted">
          {serviceDayLabel(against)} could not be counted in time. It shows on a later visit.
        </p>
      )}

      {busy.peak && (
        <section aria-labelledby="busy-hours" className="space-y-3">
          <SectionHeading id="busy-hours">Hour by hour</SectionHeading>
          <Suspense
            fallback={
              <BusyChart
                hours={withAgainst(chartHours(busy, range, now, null), chart.against)}
                showOnTime={false}
                againstLabel={chart.againstLabel}
              />
            }
          >
            <HourSection busy={busy} range={range} now={now} read={onTimeInTime} {...chart} />
          </Suspense>
        </section>
      )}

      {mode === null && (
        <section aria-labelledby="busy-types" className="space-y-3">
          <SectionHeading id="busy-types">By type</SectionHeading>
          <DataTable caption="The day's vehicles and trips by type">
            <thead>
              <tr className="at-th-row">
                <th scope="col" className="p-3 text-left font-semibold">
                  Type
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
              </tr>
            </thead>
            <tbody>
              {busy.modes.map((m) => (
                <tr key={m.mode} className={ROW_CLASS}>
                  <th scope="row" className="p-3 text-left font-semibold">
                    <span className="flex items-center gap-2">
                      <ModeIcon mode={m.mode} className="h-4 w-4" decorative />
                      {MODE_NOUN[m.mode]}
                    </span>
                  </th>
                  <td className="p-3 text-right tabular-nums">{formatCount(m.vehicles)}</td>
                  <td className="p-3 text-right tabular-nums">
                    {m.peak ? formatCount(m.peak.count) : UNKNOWN_VALUE}
                    {m.peak && (
                      <span className="block text-xs text-at-muted sm:ml-2 sm:inline">
                        at {peakClock(range, m.peak)}
                      </span>
                    )}
                  </td>
                  <td className="p-3 text-right tabular-nums">{formatCount(m.trips)}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </section>
      )}

      <section aria-labelledby="busy-routes" className="space-y-3">
        <SectionHeading id="busy-routes">Busiest routes</SectionHeading>
        <DataTable caption="The routes that used the most vehicles">
          <thead>
            <tr className="at-th-row">
              <th scope="col" className="p-3 text-left font-semibold">
                Route
              </th>
              <th scope="col" className="p-3 text-right font-semibold">
                Vehicles
              </th>
              <th scope="col" className="p-3 text-right font-semibold">
                Trips
              </th>
            </tr>
          </thead>
          <tbody>
            {busy.routes.map((r) => (
              <tr key={r.slug} className={ROW_CLASS}>
                <th scope="row" className="p-3 text-left font-semibold">
                  <span className="flex items-center gap-2">
                    <ModeIcon mode={r.mode} className="h-4 w-4" />
                    <Link href={routeHref(r.slug, { day: linkDay })} className="at-link">
                      {names[r.routeId] ?? r.slug}
                    </Link>
                  </span>
                </th>
                <td className="p-3 text-right tabular-nums">{formatCount(r.vehicles)}</td>
                <td className="p-3 text-right tabular-nums">{formatCount(r.trips)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
    </div>
  );
}

/**
 * The clock time of a peak.
 * @param range - The service day's window.
 * @param peak - The peak.
 * @returns E.g. "8:05 am".
 */
function peakClock(range: DateRange, peak: Peak): string {
  return nzClockTime(new Date(range.start.getTime() + peak.minute * 60_000));
}

/**
 * The chart's hours, from the service day's start. Hours yet to start hold no figure, nor do
 * hours the vehicle count was taken too early to reach.
 * @param busy - The day's activity.
 * @param range - The service day's window.
 * @param now - The request's clock.
 * @param onTime - Each clock hour's arrivals, or null without them.
 * @returns One entry per hour.
 */
function chartHours(
  busy: CountedDay,
  range: DateRange,
  now: Date,
  onTime: readonly HourOnTime[] | null,
): BusyHour[] {
  const byHour = new Map(onTime?.map((h) => [h.hour, h]));
  return busy.hours.map((vehicles, i) => {
    const start = new Date(range.start.getTime() + i * MS_PER_HOUR);
    const hour = nzLocalHour(start);
    const started = start <= now;
    const row = byHour.get(hour);
    return {
      hour,
      started,
      vehicles: start.getTime() <= busy.asOf ? vehicles : null,
      onTimePct: started && row && row.measured > 0 ? (row.onTime / row.measured) * 100 : null,
    };
  });
}

/**
 * Put the compared day's hours beside the shown day's, matched by position from 4am.
 * @param hours - The shown day's hours.
 * @param against - The compared day's hours, or null without one.
 * @returns The hours, each with the compared figure when there is one.
 */
function withAgainst(hours: BusyHour[], against: readonly BusyHour[] | null): BusyHour[] {
  return against ? hours.map((h, i) => ({ ...h, against: against[i]?.vehicles ?? null })) : hours;
}

/**
 * The chart under a sentence naming the busiest and the least on-time hour.
 * @param props - Component props.
 * @param props.busy - The day's activity.
 * @param props.range - The service day's window.
 * @param props.now - The request's clock.
 * @param props.read - The on-time read, already given its limited wait; null when that ran out.
 * @param props.against - The compared day's hours, or null without one.
 * @param props.againstLabel - The compared day's name.
 * @returns The section's body.
 */
async function HourSection({
  busy,
  range,
  now,
  read,
  against,
  againstLabel,
}: {
  busy: CountedDay;
  range: DateRange;
  now: Date;
  read: Promise<HourOnTime[] | "failed" | null>;
  against: BusyHour[] | null;
  againstLabel: string | undefined;
}): Promise<JSX.Element> {
  const result = await read;
  const onTime = result === "failed" ? null : result;
  // A quiet hour's share swings on a few arrivals, so it is never called the worst.
  const worst = (onTime ?? [])
    .filter((h) => h.measured >= MIN_HOUR_ARRIVALS)
    .map((h) => ({ hour: h.hour, pct: (h.onTime / h.measured) * 100 }))
    .sort((a, b) => a.pct - b.pct)[0];
  return (
    <>
      {worst && (
        <p className="text-sm text-at-muted">
          Arrivals were least on time in the{" "}
          <strong className="text-at-ink">{nzHourLabel(worst.hour)} hour</strong>, at{" "}
          {formatPct(worst.pct)}.
        </p>
      )}
      <BusyChart
        hours={withAgainst(chartHours(busy, range, now, onTime), against)}
        showOnTime={onTime !== null}
        againstLabel={againstLabel}
      />
      {onTime === null && (
        <p className="text-sm text-at-muted">
          {result === "failed"
            ? "Each hour's on-time share could not be read just now."
            : "Each hour's on-time share is still being counted. It shows on a later visit."}
        </p>
      )}
    </>
  );
}

/**
 * How the day compares with the same weekday a week earlier.
 * @param props - Component props.
 * @param props.read - That day's vehicles by mode, already given their limited wait.
 * @param props.vehicles - The shown day's vehicles.
 * @returns The comparison, or null when that day is not on record or not counted in time.
 */
async function WeekBefore({
  read,
  vehicles,
}: {
  read: Promise<VehicleCounts | null>;
  vehicles: number;
}): Promise<JSX.Element | null> {
  const counts = await read;
  const then = counts ? counts.BUS + counts.TRAIN + counts.FERRY : 0;
  if (then === 0) return null;
  const diff = vehicles - then;
  if (diff === 0) return <>same as a week earlier</>;
  return (
    <>
      {formatCount(Math.abs(diff))} {diff > 0 ? "more" : "fewer"} than a week earlier
    </>
  );
}

/**
 * How many vehicles are on a trip now, on the routes the page's filters keep. The live page
 * has no school filter, so it can show more while school buses are running.
 * @param props - Component props.
 * @param props.mode - Mode filter, or null for every mode.
 * @param props.schools - Which school services count.
 * @returns The count, or a dash when the feed or the routes could not be read.
 */
async function LiveNow({
  mode,
  schools,
}: {
  mode: Mode | null;
  schools: SchoolFilter;
}): Promise<JSX.Element> {
  const read = await Promise.all([getLiveVehicles(), worstStopRouteIds(mode, schools)]).catch(
    readFallback("busy-live", null),
  );
  if (!read) return <>{UNKNOWN_VALUE}</>;
  const [vehicles, routeIds] = read;
  const kept = routeIds && new Set(routeIds);
  return <>{formatCount(onARun(vehicles).filter((v) => !kept || kept.has(v.routeId)).length)}</>;
}
