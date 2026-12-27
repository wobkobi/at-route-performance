// src/app/(home)/page.tsx
// Home page: the network dashboard for a day, week or month. The day view is
// rendered here; a week or month streams its three bands from one batch
// (PeriodOverview) behind their headings and filter chips. When
// no day is requested and the current service day is too sparse to fill the
// boards (early morning, or ingest catching up), it falls back to the most
// recent day that does. Mode, school-bus, delay-direction, and day filters each
// preserve the others' params so they compose in links, and the KPI strip is
// summarised from exactly the visible rows so the filters flow through without a
// separate fleet query. The alerts fetch starts early so it overlaps the day's
// queries, but the banner itself is awaited: it sits above the KPI strip, and
// streaming it in shoved the whole dashboard down as the reader arrived.

import { AlertBanner, ALERTS_HREF, AlertsLine } from "@/components/AlertBanner";
import { BusyDayPlace } from "@/components/BusyRating";
import { RangeControls } from "@/components/date/RangeControls";
import { DelayFilter } from "@/components/filter/DelayFilter";
import { FilterDisclosure } from "@/components/filter/FilterDisclosure";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { ModeUsageFilter } from "@/components/filter/ModeUsageFilter";
import { SchoolBusToggle } from "@/components/filter/SchoolBusToggle";
import { SiteSearch } from "@/components/layout/SiteSearch";
import { StickyBar } from "@/components/layout/StickyBar";
import { LoadingBlock } from "@/components/Loading";
import { FleetSummary } from "@/components/ranking/FleetSummary";
import {
  loadPeriodBatch,
  PeriodBoards,
  PeriodRouteCard,
  PeriodStopCard,
  PeriodTripCard,
  PeriodVerdict,
  type PeriodView,
} from "@/components/ranking/PeriodOverview";
import { RankBoard } from "@/components/ranking/RankBoard";
import { RankingFilterMenus } from "@/components/ranking/RankingFilterMenus";
import { RankingFiltersNote } from "@/components/ranking/RankingFiltersNote";
import { WorstRouteCard } from "@/components/ranking/WorstRouteCard";
import { WorstStopCard } from "@/components/ranking/WorstStopCard";
import { SectionLink } from "@/components/SectionLink";
import { ShameOfDay } from "@/components/shame/ShameOfDay";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  startBusyReads,
  startVehicleCounts,
  startVehicleTotals,
  VEHICLE_COUNT_WAIT_MS,
  VehicleCards,
  VehiclesHeading,
} from "@/components/VehiclesSection";
import { labelOf, labelsOf } from "@/lib/collections";
import { OFF_SCHEDULE_CAPTION, ON_TIME_SHARE_CAPTION, SITE_DESCRIPTION } from "@/lib/copy";
import {
  archiveIsEmpty,
  getCancelledByRoute,
  getCancelledCount,
  getEarliestDataDay,
  getFilteredCancellations,
  getFilteredRankings,
  getLatestEventDate,
  getRouteBoardInHours,
  getRouteBoardOfDay,
  getShameStreaks,
  getStopBoardInHours,
  getStopBoardOfDay,
  getTripBoardInHours,
  getTripBoardOfDay,
  startTripPunctuality,
  TODAY_REVALIDATE,
} from "@/lib/data";
import {
  alertsForMode,
  getServiceAlerts,
  getUpcomingAlerts,
  hasSevereAlert,
  networkWideAlerts,
  type ServiceAlert,
} from "@/lib/feed/at-alerts";
import { AREAS } from "@/lib/geo/areas";
import { MODE_NAME, modeWord, parseMode, type Mode } from "@/lib/mode";
import { homeCardPath, homeCardTitle, pageMetadata, parseHomeCard } from "@/lib/og";
import { preservedFilters } from "@/lib/page/filter-params";
import { filterLiveHours, resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import type { PeriodWindow } from "@/lib/page/range";
import {
  dayRangeNav,
  overviewHeading,
  parseRangeWindow,
  periodRangeNav,
  routeLinkParams,
  weekPeriodOf,
  windowPhrase,
} from "@/lib/page/range";
import { parseRankingsParams } from "@/lib/page/rankings";
import { buildShameHref, crownedRow, crownedTop, shameHoursParam } from "@/lib/page/shame";
import {
  hasRankingFilters,
  parseRankingFilters,
  rankingFilterParams,
  routeParamsWithHours,
  type RankingFilters,
} from "@/lib/ranking-filters";
import {
  deriveBoards,
  deriveOffSchedule,
  MIN_BOARD_EVENTS,
  MIN_MODE_EVENTS,
  parseDelayDirection,
  summariseRows,
} from "@/lib/rankings";
import { viewQuery } from "@/lib/route/explorer";
import { shownRouteSlugs } from "@/lib/route/slug";
import {
  parseSchoolFilter,
  rowAllowedBySchool,
  schoolDelta,
  schoolFilterParam,
  type SchoolFilter,
} from "@/lib/school-bus";
import { DATA_START_DAY, DATA_START_LABEL } from "@/lib/time/data-start";
import { DAY_TYPES } from "@/lib/time/day-type";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { soFarPhrase } from "@/lib/time/format";
import { requestNow, requestServiceDay } from "@/lib/time/request-now";
import {
  monthRangeLabel,
  nzLocalHour,
  serviceDayLabel,
  weekLabel,
  type DateRange,
} from "@/lib/time/service-day";
import { hourRangeClock, isHourInRange, type HourRange } from "@/lib/time/time-of-day";
import { buildHref, settleWithin, stripUnset } from "@/lib/utils";
import { canRankDay, canRankPeriod, periodStanding } from "@/lib/vehicle/busy-rank";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

/** Routes each board shows; the full ranking is on the Routes page. */
const BOARD_SIZE = 10;

/** Query params for the home page. */
interface HomeSearchParams {
  window?: string;
  period?: string;
  mode?: string;
  school?: string;
  dir?: string;
  day?: string;
  hours?: string;
  daytype?: string;
  area?: string;
}

/**
 * The shared-link card for this view: its day or period and filters go into
 * the card URL, so a link to an archived day unfurls with that day, not today.
 * A bare day link is titled with the day the page opens on, which before today
 * has opened is the day before; that one cached lookup is the page's own, so
 * the metadata adds no query.
 * @param root0 - Page props.
 * @param root0.searchParams - The page's query params.
 * @returns The Open Graph and Twitter metadata.
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams?: Promise<HomeSearchParams>;
}): Promise<Metadata> {
  const sp = (await searchParams) ?? {};
  const card = parseHomeCard(sp);
  if (card.window === "day" && card.day === null) {
    const today = await requestServiceDay();
    const { serviceDate } = await resolveShownDay(null, today);
    if (serviceDate !== today) card.day = serviceDate;
  }
  return pageMetadata({
    path: "/",
    description: SITE_DESCRIPTION,
    card: { title: homeCardTitle(card), path: homeCardPath(sp) },
  });
}

/**
 * Name a week or month for the vehicles card: the month's name, or a week's
 * first and last day.
 * @param window - "week" or "month".
 * @param range - The window's range.
 * @returns The label.
 */
function periodLabel(window: PeriodWindow, range: DateRange): string {
  return window === "month" ? monthRangeLabel(range) : weekLabel(range);
}

/**
 * The set filters in a few words ("Bus, 6am to 9am, Central +1"), for the
 * phone's folded Filters button, so the folded row still says what narrows the
 * page. Each filter adds a part only when it is off its default.
 * @param mode - The mode filter, or null for every mode.
 * @param schools - Which school services count.
 * @param filters - The time, day type and area filters.
 * @param live - Whether the window is the day still under way, for the time's wording.
 * @returns The summary, or null with every filter at its default.
 */
function filterSummary(
  mode: Mode | null,
  schools: SchoolFilter,
  filters: RankingFilters,
  live: boolean,
): string | null {
  const areas = labelsOf(AREAS, filters.areas);
  const parts = [
    mode ? MODE_NAME[mode] : null,
    schools === "include" ? "With school buses" : schools === "only" ? "School buses only" : null,
    filters.hours ? hourRangeClock(filters.hours, live) : null,
    labelOf(DAY_TYPES, filters.days) ?? null,
    areas.length === 0 ? null : areas.length === 1 ? areas[0] : `${areas[0]} +${areas.length - 1}`,
  ].filter((p): p is string => p != null);
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * Home for a week or month. The header and stepper render from two cheap cached
 * lookups; the ranking batch streams in behind them.
 * @param root0 - Props.
 * @param root0.window - "week" or "month".
 * @param root0.sp - The page's query params.
 * @returns Page markup.
 */
async function PeriodHome({
  window,
  sp,
}: {
  window: PeriodWindow;
  sp: HomeSearchParams;
}): Promise<JSX.Element> {
  const { mode, dir, schools } = parseRankingsParams(sp);
  // Anchor every window to the latest day with data so a quiet "today" still
  // shows a populated period. Today itself is one request-time clock read for
  // the whole render (see lib/time/request-now.ts).
  const [today, latest, earliest] = await Promise.all([
    requestServiceDay(),
    getLatestEventDate(),
    getEarliestDataDay(1),
  ]);
  const anchor = latest ?? new Date();
  const { range, period, nav } = periodRangeNav("/", window, sp.period, anchor, earliest, today);
  const filters = parseRankingFilters(sp, false);
  const view: PeriodView = {
    window,
    mode,
    dir,
    schools,
    period: period ?? undefined,
    range,
    anchor,
    filters,
  };
  // One read for the strip's How busy figure and the vehicles card's busiest day.
  const totals = startVehicleTotals({ mode, schools });
  // Ranked over all of a finished period, so a narrowed one goes without. So do school buses
  // alone: with none at weekends, no week or month of them is ever whole.
  const busy =
    period !== null &&
    schools !== "only" &&
    !hasRankingFilters(filters) &&
    canRankPeriod(window, period, today)
      ? {
          read: settleWithin(totals, VEHICLE_COUNT_WAIT_MS).then(
            (days) => days && periodStanding(window, period, days),
          ),
          // How busy has no month view, so a month opens its days instead.
          href: buildHref(window === "week" ? "/busy" : "/days", {
            window,
            period,
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          }),
        }
      : null;
  // Started here and not awaited: each band's data part awaits the one promise,
  // so the headings and chips between them never wait on the batch.
  const batch = loadPeriodBatch(view);
  const {
    mode: modePreserved,
    school: schoolPreserved,
    dir: dirPreserved,
  } = preservedFilters(
    { mode, schools, dir },
    { window, period: view.period, ...rankingFilterParams(filters) },
  );
  // Everything but the narrowing params, which the filter boxes set themselves.
  const filterPreserved = stripUnset({
    window,
    period: view.period,
    mode: mode ?? undefined,
    school: schoolFilterParam(schools),
    dir: dir ?? undefined,
  });
  // The shame boards take the same window and filters, so their links carry both.
  const shameNav = { window, period: view.period };
  // No direction: the home page's `dir` narrows its own route boards, and the
  // link goes to the trips board, which ranks whole runs and reads none.
  const shameFilter = { mode, schools, direction: null };

  // The same three bands as the day view; see its render for the layout rule.
  return (
    <main className="space-y-6">
      <section className="space-y-5">
        <PageHeader size="hero" title={overviewHeading(nav, period)} />
        {/* A commuter's own route or stop is the commonest question, so the
            way to it sits under the heading rather than three pages in. */}
        <SiteSearch size="hero" className="max-w-xl" />
      </section>

      <StickyBar>
        <RangeControls basePath="/" nav={nav} />
        {/* Folded behind one Filters button on a phone, so the verdict is not
              pushed a screen down under two rows of boxes. */}
        <FilterDisclosure summary={filterSummary(mode, schools, filters, false)}>
          <ModeUsageFilter
            active={mode}
            basePath="/"
            preservedParams={modePreserved}
            modes={batch.core.then((c) => c.availableModes)}
          />
          <SchoolBusToggle value={schools} basePath="/" preservedParams={schoolPreserved} />
          <RankingFilterMenus
            basePath="/"
            preservedParams={filterPreserved}
            hours={filters.hours}
            days={filters.days}
            areas={filters.areas}
            showDays
            nowHour={null}
          />
        </FilterDisclosure>
        <Link
          href={buildHref("/days", {
            window,
            period: view.period,
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          })}
          className="at-link ml-auto text-sm font-semibold"
        >
          Day by day
        </Link>
      </StickyBar>

      <section className="space-y-5">
        <Suspense fallback={<LoadingBlock label="Loading the verdict" />}>
          <PeriodVerdict
            batch={batch}
            busy={busy}
            cancelledHref={buildHref("/cancellations", {
              window,
              period: view.period,
              mode: mode ?? undefined,
              school: schoolFilterParam(schools),
            })}
          />
        </Suspense>
        <RankingFiltersNote filters={filters} window={window} live={false} />
      </section>

      <section className="space-y-4">
        <SectionLink
          title={`Worst of the ${window}`}
          href={buildShameHref("/shame/trip", shameNav, shameFilter)}
        />
        {/* One boundary for the three cards, not one each: they all read the same
            batch promise, so they arrive together and three wheels in a row would
            only be three ways of saying the same thing. */}
        <Suspense fallback={<LoadingBlock label="Loading the worst of the period" />}>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <PeriodTripCard
              batch={batch}
              when={windowPhrase(nav, period)}
              boardView={{
                window,
                period: view.period,
                mode: mode ?? undefined,
                school: schoolFilterParam(schools),
              }}
            />
            <PeriodRouteCard batch={batch} when={windowPhrase(nav, period)} />
            <PeriodStopCard batch={batch} when={windowPhrase(nav, period)} />
          </div>
        </Suspense>
      </section>

      <section className="space-y-4">
        <SectionLink
          title="Route rankings"
          href={buildHref("/routes", {
            window,
            period: view.period,
            ...viewQuery("all", { mode, school: schools, areas: filters.areas }),
          })}
        >
          <DelayFilter active={dir} basePath="/" preservedParams={dirPreserved} />
        </SectionLink>
        <Suspense fallback={<LoadingBlock label="Loading the route rankings" />}>
          <PeriodBoards batch={batch} view={view} />
        </Suspense>
      </section>

      <section className="space-y-4">
        <VehiclesHeading
          href={buildHref("/vehicles", {
            window,
            period: view.period,
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          })}
        />
        <Suspense fallback={<LoadingBlock label="Loading the vehicle counts" />}>
          <VehicleCards
            range={range}
            label={periodLabel(window, range)}
            mode={mode}
            schools={schools}
            totals={totals}
          />
        </Suspense>
      </section>
    </main>
  );
}

/**
 * Home: the network performance dashboard.
 * @param root0 - Page props.
 * @param root0.searchParams - Optional query params (window, period, mode, school, delay direction, day).
 * @returns Page markup.
 */
export default async function Home({
  searchParams,
}: {
  searchParams?: Promise<HomeSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  const window = parseRangeWindow(sp.window);
  if (window !== "day") return <PeriodHome window={window} sp={sp} />;
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const today = await requestServiceDay();
  clampDayParam("/", sp, today);
  dropTodayParam("/", sp, today);
  const mode = parseMode(sp.mode);
  const dir = parseDelayDirection(sp.dir);

  // Service day from ?day, or the one every day page opens on (the current day
  // once it has opened, else the day before).
  const requestedDay = resolveRequestedDay(sp.day);
  const shown = await resolveShownDay(requestedDay, today);
  const { range, serviceDate } = shown;
  // Time of day and area narrow the rankings and the KPI strip; a day is
  // already one kind of day, so the day type is a week and month filter only.
  const filters = parseRankingFilters(sp, true);
  // Filters narrow the route lists. School services (S###) are left out unless
  // ?school=1 adds them or ?school=only keeps them alone.
  const schools = parseSchoolFilter(sp.school);
  // AT's trip measures over the shown routes. They are kept per whole day, so a part-of-day
  // view goes without rather than show a figure the hours do not narrow; so does a view of
  // school services alone, which have no stop times to judge their trips by (the route page
  // skips a school route the same way). Started before the rankings, which it does not need.
  const sumTripPunctuality =
    filters.hours == null && schools !== "only"
      ? startTripPunctuality(range, TODAY_REVALIDATE)
      : null;
  // The streamed bands' reads start now rather than once the awaits below let
  // Suspense reach them, so their scans overlap the rankings. The shame cards'
  // own calls join these reads while they are still running.
  preloadHomeShame(range, { mode, schools }, filters.hours);
  const vehicleCounts = startVehicleCounts(range, mode, schools, filters.hours);
  const now = await requestNow();
  // Ranked on whole days, so a part of the day goes without.
  const busyReads = filters.hours ? null : startBusyReads(serviceDate, { mode, schools }, now);
  // Timed from here, so the wait overlaps the reads below rather than following them.
  const standingInTime = busyReads && settleWithin(busyReads.standing, VEHICLE_COUNT_WAIT_MS);
  // Kick the alerts fetch off early so it overlaps the queries below. Today's
  // alerts line streams it; a past day's banner awaits it at render.
  // Its 5-minute cache means only the first request in a window pays AT's
  // latency. Null when AT's feed did not answer.
  const alertsPromise = getServiceAlerts().catch((): null => null);
  // The KPI strip reflects exactly the visible rows, so the mode filter and the
  // school-bus toggle both flow through to the totals (no separate fleet query).
  // Cancellations are the exception: they produce no arrival row, so they need
  // their own count under the same filters.
  const cancellations = hasRankingFilters(filters)
    ? getFilteredCancellations(range, filters, { mode, schools }).then(
        (c) => [c.total, c.byRoute, schools === "include" ? c.withoutSchool : null] as const,
      )
    : Promise.all([
        getCancelledCount(range, { mode, schools }, TODAY_REVALIDATE),
        getCancelledByRoute(range, { mode, schools }, TODAY_REVALIDATE),
        // The count school services leave out, for the "+N" beside each figure.
        schools === "include"
          ? getCancelledCount(range, { mode, schools: "exclude" }, TODAY_REVALIDATE)
          : null,
      ]);
  const [rows, earliestDay, cancelled] = await Promise.all([
    getFilteredRankings(range, filters, TODAY_REVALIDATE),
    getEarliestDataDay(1),
    cancellations,
  ]);
  const [cancelledTotal, cancelledByRoute, cancelledWithoutSchool] = cancelled;
  // Only pin ?day on route links for a past day; today's links stay clean so they
  // don't bounce through dropTodayParam's redirect (a 307 on every click).
  const linkDay = dayLinkParam(serviceDate, today);
  const modeFiltered = mode ? rows.filter((r) => r.mode === mode) : rows;
  const visible = modeFiltered.filter((r) => rowAllowedBySchool(r, schools));
  const heroData = { ...summariseRows(visible), cancelled: cancelledTotal };
  const tripPunctuality =
    sumTripPunctuality?.(shownRouteSlugs(visible, cancelledByRoute.keys())) ?? null;
  // "+N" only when school services sit beside the rest; alone they add to nothing.
  const schoolAdded =
    schools === "include" ? schoolDelta(visible, cancelledTotal, cancelledWithoutSchool) : null;
  // A single-mode view uses a lower bar so low-frequency modes (ferries) appear.
  const boardMin = mode ? MIN_MODE_EVENTS : MIN_BOARD_EVENTS;
  // Mode chips are hidden when that mode has no qualifying rows for the day.
  const availableModes = new Set(rows.filter((r) => r.events >= boardMin).map((r) => r.mode));
  // Full ranked lists, for the counts: the boards show the top 10 and link to
  // the rest on the Routes page.
  const boards = deriveBoards(visible, { minEvents: boardMin, size: Infinity });
  const offSchedule = deriveOffSchedule(visible, {
    minEvents: boardMin,
    direction: dir,
    size: Infinity,
  });

  const {
    mode: modePreserved,
    school: schoolPreserved,
    dir: dirPreserved,
  } = preservedFilters(
    { mode, schools, dir },
    { day: requestedDay ?? undefined, ...rankingFilterParams(filters) },
  );
  // Everything but the narrowing params, which the filter boxes set themselves.
  const filterPreserved = stripUnset({
    day: requestedDay ?? undefined,
    mode: mode ?? undefined,
    school: schoolFilterParam(schools),
    dir: dir ?? undefined,
  });
  const routeParams = routeParamsWithHours(routeLinkParams("day", linkDay, null), filters.hours);
  // The hour under way today, so the time box can grey the hours still to come.
  const nowHour = linkDay === undefined ? nzLocalHour(now) : null;
  // A part of the day the clock is not in has either ended or not begun, so its
  // totals are not "so far" even on a day still running.
  const soFar =
    filters.hours && !isHourInRange(nzLocalHour(now), filters.hours)
      ? null
      : soFarPhrase(range.end, now);

  const nav = dayRangeNav(shown, earliestDay, today);
  const busyHref = buildHref("/busy", {
    day: linkDay,
    mode: mode ?? undefined,
    school: schoolFilterParam(schools),
  });

  // Three bands: the day's verdict, its shame, and the route rankings. Mode and
  // school sit in the first band because they filter all three; the direction
  // chips sit on the rankings heading because they filter only the off-schedule
  // board.
  return (
    <main className="space-y-6">
      <section className="space-y-5">
        <PageHeader size="hero" title={overviewHeading(nav, null)} />
        {/* A commuter's own route or stop is the commonest question, so the
            way to it sits under the heading rather than three pages in. */}
        <SiteSearch size="hero" className="max-w-xl" />
      </section>

      {/* Every control the page has, on one rule-bounded row. Stacked - window
            tabs, then the day stepper, then the mode chips, then the school
            toggle - they filled a phone screen before a single figure, so on a
            phone the filter boxes fold behind one Filters button. */}
      <StickyBar>
        <RangeControls basePath="/" nav={nav} />
        <FilterDisclosure summary={filterSummary(mode, schools, filters, linkDay === undefined)}>
          <ModeFilter
            active={mode}
            basePath="/"
            preservedParams={modePreserved}
            availableModes={availableModes}
          />
          <SchoolBusToggle value={schools} basePath="/" preservedParams={schoolPreserved} />
          <RankingFilterMenus
            basePath="/"
            preservedParams={filterPreserved}
            hours={filters.hours}
            days={null}
            areas={filters.areas}
            showDays={false}
            nowHour={nowHour}
          />
        </FilterDisclosure>
      </StickyBar>

      {/* A flex column rather than space-y, so the alerts line can take a later
          order on a phone without the margins following its old place. */}
      <section className="flex flex-col gap-5">
        {serviceDate === DATA_START_DAY && (
          <p className="text-sm text-at-muted">
            This is the first day on record. Nothing before {DATA_START_LABEL} was captured.
          </p>
        )}

        {/* Today links to the Alerts page in one line. A past day keeps the
            network-wide banner, labelled as running now: AT publishes no past
            alerts, so a count of today's would read as that day's. On a phone
            it drops below the verdict and the filters note, so the day's answer
            is the first thing under the controls; empty:hidden keeps an empty
            slot from adding a gap. */}
        <div className="empty:hidden max-sm:order-2">
          {linkDay === undefined ? (
            <Suspense fallback={null}>
              <HomeAlertsLine alertsPromise={alertsPromise} mode={mode} />
            </Suspense>
          ) : (
            <AlertBanner alerts={networkWideAlerts((await alertsPromise) ?? [])} pastWindow />
          )}
        </div>

        <FleetSummary
          data={heroData}
          verdict
          schoolAdded={schoolAdded}
          tripPunctuality={tripPunctuality}
          tripPunctualityNote={
            filters.hours == null ? null : "Whole trips only, not shown for a time range."
          }
          soFar={soFar}
          cancelledHref={buildHref("/cancellations", {
            day: linkDay,
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          })}
          // Left out until enough days are on record, and with areas chosen, which narrow the
          // strip but not the ranking.
          busy={
            standingInTime && filters.areas.length === 0 && canRankDay(serviceDate, today)
              ? { place: <BusyDayPlace read={standingInTime} />, href: busyHref }
              : null
          }
        />
        <div className="empty:hidden max-sm:order-1">
          <RankingFiltersNote filters={filters} window="day" live={linkDay === undefined} />
        </div>
      </section>

      <section className="space-y-4">
        {/* The boards rank a part of the day as the cards below do, so the link
            opens the list whose top row each card names. */}
        <SectionLink
          title="Worst of the day"
          href={buildShameHref(
            "/shame/trip",
            { day: linkDay, hours: filters.hours },
            { mode, schools, direction: null },
          )}
        />
        <Suspense fallback={<LoadingBlock label="Loading the worst of the day" />}>
          <HomeShameCards
            range={range}
            serviceDate={serviceDate}
            mode={mode}
            schools={schools}
            linkDay={linkDay}
            when={windowPhrase(nav, null)}
            hours={filters.hours}
          />
        </Suspense>
      </section>

      <section className="space-y-4">
        <SectionLink
          title="Route rankings"
          href={buildHref("/routes", {
            day: linkDay,
            ...viewQuery("all", { mode, school: schools, areas: filters.areas }),
          })}
        >
          <DelayFilter active={dir} basePath="/" preservedParams={dirPreserved} />
        </SectionLink>

        {mode && visible.every((r) => r.events < boardMin) && (
          <p className="text-sm text-at-muted">
            Not enough {modeWord(mode)} data for this day. Try the{" "}
            <Link
              href={buildHref("/", {
                window: "week",
                // The week this day sits in, not the running one.
                period: weekPeriodOf(serviceDate),
                mode,
                school: schoolFilterParam(schools),
                dir,
              })}
              className="at-link"
            >
              week
            </Link>{" "}
            or switch back to All.
          </p>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          <RankBoard
            title="Most off-schedule"
            accentClass="text-at-ink"
            rows={offSchedule.slice(0, BOARD_SIZE)}
            metric="delay"
            caption={OFF_SCHEDULE_CAPTION}
            cancelled={cancelledByRoute}
            routeParams={routeParams}
            total={offSchedule.length}
            minEvents={boardMin}
            seeAllHref={buildHref("/routes", {
              day: linkDay,
              ...viewQuery("off", { mode, school: schools, direction: dir, areas: filters.areas }),
            })}
          />
          <RankBoard
            title="Most reliable"
            accentClass="text-at-ontime"
            rows={boards.reliable.slice(0, BOARD_SIZE)}
            metric="onTime"
            caption={ON_TIME_SHARE_CAPTION}
            routeParams={routeParams}
            total={boards.reliable.length}
            minEvents={boardMin}
            seeAllHref={buildHref("/routes", {
              day: linkDay,
              ...viewQuery("reliable", { mode, school: schools, areas: filters.areas }),
            })}
          />
        </div>
      </section>

      <section className="space-y-4">
        <VehiclesHeading
          href={buildHref("/vehicles", {
            day: linkDay,
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          })}
        />
        <Suspense fallback={<LoadingBlock label="Loading the vehicle counts" />}>
          <VehicleCards
            range={range}
            label={linkDay ? serviceDayLabel(serviceDate) : "Today"}
            mode={mode}
            schools={schools}
            hours={filters.hours}
            live={linkDay === undefined}
            counts={vehicleCounts}
            busyDay={{ date: serviceDate, href: busyHref, reads: busyReads }}
          />
        </Suspense>
      </section>
    </main>
  );
}

/**
 * Start the board reads {@link HomeShameCards} makes, without waiting on them. A
 * failure is left to the cards' own calls to report.
 * @param range - The shown service day's window.
 * @param filter - The page's mode and school filter.
 * @param filter.mode - Mode filter, or null for every mode.
 * @param filter.schools - Which school services count.
 * @param hours - The part of the day the page is narrowed to, or null for all of it.
 */
function preloadHomeShame(
  range: DateRange,
  filter: { mode: Mode | null; schools: SchoolFilter },
  hours: HourRange | null,
): void {
  const reads: Promise<unknown>[] = hours
    ? [
        getTripBoardInHours(range, filter, hours, TODAY_REVALIDATE),
        getRouteBoardInHours(range, filter, hours, TODAY_REVALIDATE),
        getStopBoardInHours(range, filter, hours, TODAY_REVALIDATE),
      ]
    : [
        getTripBoardOfDay(range, filter, TODAY_REVALIDATE),
        getRouteBoardOfDay(range, filter, TODAY_REVALIDATE),
        getStopBoardOfDay(range, filter, TODAY_REVALIDATE),
      ];
  for (const read of reads) read.catch(() => undefined);
}

/**
 * Today's one-line link to the Alerts page ({@link AlertsLine}), counting the
 * alerts running now and coming up under the page's mode filter. Renders
 * nothing when AT's feed did not answer: the Alerts tab says so itself.
 * @param root0 - Props.
 * @param root0.alertsPromise - The alerts running now, or null when AT's feed did not answer.
 * @param root0.mode - Active mode filter, or null for every mode.
 * @returns The line, or null.
 */
async function HomeAlertsLine({
  alertsPromise,
  mode,
}: {
  alertsPromise: Promise<ServiceAlert[] | null>;
  mode: Mode | null;
}): Promise<JSX.Element | null> {
  const [running, upcoming] = await Promise.all([
    alertsPromise,
    getUpcomingAlerts().catch((): ServiceAlert[] => []),
  ]);
  if (!running) return null;
  const now = alertsForMode(running, mode);
  return (
    <AlertsLine
      href={buildHref(ALERTS_HREF, { mode: mode ?? undefined })}
      running={now.length}
      upcoming={alertsForMode(upcoming, mode).length}
      severe={hasSevereAlert(now)}
    />
  );
}

/**
 * Streamed "of the day" cards: the worst run, route and stop. Each crowns its
 * row as its board does ({@link crownedRow}, or {@link crownedTop} when a part
 * of the day is set, which also drops the whole-day counts and streak), so a
 * card never names what the board would not. Awaited off the critical path so
 * the shell renders at once.
 * @param root0 - Props.
 * @param root0.range - The resolved service-day window.
 * @param root0.serviceDate - The shown service date, for dropping hours still under way.
 * @param root0.mode - Active mode filter, or null for every mode.
 * @param root0.schools - Which school services count (default leave them out).
 * @param root0.linkDay - `?day=` value for past-day links, or undefined for today.
 * @param root0.when - The shown day as words ("today" or "that day").
 * @param root0.hours - The part of the day the page is narrowed to, or null for all of it.
 * @returns The three-card grid.
 */
async function HomeShameCards({
  range,
  serviceDate,
  mode,
  schools,
  linkDay,
  when,
  hours,
}: {
  range: DateRange;
  serviceDate: string;
  mode: Mode | null;
  schools: SchoolFilter;
  linkDay: string | undefined;
  when: string;
  hours: HourRange | null;
}): Promise<JSX.Element> {
  const filter = { mode, schools };
  if (hours) {
    const live = linkDay === undefined;
    const [trips, routes, stops] = await Promise.all([
      getTripBoardInHours(range, filter, hours, TODAY_REVALIDATE),
      getRouteBoardInHours(range, filter, hours, TODAY_REVALIDATE),
      getStopBoardInHours(range, filter, hours, TODAY_REVALIDATE),
    ]);
    const trip = crownedTop(trips.rows);
    const route = crownedTop(routes.rows);
    const stop = crownedTop(stops.rows);
    // "No shame from 7am to 10am today".
    const span = `from ${hourRangeClock(hours, live)} ${when}`;
    return (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <ShameOfDay
          trip={trip.row}
          ranked={trip.ranked}
          when={span}
          boardView={{
            day: linkDay,
            hours: shameHoursParam(hours),
            mode: mode ?? undefined,
            school: schoolFilterParam(schools),
          }}
        />
        <WorstRouteCard
          route={route.row}
          ranked={route.ranked}
          when={span}
          day={linkDay}
          hours={hours}
          live={live}
        />
        <WorstStopCard
          stop={stop.row}
          ranked={stop.ranked}
          when={span}
          day={linkDay}
          hours={hours}
          live={live}
        />
      </div>
    );
  }
  const tripsBoard = getTripBoardOfDay(range, filter, TODAY_REVALIDATE);
  // The crown streak needs only the trip board's crowned route, so it starts as
  // soon as that board lands rather than after all three. The card's trip holds
  // the day's crown, so that day starts the run; only the crown run is shown.
  const crownStreak = tripsBoard.then(async (b) => {
    const routeId = crownedRow(filterLiveHours(b.hours, serviceDate)).row?.routeId;
    if (!routeId) return 0;
    const streaks = await getShameStreaks("trip", [routeId], range, filter, { crownOnly: true });
    return 1 + (streaks.get(routeId)?.prevCrownedDays ?? 0);
  });
  const [shameTrips, shameRoutes, shameStops, crownedDays] = await Promise.all([
    tripsBoard,
    getRouteBoardOfDay(range, filter, TODAY_REVALIDATE),
    getStopBoardOfDay(range, filter, TODAY_REVALIDATE),
    crownStreak,
  ]);
  const tripHours = filterLiveHours(shameTrips.hours, serviceDate);
  const trip = crownedRow(tripHours);
  const route = crownedRow(filterLiveHours(shameRoutes.hours, serviceDate));
  const stop = crownedRow(filterLiveHours(shameStops.hours, serviceDate));
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {/* Each card opens what it names; the boards are a heading or a nav tab away. */}
      <ShameOfDay
        trip={trip.row}
        ranked={trip.ranked}
        hours={tripHours}
        crownedDays={crownedDays}
        when={when}
        boardView={{ day: linkDay, mode: mode ?? undefined, school: schoolFilterParam(schools) }}
      />
      <WorstRouteCard route={route.row} ranked={route.ranked} when={when} day={linkDay} />
      <WorstStopCard stop={stop.row} ranked={stop.ranked} when={when} day={linkDay} />
    </div>
  );
}
