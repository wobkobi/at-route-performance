// src/app/operators/page.tsx
// Operators: the companies AT contracts to run its routes, compared over a day,
// week or month. Folded from the Routes page's per-route rows (see
// lib/operator-stats.ts), so the table adds no query of its own beyond the
// fleet count the Vehicles page already caches.

import { RangeControls } from "@/components/date/RangeControls";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { SchoolBusToggle } from "@/components/filter/SchoolBusToggle";
import { ModeIcon } from "@/components/ModeIcon";
import { SchoolAdded } from "@/components/SchoolAdded";
import { SortHeader } from "@/components/SortHeader";
import { DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { NoRecords } from "@/components/ui/EmptyState";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import { cn } from "@/lib/cn";
import { MEASURED_ARRIVALS_COPY } from "@/lib/copy";
import {
  archiveIsEmpty,
  getCancelledByRoute,
  getEarliestDataDay,
  getLatestEventDate,
  getOperatorDirectory,
  getRankings,
  getVehicleWork,
  revalidateFor,
  TODAY_REVALIDATE,
} from "@/lib/data";
import { formatCount, formatDuration, formatPct, UNKNOWN_VALUE } from "@/lib/format";
import { parseMode } from "@/lib/mode";
import { pageMetadata } from "@/lib/og";
import { operatorRows, type OperatorRow } from "@/lib/operator-stats";
import { operatorHref } from "@/lib/operators";
import { resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import {
  dayRangeNav,
  parseRangeWindow,
  periodRangeNav,
  rangeViewParams,
  windowPhrase,
  type RangeNav,
} from "@/lib/page/range";
import { sortRows, tableSort, type SortColumn } from "@/lib/page/table-sort";
import { MIN_BOARD_EVENTS } from "@/lib/rankings";
import { measuredArrivals } from "@/lib/rider-wait";
import { parseSchoolFilter, rowAllowedBySchool, schoolFilterParam } from "@/lib/school-bus";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { requestServiceDay } from "@/lib/time/request-now";
import type { DateRange } from "@/lib/time/service-day";
import { buildHref, stripUnset } from "@/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";
import type { JSX } from "react";

// Not yet converted to a prerendered shell: this segment reads its search
// params and its data above any Suspense boundary, so it is allowed to block.
export const instant = false;

export const metadata: Metadata = pageMetadata({
  path: "/operators",
  title: "Operators",
  description:
    "The companies that run Auckland's buses, trains and ferries for AT, compared on punctuality, cancellations and fleet.",
});

/** Query params for the operators page. */
interface OperatorsSearchParams {
  window?: string;
  day?: string;
  period?: string;
  mode?: string;
  school?: string;
  /** The table's sorted column; absent is best on time first. */
  sort?: string;
  /** "1" sorts the column the other way. */
  rev?: string;
}

/**
 * An operator row's name, for the Operator column's sort.
 * @param o - The row.
 * @returns The operator's name.
 */
function operatorName(o: OperatorRow): string {
  return o.operator.name;
}

/** The table's sortable columns. */
const COLUMNS: SortColumn<OperatorRow>[] = [
  { key: "name", value: operatorName, first: "asc" },
  { key: "ontime", value: "on_time_pct" },
  { key: "off", value: "avg_abs_delay_sec" },
  { key: "routes", value: "routes" },
  { key: "vehicles", value: "vehicles" },
  { key: "arrivals", value: measuredArrivals },
  { key: "cancelled", value: "cancelled" },
];

/**
 * Operators page.
 * @param root0 - Page props.
 * @param root0.searchParams - Window (`window`, `day`, `period`), filters (`mode`, `school`) and sort (`sort`, `rev`).
 * @returns Page markup.
 */
export default async function OperatorsPage({
  searchParams,
}: {
  searchParams?: Promise<OperatorsSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  const window = parseRangeWindow(sp.window);
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const today = await requestServiceDay();
  if (window === "day") {
    clampDayParam("/operators", sp, today);
    dropTodayParam("/operators", sp, today);
  }
  const mode = parseMode(sp.mode);
  const schools = parseSchoolFilter(sp.school);
  const filter = { mode, schools };
  const [latest, earliest] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);

  let range: DateRange;
  let nav: RangeNav;
  let linkDay: string | undefined;
  let period: string | null = null;
  if (window === "day") {
    const day = await resolveShownDay(resolveRequestedDay(sp.day), today);
    range = day.range;
    nav = dayRangeNav(day, earliest, today);
    linkDay = dayLinkParam(day.serviceDate, today);
  } else {
    ({ range, period, nav } = periodRangeNav(
      "/operators",
      window,
      sp.period,
      latest ?? new Date(),
      earliest,
      today,
    ));
  }
  const revalidate = revalidateFor(window);

  // With school services included, the same reads without them too, so each
  // count can show the "+N" they add.
  const withoutSchool = { mode, schools: "exclude" as const };
  const [allRows, [operators, directory], cancelled, vehicles, cancelledBase, vehiclesBase] =
    await Promise.all([
      getRankings(range, revalidate),
      getOperatorDirectory(),
      getCancelledByRoute(range, filter, revalidate),
      getVehicleWork(range, filter, TODAY_REVALIDATE),
      schools === "include" ? getCancelledByRoute(range, withoutSchool, revalidate) : null,
      schools === "include" ? getVehicleWork(range, withoutSchool, TODAY_REVALIDATE) : null,
    ]);
  const modeRows = allRows.filter((r) => mode === null || r.mode === mode);
  const rows = modeRows.filter((r) => rowAllowedBySchool(r, schools));
  const ranked = operatorRows(rows, operators, cancelled, vehicles, directory);
  const baseline =
    cancelledBase && vehiclesBase
      ? new Map(
          operatorRows(
            modeRows.filter((r) => rowAllowedBySchool(r, "exclude")),
            operators,
            cancelledBase,
            vehiclesBase,
            directory,
          ).map((o) => [o.operator.code, o]),
        )
      : null;
  /**
   * What school services added to one of an operator's counts: all of it for an
   * operator that only ran school services, nothing while they are left out.
   * @param o - The operator's row.
   * @param count - Reads the count off a row.
   * @returns The amount added.
   */
  const added = (o: OperatorRow, count: (row: OperatorRow) => number | null): number => {
    if (!baseline) return 0;
    const base = baseline.get(o.operator.code);
    return (count(o) ?? 0) - ((base && count(base)) ?? 0);
  };

  const view = rangeViewParams(window, linkDay, period);
  const filters = { mode: mode ?? undefined, school: schoolFilterParam(schools) };
  const { sort, head, keep } = tableSort(sp, COLUMNS, "ontime", (p) =>
    buildHref("/operators", { ...view, ...filters, ...p }),
  );
  // The known operators with nothing in the window, listed with no figures so
  // a quiet window reads as quiet rather than as a site with no operators. Only
  // with every mode shown: a stored operator carries no modes to filter on.
  const seen = new Set(ranked.map((o) => o.operator.code));
  const idle: OperatorRow[] =
    mode === null
      ? directory
          .filter((op) => op.current && !seen.has(op.code))
          .map((operator) => ({
            operator,
            routes: 0,
            events: 0,
            missed_stops: 0,
            on_time_pct: null,
            avg_abs_delay_sec: null,
            avg_delay_sec: null,
            early_pct: null,
            late_pct: null,
            cancelled: 0,
            vehicles: null,
            modes: [],
          }))
          .sort((a, b) => a.operator.name.localeCompare(b.operator.name, "en-NZ"))
      : [];
  // Too-thin operators stay at the bottom whatever the sort, as the note says,
  // and the idle ones after them.
  const table = [
    ...sortRows(ranked, COLUMNS, sort, (o) => measuredArrivals(o) < MIN_BOARD_EVENTS),
    ...idle,
  ];
  const phrase = windowPhrase(nav, period);
  const empty = (
    <NoRecords range={range} nav={nav} todayHref={buildHref("/operators", filters)}>
      No operator recorded an arrival {phrase}.
    </NoRecords>
  );

  return (
    <main className="space-y-4">
      <PageHeader
        title="Operators"
        subtitle="The companies AT contracts to run its routes, best on time first."
        actions={<RangeControls basePath="/operators" nav={nav} />}
      />

      <div className="flex flex-wrap items-center gap-3">
        <ModeFilter
          active={mode}
          basePath="/operators"
          preservedParams={stripUnset({ ...view, school: filters.school, ...keep })}
          availableModes={new Set(allRows.map((r) => r.mode))}
        />
        <SchoolBusToggle
          value={schools}
          basePath="/operators"
          preservedParams={stripUnset({ ...view, mode: filters.mode, ...keep })}
        />
      </div>

      {ranked.length === 0 && empty}
      {table.length === 0 ? null : (
        <DataTable caption="Operators by on-time share">
          <thead>
            <tr className="at-th-row">
              <SortHeader {...head("name")} align="left">
                Operator
              </SortHeader>
              <SortHeader {...head("ontime")}>On time</SortHeader>
              <SortHeader {...head("off")}>Avg off by</SortHeader>
              <SortHeader {...head("routes")} className="hidden sm:table-cell">
                Routes
              </SortHeader>
              <SortHeader {...head("vehicles")} className="hidden sm:table-cell">
                Vehicles
              </SortHeader>
              <SortHeader {...head("arrivals")} className="hidden md:table-cell">
                Arrivals
              </SortHeader>
              <SortHeader {...head("cancelled")} className="hidden md:table-cell">
                Cancelled
              </SortHeader>
            </tr>
          </thead>
          <tbody>
            {table.map((o) => {
              const thin = measuredArrivals(o) < MIN_BOARD_EVENTS;
              const none = o.events === 0 && o.routes === 0;
              return (
                <tr key={o.operator.code} className={cn(ROW_CLASS, thin && "text-at-muted")}>
                  <th scope="row" className="p-3 text-left font-semibold">
                    {/* Not wrapped: a long name wraps beside its mode icons rather
                        than dropping below them onto a line of its own. */}
                    <span className="flex items-center gap-x-2">
                      <span className="flex shrink-0 items-center gap-1">
                        {o.modes.map((m) => (
                          <ModeIcon key={m} mode={m} className="h-4 w-4" />
                        ))}
                      </span>
                      <Link
                        href={buildHref(operatorHref(o.operator), {
                          ...view,
                          school: filters.school,
                        })}
                        className="at-link"
                      >
                        {o.operator.name}
                      </Link>
                    </span>
                  </th>
                  <td className="p-3 text-right tabular-nums">{formatPct(o.on_time_pct)}</td>
                  <td className="p-3 text-right whitespace-nowrap tabular-nums">
                    {o.avg_abs_delay_sec === null
                      ? UNKNOWN_VALUE
                      : formatDuration(o.avg_abs_delay_sec)}
                  </td>
                  <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                    {none ? (
                      UNKNOWN_VALUE
                    ) : (
                      <Link
                        href={buildHref("/routes", { ...view, ...filters, op: o.operator.slug })}
                        className="at-link"
                      >
                        {o.routes}
                      </Link>
                    )}
                    <SchoolAdded n={added(o, (r) => r.routes)} />
                  </td>
                  <td className="hidden p-3 text-right tabular-nums sm:table-cell">
                    {o.vehicles === null ? (
                      UNKNOWN_VALUE
                    ) : (
                      <Link
                        href={buildHref("/vehicles", {
                          ...view,
                          ...filters,
                          op: o.operator.slug,
                        })}
                        className="at-link"
                      >
                        {formatCount(o.vehicles)}
                      </Link>
                    )}
                    <SchoolAdded n={added(o, (r) => r.vehicles)} />
                  </td>
                  <td className="hidden p-3 text-right tabular-nums md:table-cell">
                    {none ? UNKNOWN_VALUE : formatCount(measuredArrivals(o))}
                    <SchoolAdded n={added(o, measuredArrivals)} />
                  </td>
                  <td className="hidden p-3 text-right tabular-nums md:table-cell">
                    {none ? UNKNOWN_VALUE : formatCount(o.cancelled)}
                    <SchoolAdded n={added(o, (r) => r.cancelled)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      )}

      <p className="text-xs text-at-muted">
        Each operator&apos;s on-time share and average are weighted by how many arrivals each of its
        routes recorded. Operators with fewer than {MIN_BOARD_EVENTS} arrivals are greyed and listed
        last, and operators with none at all show a dash. Vehicles counts every vehicle that ran one
        of the operator&apos;s routes. Operators are as AT lists them in its timetable feed.{" "}
        {MEASURED_ARRIVALS_COPY}
      </p>
    </main>
  );
}
