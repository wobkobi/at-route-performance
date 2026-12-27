// src/app/shame/trip/page.tsx
// Shame-of-the-day page listing the most off-schedule run per hour (day view) or per day (week view).

import { LoadingBlock } from "@/components/Loading";
import { FlameCount } from "@/components/shame/FlameCount";
import {
  hourSlotRenderer,
  readDayStreaks,
  ShameBoard,
  ShameDayFlameSlot,
  ShameDayLabel,
  ShameHourLabel,
  ShameRankLabel,
  ShameRowBody,
  ShameSplitRow,
  ShameSubjectLink,
  type ShameRowContext,
} from "@/components/shame/ShameBoard";
import { ShameHeader } from "@/components/shame/ShameHeader";
import { NoDataYet } from "@/components/ui/NoDataYet";
import { cn } from "@/lib/cn";
import { countBy } from "@/lib/collections";
import {
  archiveIsEmpty,
  getEarliestDataDay,
  getFilterUsage,
  getLatestEventDate,
  getShameDayHours,
  getTripBoardInHours,
  getTripBoardOfDay,
  getTripBoardOfWeek,
  PERIOD_REVALIDATE,
  SHAME_MIN_STOPS,
  SHAME_RANKED_LIMIT,
  TODAY_REVALIDATE,
} from "@/lib/data";
import { formatCount, plural } from "@/lib/format";
import { cardPath, listShareCard, pageMetadata, parseShameCard, shameHeading } from "@/lib/og";
import { tripHref } from "@/lib/page/hrefs";
import {
  fillServiceHours,
  filterLiveHours,
  noHourStarted,
  resolveRequestedDay,
  resolveShownDay,
  serviceHourSpan,
} from "@/lib/page/nav";
import { dayRangeNav, periodInPhrase, periodRangeNav, windowPhrase } from "@/lib/page/range";
import {
  buildShameHref,
  hoursNoun,
  isCrownable,
  notStartedMessage,
  parseShameParams,
  pickWorst,
  shameDayListHref,
  shameHourHref,
  shameHoursLabel,
  shameHoursParam,
  type ShameFilter,
  type ShameSearchParams,
} from "@/lib/page/shame";
import { routeDisplayName } from "@/lib/route/slug";
import { schoolFilterParam } from "@/lib/school-bus";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { nzClockTime } from "@/lib/time/format";
import { requestServiceDay } from "@/lib/time/request-now";
import { nzHourLabel, serviceDayLabel, type DateRange } from "@/lib/time/service-day";
import { hoursInRange, type HourRange } from "@/lib/time/time-of-day";
import { boundFor } from "@/lib/trip/departure-label";
import { tripOriginParams } from "@/lib/trip/origin";
import type { ShameTrip } from "@/types/dashboard";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

/**
 * The ranked board's heading, for the tab and the page alike.
 * @param hours - The picked hours.
 * @returns The heading.
 */
function rankedTitle(hours: HourRange): string {
  return `Worst ${SHAME_RANKED_LIMIT} trips · ${shameHoursLabel(hours)}`;
}

/**
 * Title and shared-link card, built from the query alone so the metadata
 * never waits on the database.
 * @param root0 - Page props.
 * @param root0.searchParams - The page's query params.
 * @returns The page metadata.
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams?: Promise<ShameSearchParams>;
}): Promise<Metadata> {
  const sp = (await searchParams) ?? {};
  const card = parseShameCard("trip", sp);
  const { hours, view } = parseShameParams(sp);
  const description =
    "The most off-schedule trip of each hour or day on Auckland's buses, trains and ferries.";
  return pageMetadata({
    path: BASE,
    title: hours ? rankedTitle(hours) : shameHeading("trip", view),
    description,
    card: hours ? { title: rankedTitle(hours), path: cardPath(card) } : listShareCard(card),
  });
}

const BASE = "/shame/trip";

/**
 * Trip-page href for a shamed run, scoped to the run's own instant so the
 * timeline resolves to that day's run, and carrying the board it was opened
 * from so the trip page's back link returns to it.
 * @param t - The shamed run.
 * @param origin - The board's origin params, from {@link tripOriginParams}.
 * @returns The trip-page URL.
 */
function shamedTripHref(t: ShameTrip, origin: Record<string, string>): string {
  return tripHref(t.routeId, t.trip_id, t.scheduled_start, origin);
}

/**
 * The origin params a trip link off this board carries: its window and filters.
 * @param window - The board's window params (`day`, or `window` and `period`).
 * @param filter - The board's mode and school filter.
 * @returns The params.
 */
function boardOrigin(
  window: Record<string, string | undefined>,
  filter: ShameFilter,
): Record<string, string> {
  return tripOriginParams("shame", {
    ...window,
    mode: filter.mode,
    school: schoolFilterParam(filter.schools),
  });
}

/**
 * A shamed trip's detail line: where it was bound, when it left and how many
 * stops it recorded. Each piece keeps to one line when the row wraps.
 * @param props - Component props.
 * @param props.t - The shamed trip.
 * @returns The line's content.
 */
function TripDetail({ t }: { t: ShameTrip }): JSX.Element {
  return (
    <>
      {boundFor(t.headsign, t.mode)?.concat(" · ") ?? ""}
      <span className="whitespace-nowrap">{nzClockTime(t.scheduled_start)}</span> ·{" "}
      <span className="whitespace-nowrap">{plural(t.stops, "stop")}</span>
    </>
  );
}

/**
 * Week/month board body: runs the per-day worst-run fan-out and renders one row
 * per service day. Streams in behind the header so the shell never waits on a
 * cold period.
 * @param root0 - Props.
 * @param root0.range - The active window.
 * @param root0.filter - Active mode/school filter.
 * @param root0.periodWhen - The period as the words that follow "in" ("the last 7 days").
 * @param root0.origin - Origin params each trip link carries, for the trip page's way back.
 * @returns The populated board.
 */
async function TripRangeBoard({
  range,
  filter,
  periodWhen,
  origin,
}: {
  range: DateRange;
  filter: ShameFilter;
  periodWhen: string;
  origin: Record<string, string>;
}): Promise<JSX.Element> {
  const shame = await getTripBoardOfWeek(range, filter, PERIOD_REVALIDATE);
  const worstKey = shame.worst?.date ?? null;
  const routeDayCounts = countBy(shame.days, (d) => d.routeId);

  /**
   * Render one range-view day row.
   * @param t - The day's worst run.
   * @param ctx - Surface context from the board.
   * @returns The row anchor element.
   */
  const renderWeekRow = (t: ShameTrip, ctx: ShameRowContext): JSX.Element => {
    const isWorst = t.date === worstKey;
    const name = routeDisplayName(t);
    const dayCount = routeDayCounts.get(t.routeId) ?? 0;
    return (
      <ShameSplitRow
        ctx={ctx}
        worst={isWorst}
        label={
          t.date ? (
            <ShameDayLabel
              date={t.date}
              href={shameDayListHref(BASE, dayLinkParam(t.date), filter)}
              linkLabel={`Worst ${SHAME_RANKED_LIMIT} trips on ${serviceDayLabel(t.date)}`}
            />
          ) : (
            <span className="w-20 shrink-0" />
          )
        }
      >
        <ShameRowBody
          route={t}
          subject={<ShameSubjectLink href={shamedTripHref(t, origin)}>{name}</ShameSubjectLink>}
          worst={isWorst}
          flame={
            dayCount > 1 && (
              <FlameCount
                kind="crown"
                count={dayCount}
                worst={isWorst}
                label={`${name} appeared as the worst trip on ${dayCount} days in ${periodWhen}`}
              />
            )
          }
          detail={<TripDetail t={t} />}
          figures={t}
        />
      </ShameSplitRow>
    );
  };

  return (
    <ShameBoard
      items={shame.days}
      keyOf={(t, i) => t.date ?? String(i)}
      emptyMessage={`No trips recorded in ${periodWhen}.`}
      renderRow={renderWeekRow}
    />
  );
}

/**
 * Day board body: the day's hourly rows, awaited behind the header's Suspense
 * boundary so the window controls and filters are on screen while the run
 * queries run.
 * @param root0 - Props.
 * @param root0.range - The shown day's 4am-to-4am window.
 * @param root0.serviceDate - The shown service date.
 * @param root0.filter - Active mode/school filter.
 * @param root0.dayWhen - The day as the row copy names it ("today" / "that day").
 * @param root0.linkDay - The shown day's param for links, or undefined for today.
 * @param root0.origin - Origin params each trip link carries, for the trip page's way back.
 * @returns The board.
 */
async function TripDayBoard({
  range,
  serviceDate,
  filter,
  dayWhen,
  linkDay,
  origin,
}: {
  range: DateRange;
  serviceDate: string;
  filter: ShameFilter;
  dayWhen: string;
  linkDay: string | undefined;
  origin: Record<string, string>;
}): Promise<JSX.Element> {
  const [shame, dayHours] = await Promise.all([
    getTripBoardOfDay(range, filter, TODAY_REVALIDATE),
    getShameDayHours(range, filter, TODAY_REVALIDATE),
  ]);
  const visibleHours = filterLiveHours(shame.hours, serviceDate);
  const daySpan = serviceHourSpan(dayHours);
  const routeHourCounts = countBy(visibleHours, (h) => h.routeId);
  // A cold walk streams its flames in after the board rather than holding it.
  const { streaks } = await readDayStreaks("trip", [...routeHourCounts.keys()], range, filter);

  const worst = pickWorst(visibleHours);
  const worstKey = worst && isCrownable(worst) ? `${worst.hour}-${worst.trip_id}` : null;
  const noneNotablyBad = visibleHours.length > 0 && worstKey === null;

  /**
   * Render one day-view hour row: the row opens the hour's worst runs, the
   * route number the run itself.
   * @param t - The hour's worst run.
   * @param ctx - Surface context from the board.
   * @returns The row element.
   */
  const renderDayRow = (t: ShameTrip, ctx: ShameRowContext): JSX.Element => {
    const isWorst = worstKey === `${t.hour}-${t.trip_id}`;
    const name = routeDisplayName(t);
    const hourCount = routeHourCounts.get(t.routeId) ?? 0;
    return (
      <ShameSplitRow
        ctx={ctx}
        worst={isWorst}
        label={
          <ShameHourLabel
            hour={t.hour}
            serviceDate={serviceDate}
            href={shameHourHref(BASE, linkDay, t.hour, filter)}
            linkLabel={`Worst ${SHAME_RANKED_LIMIT} trips starting in the ${nzHourLabel(t.hour)} hour`}
          />
        }
      >
        <ShameRowBody
          route={t}
          subject={<ShameSubjectLink href={shamedTripHref(t, origin)}>{name}</ShameSubjectLink>}
          worst={isWorst}
          flame={
            <ShameDayFlameSlot
              name={name}
              noun="trip"
              worst={isWorst}
              hourCount={hourCount}
              routeId={t.routeId}
              streaks={streaks}
              hoursLabel={`${name} appeared in ${hourCount} hourly slots ${dayWhen}`}
            />
          }
          detail={<TripDetail t={t} />}
          figures={t}
        />
      </ShameSplitRow>
    );
  };

  const renderHourSlot = hourSlotRenderer(renderDayRow, serviceDate, () => ({
    title: "No trip fits this hour",
    reason: `No trip starting this hour recorded ${SHAME_MIN_STOPS} stops`,
  }));

  return (
    <ShameBoard
      items={visibleHours.length > 0 ? fillServiceHours(visibleHours, serviceDate, daySpan) : []}
      keyOf={(slot) => String(slot.hour)}
      emptyMessage={`No trips recorded ${dayWhen}.`}
      footerMessage="No trips were notably off schedule during these hours."
      showFooter={noneNotablyBad}
      renderRow={renderHourSlot}
    />
  );
}

/**
 * Day board narrowed to part of the day (or the whole day, from a week or month
 * row): its worst runs, in the hourly board's row style with the rank in the
 * hour's place.
 * @param root0 - Props.
 * @param root0.range - The shown day's 4am-to-4am window.
 * @param root0.serviceDate - The shown service date.
 * @param root0.filter - Active mode/school filter.
 * @param root0.hours - The part of the day.
 * @param root0.origin - Origin params each trip link carries, for the trip page's way back.
 * @returns The board.
 */
async function TripHoursBoard({
  range,
  serviceDate,
  filter,
  hours,
  origin,
}: {
  range: DateRange;
  serviceDate: string;
  filter: ShameFilter;
  hours: HourRange;
  origin: Record<string, string>;
}): Promise<JSX.Element> {
  const { rows, total } = await getTripBoardInHours(range, filter, hours, TODAY_REVALIDATE);
  const crowned = isCrownable(rows[0] ?? null);

  /**
   * Render one ranked run.
   * @param t - The run.
   * @param ctx - Surface context from the board.
   * @returns The row anchor element.
   */
  const renderRow = (t: ShameTrip, ctx: ShameRowContext): JSX.Element => {
    const rank = rows.indexOf(t) + 1;
    const isWorst = crowned && rank === 1;
    return (
      <Link href={shamedTripHref(t, origin)} className={cn(ctx.anchorClass, isWorst && "at-worst")}>
        <ShameRankLabel rank={rank} />
        <ShameRowBody
          route={t}
          subject={<span className="font-semibold text-at-ink">{routeDisplayName(t)}</span>}
          worst={isWorst}
          detail={<TripDetail t={t} />}
          figures={t}
        />
      </Link>
    );
  };

  return (
    <ShameBoard
      items={rows}
      keyOf={(t) => t.trip_id}
      emptyMessage={
        noHourStarted(hoursInRange(hours), serviceDate)
          ? notStartedMessage(hours)
          : `No trip with ${SHAME_MIN_STOPS} stops started ${hoursNoun(hours)}.`
      }
      footerMessage={`Showing the worst ${SHAME_RANKED_LIMIT} of ${formatCount(total)} trips.`}
      showFooter={total > rows.length}
      renderRow={renderRow}
    />
  );
}

/**
 * Shame of the Day / Week: the most off-schedule run of each hour (day view) or
 * each service day (week view).
 * @param root0 - Page props.
 * @param root0.searchParams - Optional query params (`day`, `window`, `period`).
 * @returns Page markup.
 */
export default async function TripShamePage({
  searchParams,
}: {
  searchParams?: Promise<ShameSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  if (await archiveIsEmpty()) return <NoDataYet />;
  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const today = await requestServiceDay();
  const { filter, view, subtitle, hours } = parseShameParams(sp);
  if (view === "day") {
    clampDayParam(BASE, sp, today);
    dropTodayParam(BASE, sp, today);
  }

  if (view !== "day") {
    // Cheap cached bounds for the stepper; the heavy per-day fan-out streams in
    // behind the header via Suspense. The window is anchored to the latest day
    // with data, as the home page anchors its own, so this board and the home
    // card that opens it cover the same days.
    const [latest, earliestDay] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);
    const {
      range: activeRange,
      period: periodParam,
      nav: rangeControls,
    } = periodRangeNav(BASE, view, sp.period, latest ?? new Date(), earliestDay, today);
    const periodNoun = view;
    const rangeNav = { window: view, period: periodParam ?? undefined };

    return (
      <main className="space-y-4">
        <ShameHeader
          title={shameHeading("trip", view)}
          subtitle={`The most off-schedule trip of each day · ${subtitle}`}
          activeTab="trip"
          tabHrefs={{
            trip: buildShameHref(BASE, rangeNav, filter),
            route: buildShameHref("/shame/route", rangeNav, filter),
            stop: buildShameHref("/shame/stop", rangeNav, filter),
          }}
          basePath={BASE}
          nav={rangeControls}
          filter={{
            mode: filter.mode,
            schools: filter.schools,
            usage: getFilterUsage(activeRange),
            nav: rangeNav,
          }}
        />
        <Suspense fallback={<LoadingBlock label="Loading the board" />}>
          <TripRangeBoard
            range={activeRange}
            filter={filter}
            periodWhen={periodInPhrase(periodNoun, periodParam)}
            origin={boardOrigin(rangeNav, filter)}
          />
        </Suspense>
      </main>
    );
  }

  // Day view (default): worst trip per hour.
  const [shown, earliestDay] = await Promise.all([
    resolveShownDay(resolveRequestedDay(sp.day), today),
    getEarliestDataDay(1),
  ]);
  const { range, serviceDate } = shown;
  const dayNav = dayRangeNav(shown, earliestDay, today);
  const linkDay = dayLinkParam(serviceDate, today);

  return (
    <main className="space-y-4">
      <ShameHeader
        title={hours ? rankedTitle(hours) : shameHeading("trip", "day")}
        subtitle={
          hours
            ? `The most off-schedule trips starting ${hoursNoun(hours)} · ${subtitle}`
            : `The most off-schedule trip of each hour · ${subtitle}`
        }
        activeTab="trip"
        tabHrefs={{
          trip: buildShameHref(BASE, { day: linkDay, hours }, filter),
          route: buildShameHref("/shame/route", { day: linkDay, hours }, filter),
          stop: buildShameHref("/shame/stop", { day: linkDay, hours }, filter),
        }}
        basePath={BASE}
        nav={dayNav}
        filter={{
          mode: filter.mode,
          schools: filter.schools,
          usage: getFilterUsage(range),
          nav: { day: linkDay, hours: shameHoursParam(hours) },
        }}
        allHoursHref={hours ? buildShameHref(BASE, { day: linkDay }, filter) : undefined}
      />
      <Suspense fallback={<LoadingBlock label="Loading the board" />}>
        {hours ? (
          <TripHoursBoard
            range={range}
            serviceDate={serviceDate}
            filter={filter}
            hours={hours}
            origin={boardOrigin({ day: linkDay, hours: shameHoursParam(hours) }, filter)}
          />
        ) : (
          <TripDayBoard
            range={range}
            serviceDate={serviceDate}
            filter={filter}
            dayWhen={windowPhrase(dayNav, null)}
            linkDay={linkDay}
            origin={boardOrigin({ day: linkDay }, filter)}
          />
        )}
      </Suspense>
    </main>
  );
}
