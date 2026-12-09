// src/app/routes/page.tsx
// Routes page: every route with arrivals in a day, week or month, with filters
// (mode, area, fare zone, operator, late or early, enough data, cancellations,
// school services, running now),
// sorts, a KPI strip over the routes that pass, and a link to each route's page.
// The window is resolved here on the server; the filters run on the client in
// RouteExplorer. The day view opens on the same day as every other day page
// (see resolveShownDay).

import { RangeControls } from "@/components/date/RangeControls";
import { RouteExplorer } from "@/components/route/RouteExplorer";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import { addTo } from "@/lib/collections";
import { MEASURED_ARRIVALS_COPY } from "@/lib/copy";
import {
  archiveIsEmpty,
  getCancelledRoutes,
  getDirectoryRoutes,
  getEarliestDataDay,
  getLatestEventDate,
  getOperatorDirectory,
  getRankings,
  getRouteEndsBySlug,
  getRouteGeography,
  revalidateFor,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import { liveRouteSlugs } from "@/lib/live-routes";
import { listShareCard, pageMetadata, parseListCard } from "@/lib/og";
import { CANCELLED_SPLIT_COPY } from "@/lib/on-time";
import { operatorOf } from "@/lib/operators";
import { parseShown } from "@/lib/page/filter-params";
import { resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import {
  dayRangeNav,
  parseRangeWindow,
  periodRangeNav,
  routeLinkParams,
  type RangeNav,
} from "@/lib/page/range";
import { parseExplorerFilters, type ExplorerRoute } from "@/lib/route/explorer";
import { routeSlug } from "@/lib/route/slug";
import { isSchoolBus } from "@/lib/school-bus";
import { clampDayParam, dropTodayParam } from "@/lib/time/day-url";
import { soFarPhrase } from "@/lib/time/format";
import { requestNow, requestServiceDay } from "@/lib/time/request-now";
import type { DateRange } from "@/lib/time/service-day";
import type { RouteRow } from "@/types/api";
import type { Metadata } from "next";
import type { JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

/** What a shared link to this page says under its title. */
const DESCRIPTION = "Every AT route's punctuality and cancellations, filtered by mode and area.";

/**
 * Title and shared-link card, built from the query alone so the metadata
 * never waits on the database. The tab keeps the plain title; the shared
 * link names the period and filter.
 * @param root0 - Page props.
 * @param root0.searchParams - The page's query params.
 * @returns The page metadata.
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | undefined>>;
}): Promise<Metadata> {
  const card = parseListCard("routes", (await searchParams) ?? {});
  return pageMetadata({
    path: "/routes",
    title: "Routes",
    description: DESCRIPTION,
    card: listShareCard(card),
  });
}
/** Row cap that returns every route with a cancellation. */
const ALL_ROUTES = 10_000;

/**
 * Routes page.
 * @param root0 - Page props.
 * @param root0.searchParams - Window params (`window`, `day`, `period`) plus the explorer's filters.
 * @returns Page markup.
 */
export default async function RoutesPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | undefined>>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  const window = parseRangeWindow(sp.window);
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const today = await requestServiceDay();
  if (window === "day") {
    clampDayParam("/routes", sp, today);
    dropTodayParam("/routes", sp, today);
  }
  const [latest, earliest] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);

  let range: DateRange;
  let rows: RouteRow[];
  let nav: RangeNav;
  let serviceDate: string | null = null;
  let period: string | null = null;
  const revalidate = revalidateFor(window);
  if (window === "day") {
    const shown = await resolveShownDay(resolveRequestedDay(sp.day), today);
    ({ range, serviceDate } = shown);
    rows = await getRankings(range, revalidate);
    nav = dayRangeNav(shown, earliest, today);
  } else {
    ({ range, period, nav } = periodRangeNav(
      "/routes",
      window,
      sp.period,
      latest ?? new Date(),
      earliest,
      today,
    ));
    rows = await getRankings(range, revalidate);
  }

  // Every mode and school services too: the explorer filters those itself.
  const [cancelledRoutes, geo, [operators, directory], published, endsBySlug] = await Promise.all([
    getCancelledRoutes(range, { mode: null, schools: "include" }, ALL_ROUTES, revalidate),
    getRouteGeography(),
    getOperatorDirectory(),
    // Only for the routes with no data in the window, so an outage there costs
    // the search its idle routes and nothing else.
    getDirectoryRoutes().catch(readFallback("directory-routes", [])),
    // Only labels the rows, so a failed read leaves them unlabelled rather than erroring.
    getRouteEndsBySlug().catch(readFallback<Record<string, string>>("route-ends", {})),
  ]);
  const soFar = soFarPhrase(range.end, await requestNow());
  const rowSlugs = new Set(rows.map((r) => routeSlug(r.routeId)));
  const cancelledBySlug = new Map<string, number>();
  for (const c of cancelledRoutes) addTo(cancelledBySlug, c.slug, c.cancelled);
  /**
   * An explorer row from a route row plus what the filters need.
   * @param r - The route row.
   * @returns The explorer row.
   */
  const toExplorer = (r: RouteRow): ExplorerRoute => {
    const slug = routeSlug(r.routeId);
    return {
      ...r,
      slug,
      areas: geo.areas[slug] ?? [],
      zones: geo.zones[slug] ?? [],
      cancelled: cancelledBySlug.get(slug) ?? 0,
      school: isSchoolBus(r.shortName, r.longName),
      operator: operatorOf(operators[slug], directory)?.slug ?? null,
      ends: endsBySlug[slug] ?? null,
    };
  };
  // A route that cancelled trips but recorded no arrival (a service with no
  // realtime feed, or one cancelled all day) still belongs on the list, with no
  // punctuality figures, so the cancellation totals add up.
  const cancelOnly: RouteRow[] = cancelledRoutes
    .filter((c) => !rowSlugs.has(c.slug))
    .map((c) => ({
      routeId: c.slug,
      shortName: c.shortName,
      longName: c.longName ?? c.slug,
      mode: c.mode,
      colour: c.colour,
      events: 0,
      avg_delay_sec: null,
      avg_abs_delay_sec: null,
      on_time_pct: null,
      early_pct: null,
      late_pct: null,
    }));
  const explorerRows = [...rows, ...cancelOnly].map(toExplorer);
  // Every other route AT publishes, with no figures: listed after the rest so a
  // search for a route that has not run in the window still finds it.
  const listed = new Set(explorerRows.map((r) => r.slug));
  const idleRows = published
    .filter((r) => !listed.has(routeSlug(r.routeId)))
    .map((r) =>
      toExplorer({
        ...r,
        colour: r.colour ?? null,
        events: 0,
        avg_delay_sec: null,
        avg_abs_delay_sec: null,
        on_time_pct: null,
        early_pct: null,
        late_pct: null,
      }),
    );

  return (
    <main className="space-y-4">
      <PageHeader title="Routes" actions={<RangeControls basePath="/routes" nav={nav} />} />

      <RouteExplorer
        rows={explorerRows}
        idleRows={idleRows}
        operators={directory.map(({ slug, name }) => ({ slug, name }))}
        initialFilters={parseExplorerFilters(sp)}
        initialShown={parseShown(sp.show)}
        routeParams={routeLinkParams(window, serviceDate, period)}
        running={getLiveVehicles()
          .then(liveRouteSlugs)
          .catch(() => null)}
        soFar={soFar}
      />

      <p className="text-xs text-at-muted">
        Areas and fare zones come from the stops each route served over the last seven days. Areas
        are placed against approximate boundaries, and a route is listed under every area it serves;
        fare zones are AT&apos;s own, and a route is listed under every zone one of its stops is in.
        Routes with cancellations but no recorded arrivals are listed without punctuality figures,
        and routes with neither are listed last, under No arrivals in this window.{" "}
        {CANCELLED_SPLIT_COPY} {MEASURED_ARRIVALS_COPY}
      </p>
    </main>
  );
}
