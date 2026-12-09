// src/app/cancellations/page.tsx
// Cancellations page: every trip AT flagged as cancelled in a day, week or
// month, split by how the flag played out (never ran, cut short, reinstated),
// the routes with the most, and the trips themselves linking to their trip
// pages. The KPI strip, board and list all come from one list of flagged trips,
// so the mode and school-bus filters flow through all three alike. A `route`
// param narrows the strip and the list to one route, answering "was my trip
// cancelled?" from a route page; the board keeps every route, so another one is
// a tap away. The day view opens on the same day as every other day page (see
// resolveShownDay).

import { CancellationSummary } from "@/components/cancellation/CancellationSummary";
import { CancelledBoard } from "@/components/cancellation/CancelledBoard";
import { CancelledTripList } from "@/components/cancellation/CancelledTripList";
import { ChipLink } from "@/components/Chip";
import { RangeControls } from "@/components/date/RangeControls";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { SchoolBusToggle } from "@/components/filter/SchoolBusToggle";
import { MoreLink } from "@/components/ui/MoreLink";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  archiveIsEmpty,
  getEarliestDataDay,
  getLatestEventDate,
  getNetworkCancelledTrips,
  type CancelledRouteRow,
  type NetworkCancelledTrip,
} from "@/lib/data";
import { parseMode } from "@/lib/mode";
import { listShareCard, pageMetadata, parseListCard } from "@/lib/og";
import { routeHref } from "@/lib/page/hrefs";
import { resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import {
  dayRangeNav,
  parseRangeWindow,
  periodRangeNav,
  rangeViewParams,
  routeLinkParams,
  type RangeNav,
} from "@/lib/page/range";
import { compareRouteNumbers, routeDisplayName } from "@/lib/route/slug";
import { parseSchoolFilter, schoolAllows, schoolFilterParam } from "@/lib/school-bus";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { requestNow } from "@/lib/time/request-now";
import { nzServiceDayString, type DateRange } from "@/lib/time/service-day";
import { CANCELLATION_STAGES } from "@/lib/trip/cancellation";
import { tripOriginParams } from "@/lib/trip/origin";
import { buildHref, stripUnset } from "@/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";
import type { JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

/** What a shared link to this page says under its title. */
const DESCRIPTION =
  "Every AT trip flagged as cancelled: which never ran, which were cut short, and which ran anyway.";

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
  searchParams?: Promise<CancellationsSearchParams>;
}): Promise<Metadata> {
  const card = parseListCard("cancellations", (await searchParams) ?? {});
  return pageMetadata({
    path: "/cancellations",
    title: "Cancellations",
    description: DESCRIPTION,
    card: listShareCard(card),
  });
}

/** Routes listed on the Most cancelled board before the link to the Routes page. */
const BOARD_ROUTES = 15;

/** Query params for the Cancellations page. */
interface CancellationsSearchParams {
  window?: string;
  day?: string;
  period?: string;
  mode?: string;
  school?: string;
  stage?: string;
  /** A route slug to narrow the strip and the trip list to. */
  route?: string;
}

/**
 * Cancellations page.
 * @param root0 - Page props.
 * @param root0.searchParams - Window (`window`, `day`, `period`) and filter (`mode`, `school`,
 *   `stage`, `route`) params.
 * @returns Page markup.
 */
export default async function CancellationsPage({
  searchParams,
}: {
  searchParams?: Promise<CancellationsSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  const window = parseRangeWindow(sp.window);
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const now = await requestNow();
  const today = nzServiceDayString(now);
  if (window === "day") {
    clampDayParam("/cancellations", sp, today);
    dropTodayParam("/cancellations", sp, today);
  }
  const mode = parseMode(sp.mode);
  const schools = parseSchoolFilter(sp.school);
  const stage = CANCELLATION_STAGES.find((s) => s === sp.stage) ?? null;
  // A slug's shape only; one that names no route simply matches no trip.
  const routeFilter =
    typeof sp.route === "string" && /^[A-Za-z0-9_-]{1,30}$/.test(sp.route) ? sp.route : null;
  const [latest, earliest] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);

  let range: DateRange;
  let trips: NetworkCancelledTrip[];
  let nav: RangeNav;
  let linkDay: string | undefined;
  let period: string | null = null;
  // Set only while reading the live day, whose list splits at this instant.
  let liveAt: number | null = null;
  if (window === "day") {
    const shown = await resolveShownDay(resolveRequestedDay(sp.day), today);
    range = shown.range;
    trips = await getNetworkCancelledTrips(range);
    nav = dayRangeNav(shown, earliest, today);
    linkDay = dayLinkParam(shown.serviceDate, today);
    if (nav.isToday) liveAt = now.getTime();
  } else {
    ({ range, period, nav } = periodRangeNav(
      "/cancellations",
      window,
      sp.period,
      latest ?? new Date(),
      earliest,
    ));
    trips = await getNetworkCancelledTrips(range);
  }

  const visible = trips.filter(
    (t) => (!mode || t.mode === mode) && schoolAllows(schools, t.school),
  );
  const byRoute = new Map<string, CancelledRouteRow>();
  for (const t of visible) {
    const row = byRoute.get(t.slug);
    if (row) row.cancelled++;
    else
      byRoute.set(t.slug, {
        slug: t.slug,
        shortName: t.shortName,
        longName: t.longName,
        mode: t.mode,
        colour: t.colour,
        cancelled: 1,
      });
  }
  const boardRows = [...byRoute.values()].sort(
    (a, b) =>
      b.cancelled - a.cancelled || compareRouteNumbers(routeDisplayName(a), routeDisplayName(b)),
  );
  const modes = new Set(trips.map((t) => t.mode));
  // The strip and the list narrow to the route; the board above stays whole.
  const routeTrips = routeFilter ? visible.filter((t) => t.slug === routeFilter) : visible;
  const routeTrip = routeFilter ? visible.find((t) => t.slug === routeFilter) : undefined;
  const routeName = routeTrip ? routeDisplayName(routeTrip) : routeFilter;

  // The window params ride along on the filter chips; the window controls carry the filters.
  const windowParams = stripUnset(rangeViewParams(window, sp.day ? linkDay : undefined, period));
  const stageParam: Record<string, string> = stage ? { stage } : {};
  const schoolParam = stripUnset({ school: schoolFilterParam(schools) });
  const routeParam: Record<string, string> = routeFilter ? { route: routeFilter } : {};
  const modeParam: Record<string, string> = mode ? { mode } : {};
  const modePreserved = { ...windowParams, ...schoolParam, ...stageParam, ...routeParam };
  const schoolPreserved = { ...windowParams, ...modeParam, ...stageParam, ...routeParam };
  const stagePreserved = { ...windowParams, ...modeParam, ...schoolParam, ...routeParam };
  // Everything but the route, for the board's rows and the chip that clears it.
  const routelessView = { ...windowParams, ...modeParam, ...schoolParam, ...stageParam };
  const routeLink = routeLinkParams(window, linkDay, period);

  return (
    <main className="space-y-4">
      <PageHeader
        title="Cancellations"
        actions={<RangeControls basePath="/cancellations" nav={nav} />}
      />

      <div className="flex flex-wrap items-center gap-3">
        <ModeFilter
          active={mode}
          basePath="/cancellations"
          preservedParams={modePreserved}
          availableModes={modes}
        />
        <SchoolBusToggle
          value={schools}
          basePath="/cancellations"
          preservedParams={schoolPreserved}
        />
      </div>

      {routeFilter && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <ChipLink href={buildHref("/cancellations", routelessView)} active>
            Route {routeName} only
            <span className="ml-2 font-normal opacity-80">· Show all</span>
          </ChipLink>
          <Link href={routeHref(routeFilter, routeLink)} className="at-link">
            Route {routeName} page
          </Link>
        </div>
      )}

      <CancellationSummary
        flagged={routeTrips.length}
        neverRan={routeTrips.filter((t) => t.stage === "before").length}
        cutShort={routeTrips.filter((t) => t.stage === "mid-trip").length}
        reinstated={routeTrips.filter((t) => t.stage === "ran").length}
        routes={routeFilter ? (routeTrips.length > 0 ? 1 : 0) : byRoute.size}
      />

      <div className="grid items-start gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <CancelledBoard
            rows={boardRows.slice(0, BOARD_ROUTES)}
            total={visible.length}
            hrefOf={(slug) => buildHref("/cancellations", { ...routelessView, route: slug })}
            activeSlug={routeFilter}
          />
          {boardRows.length > BOARD_ROUTES && (
            <MoreLink
              href={buildHref("/routes", {
                ...windowParams,
                mode: mode ?? undefined,
                school: schoolFilterParam(schools),
                cancelled: "1",
                sort: "cancelled",
              })}
            >
              All {boardRows.length} routes with cancellations
            </MoreLink>
          )}
        </div>
        {/* Keyed by what the list shows, so a new window or filter opens it at the first page. */}
        <CancelledTripList
          key={buildHref("", { ...stagePreserved, ...stageParam })}
          trips={routeTrips}
          multiDay={window !== "day"}
          liveAt={liveAt}
          stage={stage}
          basePath="/cancellations"
          preservedParams={stagePreserved}
          tripParams={tripOriginParams("cancellations", { ...stagePreserved, ...stageParam })}
        />
      </div>

      <p className="text-xs text-at-muted">
        A trip counts once AT&apos;s realtime feed flags it cancelled. &ldquo;Never ran&rdquo;
        recorded no arrival before the flag; &ldquo;Cut short&rdquo; recorded arrivals up to it and
        none after; &ldquo;Reinstated&rdquo; kept recording arrivals after it, so the cancellation
        was reversed. Cancellations are only known from when capture began.
      </p>
    </main>
  );
}
