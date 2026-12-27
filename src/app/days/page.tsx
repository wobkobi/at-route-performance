// src/app/days/page.tsx
// Day by day: a week or month of the network's daily verdicts, as a column chart
// and a table of the same days, each linking to that day's overview. A day's
// figures come from the same per-day rankings and cancelled count the day view
// reads, through the same summary, so a column always says what `/?day=` does.

import { RangeControls } from "@/components/date/RangeControls";
import { CHART_FLOOR, DayChart } from "@/components/DayChart";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { SchoolBusToggle } from "@/components/filter/SchoolBusToggle";
import { LoadingBlock } from "@/components/Loading";
import { SortHeader } from "@/components/SortHeader";
import { tripPunctualityShown } from "@/components/TripPunctualityStat";
import { DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import { VEHICLE_COUNT_WAIT_MS } from "@/components/VehiclesSection";
import { cn } from "@/lib/cn";
import {
  archiveIsEmpty,
  getCancelledByRoute,
  getCancelledCount,
  getEarliestDataDay,
  getLatestEventDate,
  getRankings,
  getTripPunctuality,
  getVehicleCounts,
  punctualityForSlugs,
  TODAY_REVALIDATE,
  type RoutePunctuality,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { formatCount, formatDuration, formatPct, plural, UNKNOWN_VALUE } from "@/lib/format";
import { parseMode, type Mode } from "@/lib/mode";
import { pageMetadata } from "@/lib/og";
import { resolveRequestedDay } from "@/lib/page/nav";
import {
  parseRangeWindow,
  periodForCarriedDay,
  periodRangeNav,
  type RangeWindow,
} from "@/lib/page/range";
import {
  sortRows,
  tableSort,
  type SortColumn,
  type SortDir,
  type SortKey,
  type TableSort,
} from "@/lib/page/table-sort";
import { visibleRows } from "@/lib/rankings";
import { measuredArrivals } from "@/lib/rider-wait";
import { shownRouteSlugs } from "@/lib/route/slug";
import { parseSchoolFilter, schoolFilterParam, type SchoolFilter } from "@/lib/school-bus";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { daySlot, type DaySlot } from "@/lib/time/day-series";
import { dayLinkParam } from "@/lib/time/day-url";
import { requestServiceDay } from "@/lib/time/request-now";
import { nzServiceDayRange, serviceDatesInRange, serviceDayLabel } from "@/lib/time/service-day";
import {
  MIN_JUDGED_TRIPS,
  PUNCTUAL_BASIS,
  PUNCTUAL_DEFINITION,
  PUNCTUAL_LABEL,
  punctualPct,
  type PunctualityCounts,
} from "@/lib/trip/punctuality";
import { buildHref, settleWithin, stripUnset } from "@/lib/utils";
import type { RouteRow } from "@/types/api";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

export const metadata: Metadata = pageMetadata({
  path: "/days",
  title: "Day by day",
  description:
    "How each day of the week or month went on Auckland's buses, trains and ferries, one verdict per day.",
});

/**
 * Every window, as on every other page. One day is one column here, so the Day
 * tab opens the Overview for that day instead (see the tab's href below).
 */
const WINDOWS: readonly RangeWindow[] = ["day", "week", "month"];

/** Query params for the Day by day page. */
interface DaysSearchParams {
  window?: string;
  period?: string;
  day?: string;
  mode?: string;
  school?: string;
  /** The table's sorted column; absent is newest first. */
  sort?: string;
  /** "1" sorts the column the other way. */
  rev?: string;
}

/** A day's cancellation count, and its per-route counts when the trip column needs them. */
type DayCancellations = [cancelled: number, byRoute: Map<string, number> | null];

/** One past day as the table sorts it; the figures are null on a day with no arrivals. */
interface DayLine {
  slot: Exclude<DaySlot, { kind: "future" }>;
  date: string;
  onTime: number | null;
  offSec: number | null;
  arrivals: number | null;
  cancelled: number;
  /** Distinct vehicles that ran; read only while the table is sorted by it. */
  vehicles: number | null;
  /** AT's punctual-trip share, or null with too few trips to judge or no tally to read. */
  punctual: number | null;
}

const COLUMNS: SortColumn<DayLine>[] = [
  { key: "day", value: "date" },
  { key: "ontime", value: "onTime" },
  { key: "off", value: "offSec" },
  { key: "arrivals", value: "arrivals" },
  { key: "vehicles", value: "vehicles" },
  { key: "cancelled", value: "cancelled" },
  { key: "punctual", value: "punctual" },
];

/**
 * Day by day page.
 * @param root0 - Page props.
 * @param root0.searchParams - Window (`window`, `period`, `day`), filter (`mode`, `school`) and
 *   sort (`sort`, `rev`) params.
 * @returns Page markup.
 */
export default async function DaysPage({
  searchParams,
}: {
  searchParams?: Promise<DaysSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  // An explicit window is read the way every range page reads it, so this page
  // cannot disagree with the rest about what a value means; only an absent one
  // takes the week default. A bare `/days` stays bare rather
  // than redirecting to `?window=week`: it is the URL the sitemap advertises, and
  // robots.txt disallows every query string, so the redirect would send a crawler
  // from the canonical page to one it may not fetch.
  const requested = sp.window ? parseRangeWindow(sp.window) : "week";
  const mode = parseMode(sp.mode);
  const schools = parseSchoolFilter(sp.school);
  // One request-time clock read for the whole render, handed to every helper that
  // places a day against today (see lib/time/request-now.ts). Resolved before the
  // redirect below, which needs it to place a carried day in its week.
  const today = await requestServiceDay();
  // One day is one column here, so there is no day view to honour and a
  // `?window=day` would render a week under a URL saying otherwise. It goes where
  // the Day tab goes, the Overview for the day it was reading, before any read
  // runs. The segment's loading shell has already flushed by the time a page
  // component runs, so Next lands this as a client navigation rather than a status
  // code - the same way the home page drops a `?day=<today>`.
  if (requested === "day") {
    redirect(
      buildHref("/", {
        day: dayLinkParam(resolveRequestedDay(sp.day), today),
        mode: mode ?? undefined,
        school: schoolFilterParam(schools),
      }),
    );
  }
  const window = requested;
  // Anchored on the latest day with data, as the home week and month are, so the
  // two name the same period.
  const [latest, earliest] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);
  const { range, period, nav } = periodRangeNav(
    "/days",
    window,
    // The nav and the footer carry the day being read, so the week or month shown
    // is the one holding it rather than the current one.
    periodForCarriedDay(window, sp.period, sp.day, today),
    latest ?? new Date(),
    earliest,
    today,
  );
  const view = { window, period: period ?? undefined };
  const filters = { mode: mode ?? undefined, school: schoolFilterParam(schools) };
  const { sort, head, keep } = tableSort(sp, COLUMNS, "day", (p) =>
    buildHref("/days", { ...view, ...filters, ...p }),
  );
  const modePreserved = stripUnset({ ...view, school: filters.school, ...keep });
  const schoolPreserved = stripUnset({ ...view, mode: filters.mode, ...keep });
  // Each day's routes, read once and shared: the filters need them to know which
  // modes ran and whether a school service did, and the chart and table below
  // need them for the figures. A month that starts before capture began leaves
  // those days off entirely rather than drawing them as gaps.
  const dates = serviceDatesInRange(range).filter((d) => d >= DATA_START_DAY);
  const dayRows = Promise.all(
    dates.map((date) =>
      date > today ? Promise.resolve(null) : getRankings(nzServiceDayRange(date), TODAY_REVALIDATE),
    ),
  );
  // Both readers await it later, in stream order; this keeps an early rejection
  // from being reported as unhandled before the first of them gets there.
  dayRows.catch(() => undefined);
  // AT's trip tallies per day, every route's, started beside the routes so today's live
  // judging overlaps the reads before it; the table narrows each to the day's shown routes.
  // A failed read settles to null rather than rejecting. School services alone have no stop
  // times to judge their trips by, so that view drops the column instead.
  const tripByDay: Promise<RoutePunctuality | null>[] | null =
    schools === "only"
      ? null
      : dates.map((date) =>
          date > today
            ? Promise.resolve(null)
            : getTripPunctuality(nzServiceDayRange(date), TODAY_REVALIDATE).catch(
                readFallback("trip-punctuality", null),
              ),
        );
  // Each day's cancellations, started beside the routes rather than once the body
  // has them. The day view's own range and keys, so these reads share its cache;
  // the by-route count only names the routes the trip tallies are summed over.
  const cancelledByDay: (Promise<DayCancellations> | null)[] = dates.map((date) => {
    if (date > today) return null;
    const dayRange = nzServiceDayRange(date);
    const read = Promise.all([
      getCancelledCount(dayRange, { mode, schools }, TODAY_REVALIDATE),
      tripByDay ? getCancelledByRoute(dayRange, { mode, schools }, TODAY_REVALIDATE) : null,
    ]);
    // Awaited later by the body, as dayRows is above.
    read.catch(() => undefined);
    return read;
  });
  // Each day's distinct vehicles, mostly from the stored daily sets. Awaited cell by cell
  // unless the table is sorted by them, and for a limited time: a day still being counted
  // shows a dash, and its count runs on after the response to fill the cache.
  const vehicleReads = new Map(
    dates
      .filter((date) => date <= today)
      .map((date) => [
        date,
        getVehicleCounts(nzServiceDayRange(date), { mode, schools }, TODAY_REVALIDATE).then(
          (c) => c.BUS + c.TRAIN + c.FERRY,
          readFallback("getVehicleCounts", null),
        ),
      ]),
  );
  after(() => Promise.all(vehicleReads.values()));
  const vehiclesByDay = new Map(
    [...vehicleReads].map(([date, read]) => [date, settleWithin(read, VEHICLE_COUNT_WAIT_MS)]),
  );

  return (
    <main className="space-y-4">
      <PageHeader
        title="Day by day"
        actions={
          <RangeControls
            basePath="/days"
            nav={nav}
            windows={WINDOWS}
            tabHrefs={{
              day: buildHref("/", {
                day: nav.tabs.day ?? undefined,
                mode: mode ?? undefined,
                school: schoolFilterParam(schools),
              }),
            }}
          />
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <Suspense
          fallback={<ModeFilter active={mode} basePath="/days" preservedParams={modePreserved} />}
        >
          <DaysFilters
            dayRows={dayRows}
            mode={mode}
            schools={schools}
            modePreserved={modePreserved}
            schoolPreserved={schoolPreserved}
          />
        </Suspense>
        <Link
          href={buildHref("/", { ...view, ...filters })}
          className="at-link ml-auto text-sm font-semibold"
        >
          {window === "week" ? "The week's overview" : "The month's overview"}
        </Link>
      </div>

      <Suspense fallback={<LoadingBlock label="Loading the days" />}>
        <DaysBody
          dates={dates}
          dayRows={dayRows}
          tripByDay={tripByDay}
          cancelledByDay={cancelledByDay}
          vehiclesByDay={vehiclesByDay}
          monthView={window === "month"}
          mode={mode}
          schools={schools}
          today={today}
          sort={sort}
          head={head}
        />
      </Suspense>
    </main>
  );
}

/**
 * The Mode and School buses boxes, once the days' routes say what ran: a mode
 * with no route in the window is left out, and the school box only shows when a
 * school service ran under the mode chosen.
 * @param root0 - Props.
 * @param root0.dayRows - Each day's routes, null for a day not yet started.
 * @param root0.mode - Active mode filter, or null for every mode.
 * @param root0.schools - Which school services count.
 * @param root0.modePreserved - Params the Mode box keeps.
 * @param root0.schoolPreserved - Params the School buses box keeps.
 * @returns The boxes that would change something.
 */
async function DaysFilters({
  dayRows,
  mode,
  schools,
  modePreserved,
  schoolPreserved,
}: {
  dayRows: Promise<(RouteRow[] | null)[]>;
  mode: Mode | null;
  schools: SchoolFilter;
  modePreserved: Record<string, string>;
  schoolPreserved: Record<string, string>;
}): Promise<JSX.Element> {
  const rows = (await dayRows).flatMap((r) => r ?? []);
  return (
    <>
      <ModeFilter
        active={mode}
        basePath="/days"
        preservedParams={modePreserved}
        availableModes={new Set(rows.map((r) => r.mode))}
      />
      <SchoolBusToggle value={schools} basePath="/days" preservedParams={schoolPreserved} />
    </>
  );
}

/**
 * The chart and the table, streamed behind the header: a month is up to ~30
 * per-day reads, each cached per day, so a cold one is the part worth waiting on.
 * @param root0 - Props.
 * @param root0.dates - The window's service dates from the start of capture.
 * @param root0.dayRows - Each date's routes, in the same order, null for a day not yet started.
 * @param root0.tripByDay - Each date's trip tallies per route, in the same order, null where
 *   the read failed or the day has not started; null as a whole when the view has no column.
 * @param root0.cancelledByDay - Each date's cancellation count and per-route counts, in the
 *   same order, null for a day not yet started.
 * @param root0.vehiclesByDay - Each started date's distinct vehicles, null where the read failed or ran long.
 * @param root0.monthView - Whether the window is a month.
 * @param root0.mode - Active mode filter, or null for every mode.
 * @param root0.schools - Which school services count.
 * @param root0.today - Today's service date, resolved once by the page.
 * @param root0.sort - The table's sort.
 * @param root0.head - Each column heading's link and direction.
 * @returns The chart and table.
 */
async function DaysBody({
  dates,
  dayRows,
  tripByDay,
  cancelledByDay,
  vehiclesByDay,
  monthView,
  mode,
  schools,
  today,
  sort,
  head,
}: {
  dates: string[];
  dayRows: Promise<(RouteRow[] | null)[]>;
  tripByDay: Promise<RoutePunctuality | null>[] | null;
  cancelledByDay: (Promise<DayCancellations> | null)[];
  vehiclesByDay: ReadonlyMap<string, Promise<number | null>>;
  monthView: boolean;
  mode: Mode | null;
  schools: SchoolFilter;
  today: string;
  sort: TableSort | null;
  head: (key: SortKey) => { href: string; dir: SortDir | null };
}): Promise<JSX.Element> {
  const allRows = await dayRows;
  const showPunctual = tripByDay !== null;
  // AT's trip tallies per day, over the routes the day view sums them for.
  const tripCounts = new Map<string, PunctualityCounts | null>();
  const slots: DaySlot[] = await Promise.all(
    dates.map(async (date, i) => {
      const rows = allRows[i];
      const cancelledRead = cancelledByDay[i];
      if (!rows || !cancelledRead) return daySlot(date, today, null, { mode, schools });
      const [[cancelled, cancelledByRoute], byRoute] = await Promise.all([
        cancelledRead,
        tripByDay?.[i] ?? null,
      ]);
      if (cancelledByRoute) {
        tripCounts.set(
          date,
          byRoute &&
            punctualityForSlugs(
              byRoute,
              shownRouteSlugs(visibleRows(rows, { mode, schools }), cancelledByRoute.keys()),
            ),
        );
      }
      return daySlot(date, today, { rows, cancelled }, { mode, schools });
    }),
  );
  /**
   * A day's punctual-trip share, when enough trips were judged to print one.
   * @param date - The service date.
   * @returns The share, or null.
   */
  const punctualOf = (date: string): number | null => {
    const c = tripCounts.get(date) ?? null;
    return c && tripPunctualityShown(c) ? punctualPct(c) : null;
  };

  /**
   * A day's overview, carrying the filters. Today's link drops `?day`, which the
   * home page would otherwise redirect away.
   * @param date - The service date.
   * @returns The href.
   */
  const hrefFor = (date: string): string =>
    buildHref("/", {
      day: dayLinkParam(date, today),
      mode: mode ?? undefined,
      school: schoolFilterParam(schools),
    });
  // Only a sort by vehicles needs every count before the rows can be ordered.
  const vehicles =
    sort?.key === "vehicles"
      ? new Map(await Promise.all([...vehiclesByDay].map(async ([d, n]) => [d, await n] as const)))
      : null;
  // Narrowed, not just filtered, so the table's rows can read an empty day's
  // cancellation count without a second check for a variant it never holds.
  // Newest first unless a heading re-sorts it, so today or the latest day tops
  // the table; the chart above still reads left to right in time.
  const past = sortRows(
    slots
      .filter((s): s is Exclude<DaySlot, { kind: "future" }> => s.kind !== "future")
      .map((slot): DayLine =>
        slot.kind === "day"
          ? {
              slot,
              date: slot.date,
              onTime: slot.summary.on_time_pct,
              offSec: slot.summary.avg_abs_delay_sec,
              arrivals: measuredArrivals(slot.summary),
              cancelled: slot.summary.cancelled ?? 0,
              vehicles: vehicles?.get(slot.date) ?? null,
              punctual: punctualOf(slot.date),
            }
          : {
              slot,
              date: slot.date,
              onTime: null,
              offSec: null,
              arrivals: null,
              cancelled: slot.cancelled,
              vehicles: null,
              punctual: punctualOf(slot.date),
            },
      ),
    COLUMNS,
    sort,
  ).map((l) => l.slot);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <DayChart slots={slots} today={today} hrefFor={hrefFor} monthView={monthView} />
        <p className="text-xs text-at-muted">
          Column height is the day&apos;s on-time share, from {CHART_FLOOR}% up; the dashed lines
          are where each verdict starts. A dashed mark on the floor is a day with no arrivals
          recorded, and today&apos;s paler column is still filling.
        </p>
      </div>

      <DataTable caption="Each day's verdict and figures">
        <thead>
          <tr className="at-th-row">
            <SortHeader {...head("day")} align="left" className="px-2 py-3 sm:p-3">
              Day
            </SortHeader>
            {/* Not sortable: the verdict is banded from On time, which sorts. */}
            <SortHeader align="left" className="px-2 py-3 sm:p-3">
              Verdict
            </SortHeader>
            <SortHeader {...head("ontime")} className="px-2 py-3 sm:p-3">
              On time
            </SortHeader>
            <SortHeader {...head("off")} className="px-2 py-3 sm:p-3">
              Avg off by
            </SortHeader>
            <SortHeader {...head("arrivals")} className="hidden sm:table-cell">
              Arrivals
            </SortHeader>
            <SortHeader {...head("vehicles")} className="hidden sm:table-cell">
              Vehicles
            </SortHeader>
            <SortHeader {...head("cancelled")} className="hidden sm:table-cell">
              Flagged as cancelled
            </SortHeader>
            {showPunctual && (
              <SortHeader {...head("punctual")} className="hidden sm:table-cell">
                {PUNCTUAL_LABEL}
              </SortHeader>
            )}
          </tr>
        </thead>
        <tbody>
          {past.map((s) => (
            <tr key={s.date} className={ROW_CLASS}>
              <th
                scope="row"
                className="px-2 py-3 text-left font-semibold whitespace-nowrap sm:p-3"
              >
                <Link href={hrefFor(s.date)} className="at-link">
                  {serviceDayLabel(s.date)}
                </Link>
                {s.date === today && <span className="ml-1 font-normal text-at-muted">so far</span>}
              </th>
              {s.kind === "day" ? (
                <>
                  <td
                    className={cn(
                      "px-2 py-3 font-semibold sm:p-3",
                      s.verdict?.toneClass ?? "text-at-muted",
                    )}
                  >
                    {s.verdict?.label ?? UNKNOWN_VALUE}
                  </td>
                  <td className="px-2 py-3 text-right whitespace-nowrap tabular-nums sm:p-3">
                    {formatPct(s.summary.on_time_pct)}
                  </td>
                  <td className="px-2 py-3 text-right whitespace-nowrap tabular-nums sm:p-3">
                    {s.summary.avg_abs_delay_sec === null
                      ? UNKNOWN_VALUE
                      : formatDuration(s.summary.avg_abs_delay_sec)}
                  </td>
                  <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                    {formatCount(measuredArrivals(s.summary))}
                  </td>
                  <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                    <Link
                      href={buildHref("/busy", {
                        day: dayLinkParam(s.date, today),
                        mode: mode ?? undefined,
                        school: schoolFilterParam(schools),
                      })}
                      className="at-link"
                    >
                      <Suspense fallback={UNKNOWN_VALUE}>
                        <VehicleCount read={vehiclesByDay.get(s.date)} />
                      </Suspense>
                    </Link>
                  </td>
                  <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                    {formatCount(s.summary.cancelled ?? 0)}
                  </td>
                  {showPunctual && (
                    <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                      {formatPct(punctualOf(s.date))}
                    </td>
                  )}
                </>
              ) : (
                <>
                  <td colSpan={6} className="px-2 py-3 text-at-muted sm:p-3">
                    No arrivals recorded
                    {/* The cancellations are the only thing that separates the
                        worst possible day - every trip cancelled, so nothing
                        arrived - from an ingest outage. Named here rather than
                        in the column beside it, which a phone does not render. */}
                    {s.cancelled > 0 && `, and ${plural(s.cancelled, "trip")} flagged cancelled`}
                  </td>
                  {/* Shown, not spanned over: cancelled trips count against AT's
                      measure, so a day of nothing but cancellations reads 0%, and
                      the column sorts by the figure the reader can see. */}
                  {showPunctual && (
                    <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                      {formatPct(punctualOf(s.date))}
                    </td>
                  )}
                </>
              )}
            </tr>
          ))}
        </tbody>
      </DataTable>
      {slots.some((s) => s.kind === "day" && (s.summary.missed_stops ?? 0) > 0) && (
        <p className="text-xs text-at-muted">
          Arrivals are the ones that happened. The on-time share and average also count each stop a
          cancelled trip missed, as a wait for the next one.
        </p>
      )}
      {/* Hidden wherever the column is. Punctual only, since the table shows no
          reliable share to define. */}
      {showPunctual && (
        <p className="hidden text-xs text-at-muted sm:block">
          {PUNCTUAL_LABEL} is the share of trips AT counts as punctual, the measure it tracks its
          own punctuality by, judged at each trip&apos;s first and last stop only. Punctual:{" "}
          {PUNCTUAL_DEFINITION} {PUNCTUAL_BASIS} A dash means fewer than {MIN_JUDGED_TRIPS} trips to
          judge that day, or no tally available.
        </p>
      )}
    </div>
  );
}

/**
 * One day's distinct vehicles, once counted.
 * @param props - Component props.
 * @param props.read - The running count, or undefined for a day with none.
 * @returns The count, or a dash when it could not be read in time.
 */
async function VehicleCount({
  read,
}: {
  read: Promise<number | null> | undefined;
}): Promise<JSX.Element> {
  const n = (await read) ?? null;
  return <>{n === null ? UNKNOWN_VALUE : formatCount(n)}</>;
}
