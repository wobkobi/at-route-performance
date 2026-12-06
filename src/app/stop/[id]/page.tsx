// src/app/stop/[id]/page.tsx
// Stop detail page showing a single stop's punctuality, worst routes,
// and map location over a day, week or month, like the route page. The day view
// opens on the same day as every other day page (see resolveShownDay), and the
// net-average wording stays mode-less because a stop mixes modes
// (no single on-time window). `?mode` filters nothing here; it is only carried on
// to the stop lists and other stops the page links to. A station page stands for several GTFS stops, so
// its alerts are resolved across every platform behind it: AT keys those to raw
// stop ids, and matching the station's own id hit nothing. Its departures are
// the other way round - AT's schedule answers the parent id for every platform
// at once, so the board asks once.

import { AlertBanner } from "@/components/AlertBanner";
import { RangeControls } from "@/components/date/RangeControls";
import { LoadingBlock } from "@/components/Loading";
import { StopDotKey } from "@/components/map/MapLegend";
import StopMapWrapper from "@/components/map/StopMapWrapper";
import { PunctualityStat, StatCell, type PunctualityBreakdown } from "@/components/PunctualityStat";
import { RankBoard } from "@/components/ranking/RankBoard";
import { NextDepartures } from "@/components/stop/NextDepartures";
import { StopSchedule } from "@/components/StopSchedule";
import { CELL_CLASS, DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { NoRecords } from "@/components/ui/EmptyState";
import { OffScheduleValue } from "@/components/ui/OffScheduleValue";
import { PageHeader } from "@/components/ui/PageHeader";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import { MEASURED_AGAINST, OFF_SCHEDULE_CAPTION } from "@/lib/copy";
import {
  getEarliestDataDay,
  getLatestEventDate,
  getRouteModeMap,
  getRouteNames,
  getStationSiblings,
  getStopIdentity,
  getStopLiveStatus,
  getStopStats,
  LIVE_DAY_REVALIDATE,
  revalidateFor,
  stationIdForParent,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import {
  alertsForStop,
  getServiceAlerts,
  getUpcomingAlerts,
  type ServiceAlert,
} from "@/lib/feed/at-alerts";
import { getStopDepartures, type StopDepartures } from "@/lib/feed/at-stop-trips";
import { formatCount, formatDuration, formatPct, UNKNOWN_VALUE } from "@/lib/format";
import { fareZonesOf } from "@/lib/geo/fare-zone-geo";
import { FARE_ZONE_LABEL } from "@/lib/geo/fare-zones";
import { parseMode, type Mode } from "@/lib/mode";
import { cardPath, cardWhenSuffix, pageMetadata, parseStopCard } from "@/lib/og";
import { routeHref, stopHref, type LinkQuery } from "@/lib/page/hrefs";
import { resolveRequestedDay, resolveShownDay } from "@/lib/page/nav";
import {
  dayRangeNav,
  parseRangeWindow,
  periodForCarriedDay,
  periodRangeNav,
  rangeViewParams,
  routeLinkParams,
  windowPhrase,
  type RangeNav,
} from "@/lib/page/range";
import { departuresFromNow, serviceClockNow } from "@/lib/stop/departure-board";
import { dominantStopMode, stopGrain } from "@/lib/stop/grain";
import {
  departuresWithinHorizon,
  nextDeparturesCount,
  type LiveDepartureStatus,
} from "@/lib/stop/live-departures";
import {
  MIN_PLATFORM_EVENTS,
  platformNoun,
  platformsDiffer,
  type PlatformRow,
} from "@/lib/stop/station-platforms";
import { clampDayParam, dayLinkParam, dropTodayParam } from "@/lib/time/day-url";
import { requestServiceDay } from "@/lib/time/request-now";
import type { DateRange } from "@/lib/time/service-day";
import { buildHref } from "@/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { Fragment, Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

/** Query params for the stop detail page. */
interface StopSearchParams {
  /** `week` or `month`; the day view when absent. */
  window?: string;
  day?: string;
  /** The week's Monday or the month (`YYYY-MM`) a week or month view shows. */
  period?: string;
  /** The mode the reader arrived filtering by, carried to the worst-stops board and other stops. */
  mode?: string;
  /** `all` asks the departures board for the whole service day. */
  sched?: string;
  /** A route slug to narrow the departures board to. */
  sroute?: string;
}

/**
 * A stop id from its URL segment, decoded when it decodes cleanly. A raw "%"
 * in a hand-typed URL would otherwise throw URIError and 500 the page, so a
 * segment that does not decode is taken as it is.
 * @param raw - The segment.
 * @returns The stop id.
 */
function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Per-stop page title, so a tab and a shared link name the stop rather than
 * repeating the site title. The shared link's card and title name the day the
 * link carries, which the card reads from the query rather than from the
 * resolved day - so nothing here needs to know which day the page will show.
 * The name comes from {@link getStopIdentity}, a day-independent lookup, rather
 * than from the day's figures: the title says which stop this is, not how it ran.
 * @param root0 - Page props.
 * @param root0.params - Promise resolving to the dynamic params `{ id }`.
 * @param root0.searchParams - Optional query params (`day`).
 * @returns Title, description and card metadata for the stop.
 */
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<StopSearchParams>;
}): Promise<Metadata> {
  const id = decodeSegment((await params).id);
  const sp = (await searchParams) ?? {};
  // Undefined when the read failed, which is an outage rather than a missing stop.
  const identity = await getStopIdentity(id).catch(readFallback("stop-identity", undefined));
  if (identity === null) return { title: "Stop not found" };
  if (!identity) return { title: "Stop" };
  const { name } = identity;
  const card = parseStopCard(id, sp);
  const description = `On-time performance at ${name} ${MEASURED_AGAINST}`;
  return pageMetadata({
    path: stopHref(id),
    title: name,
    description,
    card: { title: `${name}${cardWhenSuffix(card)}`, path: cardPath(card) },
  });
}

/**
 * Stop detail page: how a single stop performed across every route over a day,
 * week or month - overall punctuality, the worst routes calling there, and the
 * stop's spot on the map - with the next departures and the schedule below. The
 * window controls match the route page's, so a route > stop hop keeps the
 * window being read; the schedule stays about one day, today unless a past day
 * is shown.
 * @param root0 - Page props.
 * @param root0.params - Promise resolving to the dynamic params `{ id }`.
 * @param root0.searchParams - Optional query params (`window`, `day`, `period`, `mode`, `sched`, `sroute`).
 * @returns Page markup.
 */
export default async function StopPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<StopSearchParams>;
}): Promise<JSX.Element> {
  const id = decodeSegment((await params).id);
  const sp = (await searchParams) ?? {};
  const station = await stationIdForParent(id);
  if (station) permanentRedirect(buildHref(stopHref(station), { ...sp }));
  const window = parseRangeWindow(sp.window);
  const periodWindow = window === "day" ? null : window;
  const mode = parseMode(sp.mode);

  // One request-time clock read for the whole render, taken before the day-param redirects below
  // so none of them reads the clock during the static prerender (see lib/time/request-now.ts).
  const today = await requestServiceDay();
  const stopPath = stopHref(id);
  if (periodWindow === null) {
    clampDayParam(stopPath, sp, today);
    dropTodayParam(stopPath, sp, today);
  }

  // Start the alerts fetch early so it overlaps the stats query. The banner is
  // awaited rather than streamed: it sits above the page's content, and letting
  // it pop in afterwards shoved everything below it down as the reader arrived.
  const alertsPromise = getServiceAlerts();
  // The stop query waits only on the window's range; the archive's first day
  // and the sibling lookup, which need neither, run beside both. A week or
  // month needs the first day for its range, so it waits on that too.
  const earliestRead = getEarliestDataDay(1);
  const shownRead =
    periodWindow === null ? resolveShownDay(resolveRequestedDay(sp.day), today) : null;
  const periodRead =
    periodWindow === null
      ? null
      : Promise.all([getLatestEventDate(), earliestRead]).then(([latest, earliest]) =>
          periodRangeNav(
            stopPath,
            periodWindow,
            // A link carrying only a day (the nav, a route's day view) lands on
            // the week or month holding it rather than on the current one.
            periodForCarriedDay(periodWindow, sp.period, sp.day, today),
            latest ?? new Date(),
            earliest,
            today,
          ),
        );
  const rangeRead: Promise<DateRange> = shownRead
    ? shownRead.then((s) => s.range)
    : periodRead!.then((p) => p.range);
  const revalidate = periodWindow === null ? LIVE_DAY_REVALIDATE : revalidateFor(periodWindow);
  const [shown, periodView, earliestDay, stats, siblings] = await Promise.all([
    shownRead,
    periodRead,
    earliestRead,
    rangeRead.then((r) => getStopStats(id, r, revalidate)),
    getStationSiblings(id),
  ]);
  if (!stats) notFound();

  let range: DateRange;
  let nav: RangeNav;
  let period: string | null = null;
  // The shown day on the day view; null on a week or month.
  let serviceDate: string | null = null;
  if (shown) {
    range = shown.range;
    nav = dayRangeNav(shown, earliestDay, today);
    serviceDate = shown.serviceDate;
  } else {
    ({ range, nav, period } = periodView!);
  }
  // Today's links stay clean (no ?day) so they don't bounce through the redirect.
  const linkDay = serviceDate === null ? undefined : dayLinkParam(serviceDate, today);
  const rangeParams = rangeViewParams(window, linkDay, period);
  // What a link to another stop, or to a stop list, carries: the window and the
  // reader's mode, so the hop lands on the same view.
  const stopParams = { ...rangeParams, mode: mode ?? undefined };
  const routeParams = routeLinkParams(window, serviceDate, period, today);
  const phrase = windowPhrase(nav, period);
  // Whether the window is over, so the alerts read as past: a past day, or a
  // stepped-back week or month (the rolling ones reach today).
  const pastWindow = periodWindow === null ? linkDay !== undefined : period !== null;
  // The schedule is one day: the shown day on the day view, today otherwise.
  const scheduleDate = serviceDate ?? today;

  const { stop, summary, routes, routes_count } = stats;
  const zones = fareZonesOf(stop.lat, stop.lon);
  // A station's platform ids beside their labels, in the same order the group
  // resolved them; empty for a single stop.
  const platformLabels = new Map(
    stats.platform_labels.length === stats.platform_ids.length
      ? stats.platform_ids.map((pid, i) => [pid, stats.platform_labels[i]!] as const)
      : [],
  );
  const noun = platformNoun(stats.platform_labels.map((label) => ({ label })));
  const board = loadStopBoard(stats.schedule_stop_id, stats.platform_ids, scheduleDate);
  const nextRows = nextDeparturesCount(routes.length);
  // Net-average wording stays mode-less: a stop mixes modes, so no single window.
  const punctuality: PunctualityBreakdown = {
    on_time_pct: summary?.on_time_pct ?? null,
    early_pct: summary?.early_pct ?? null,
    late_pct: summary?.late_pct ?? null,
    avg_delay_sec: summary?.avg_delay_sec ?? null,
    avg_abs_delay_sec: summary?.avg_abs_delay_sec ?? null,
    // No stop figure anywhere on the site takes the cancellation penalty: it is
    // counted per route per service day, and there is no defensible way to
    // charge one stop its share. A stop served by a route that cancelled half
    // its trips therefore reads healthy, and the footnote now says so.
    cancellations: "excluded",
  };

  return (
    <main className="space-y-4">
      <PageHeader
        // What the figures below cover: one pole, or every pole of a place
        // averaged together. A grouped page says how many, because its single
        // on-time figure is their average and nothing else on the page says so
        // unless the per-platform table earned its space.
        eyebrow={stopGrain(
          dominantStopMode(stats.routes),
          stats.platform_labels,
          stats.platform_ids.length,
        )}
        title={stop.name}
        actions={<RangeControls basePath={stopPath} nav={nav} />}
      >
        {zones.length > 0 && (
          <p className="mt-0.5 text-sm text-at-muted">
            {zones.length === 1 ? "Fare zone " : "On a boundary, in fare zones "}
            {zones.map((z, i) => (
              <Fragment key={z}>
                {i > 0 && " and "}
                <Link href={buildHref("/routes", { ...stopParams, zone: z })} className="at-link">
                  {FARE_ZONE_LABEL[z]}
                </Link>
              </Fragment>
            ))}
          </p>
        )}
        {/* AT models an interchange as two or more parent stations and this page
              stands for one of them, so without these links a reader at Manukau's
              bus station has no way to its trains. The names are AT's own, which
              is why a link is only offered when it reads differently from the
              title above it (see siblingsByStation). */}
        {siblings && (
          <p className="mt-1 text-sm text-at-muted">
            Also at {siblings.place}:{" "}
            {siblings.siblings.map((s, i) => (
              <Fragment key={s.id}>
                {i > 0 && ", "}
                <Link href={stopHref(s.id, stopParams)} className="at-link">
                  {s.name}
                </Link>
              </Fragment>
            ))}
          </p>
        )}
        {/* The ways on from a stop: most readers arrive from a search or a
            route and want the timetable, so it is a jump rather than a scroll
            past the map. The worst-stops board stays as the one page that lists
            other stops. */}
        <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <a href="#departures" className="at-link">
            Departures
          </a>
          <Link
            href={buildHref("/compare", { kind: "stops", ids: id, ...rangeParams })}
            className="at-link"
          >
            Compare with other stops
          </Link>
          <Link href={buildHref("/shame/stop", stopParams)} className="at-link">
            Worst stops {phrase}
          </Link>
        </p>
      </PageHeader>

      <StopAlertBanner
        alertsPromise={alertsPromise}
        stopIds={[...stats.platform_ids, id]}
        pastWindow={pastWindow}
      />

      <Panel>
        <div className="grid grid-cols-2 sm:grid-cols-4">
          <StatCell label="Arrivals">{formatCount(summary?.events ?? 0)}</StatCell>
          <StatCell label="Routes">{formatCount(routes_count)}</StatCell>
          <PunctualityStat
            bare
            variant="average"
            label="Avg off by"
            value={
              summary?.avg_abs_delay_sec == null
                ? UNKNOWN_VALUE
                : formatDuration(summary.avg_abs_delay_sec)
            }
            breakdown={punctuality}
          />
          <PunctualityStat
            bare
            variant="split"
            label="On time"
            value={formatPct(summary?.on_time_pct)}
            breakdown={punctuality}
          />
        </div>
        {/* "Arrivals 0" is a fact and the dashes beside it are an admission of
            ignorance, so side by side they describe one absence two ways and a
            reader cannot tell a quiet day from a missing one. The aggregation
            returns no summary row only when nothing matched, so this names which
            it is rather than leaving the strip to be read either way. */}
        {summary === null && (
          <NoRecords
            inset
            range={range}
            nav={nav}
            todayHref={stopPath}
            className="border-t border-at-border px-4 py-3"
          >
            {`No arrivals were recorded at this stop ${phrase}, so there is nothing to average.`}
          </NoRecords>
        )}
      </Panel>

      {/* Empty unless the platforms earn the space - the gate is in
          platformBreakdown. It sits straight under the strip because what it
          says is about the strip: the single figure above covers platforms that
          did not agree. */}
      {stats.platforms.length > 0 && (
        <PlatformTable
          stopName={stop.name}
          rows={stats.platforms}
          stopParams={stopParams}
          routeParams={routeParams}
          phrase={phrase}
        />
      )}

      {/* The map shares a row with the worst-routes board on a wide screen: one
          stop's dot in a full-width strip is mostly empty street. The map takes
          the column's height, and a short board leaves room under it for the
          next departures (see nextDeparturesCount). The board comes first, so a
          phone reaches the routes calling here before a screenful of map. */}
      <div className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-4 lg:space-y-0">
        <div className="space-y-4">
          <RankBoard
            title="Worst routes here"
            headingLevel="h2"
            accentClass="text-at-ink"
            rows={routes}
            metric="delay"
            caption={OFF_SCHEDULE_CAPTION}
            routeParams={routeParams}
            compactKey
          />
          {nextRows > 0 && (
            // No fallback: the list joins the column when the departures land,
            // which only stretches the map beside it.
            <Suspense fallback={null}>
              <NextDeparturesSection
                board={board}
                rows={nextRows}
                platformLabels={platformLabels}
                platformNoun={noun}
                routeParams={routeParams}
              />
            </Suspense>
          )}
        </div>

        <Panel pad="sm" className="lg:flex lg:flex-col">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <SectionHeading>Where it is</SectionHeading>
            <StopDotKey noReading={summary?.avg_delay_sec == null} lone />
          </div>
          <StopMapWrapper
            stops={[
              {
                stop_id: stop.stop_id,
                name: stop.name,
                lat: stop.lat,
                lon: stop.lon,
                avg_delay_sec: summary?.avg_delay_sec ?? null,
                on_time_pct: summary?.on_time_pct ?? null,
                avg_abs_delay_sec: summary?.avg_abs_delay_sec ?? null,
              },
            ]}
            selectedStopId={stop.stop_id}
            className="h-[min(25rem,60svh)] lg:h-auto lg:min-h-80 lg:flex-1"
          />
          <p className="mt-2 text-xs text-at-muted">
            {`The dot is this stop, coloured by how early or late arrivals here were on average ${phrase}.`}
          </p>
        </Panel>
      </div>

      <Suspense fallback={<LoadingBlock label="Loading the departures" />}>
        <StopScheduleSection
          board={board}
          serviceDate={scheduleDate}
          showAll={sp.sched === "all"}
          nowHref={buildHref(stopPath, { ...sp, sched: undefined })}
          allHref={buildHref(stopPath, { ...sp, sched: "all" })}
          routeParams={routeParams}
          routeFilter={/^[A-Za-z0-9-]{1,30}$/.test(sp.sroute ?? "") ? sp.sroute! : null}
          routeFilterHref={(slug) => buildHref(stopPath, { ...sp, sroute: slug ?? undefined })}
          platformLabels={platformLabels}
          platformNoun={noun}
        />
      </Suspense>
    </main>
  );
}

/**
 * Per-platform figures for a grouped station, rendered only for the platforms
 * platformBreakdown has already decided are worth listing and in the order it
 * put them.
 * @param root0 - Props.
 * @param root0.stopName - The station's name, for the sentence above the table.
 * @param root0.rows - The platforms to list.
 * @param root0.stopParams - Params each platform link carries (the window and mode).
 * @param root0.routeParams - Params each route link carries.
 * @param root0.phrase - The window as words ("today", "over the last 7 days").
 * @returns The section.
 */
function PlatformTable({
  stopName,
  rows,
  stopParams,
  routeParams,
  phrase,
}: {
  stopName: string;
  rows: PlatformRow[];
  stopParams: LinkQuery;
  routeParams: LinkQuery;
  phrase: string;
}): JSX.Element {
  const noun = platformNoun(rows);
  // Two different facts get a station here, so the sentence names the one that
  // applies: platforms that ran differently, or platforms that agree and differ
  // only in which routes leave from them.
  const differ = platformsDiffer(rows);
  return (
    <Panel>
      <div className="border-b border-at-border px-4 py-3">
        <SectionHeading>By {noun}</SectionHeading>
        {/* One template string rather than several expressions, so the sentence
            is a single text node: React separates adjacent ones with a comment
            marker, which reads as a stray space to anything parsing the page. */}
        <p className="mt-1 text-sm text-at-muted">
          {`${stopName} is several ${noun}s ${
            differ
              ? "and they did not all run the same way, so the figures above average them together."
              : "and some of its routes leave from one of them only."
          }`}
        </p>
      </div>
      <DataTable caption={`${stopName} by ${noun}`} framed={false}>
        <thead>
          <tr className="at-th-row">
            <th scope="col" className={CELL_CLASS}>
              {noun.replace(/^./, (c) => c.toUpperCase())}
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              Arrivals
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              On time
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              Early or late
            </th>
            <th scope="col" className={CELL_CLASS}>
              Only from here
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            return (
              <tr key={p.stop_id} className={ROW_CLASS}>
                {/* Kept on one line: "Stop D" or "Platform 2" broken in two reads
                    as two labels, and the table scrolls sideways on a phone anyway. */}
                <th
                  scope="row"
                  className={cn(
                    CELL_CLASS,
                    "text-left font-semibold whitespace-nowrap tabular-nums",
                  )}
                >
                  <Link href={stopHref(p.stop_id, stopParams)} className="at-link">
                    {p.label}
                  </Link>
                </th>
                <td className={cn(CELL_CLASS, "text-right tabular-nums")}>
                  {formatCount(p.events)}
                </td>
                <td
                  className={cn(
                    CELL_CLASS,
                    "text-right tabular-nums",
                    p.on_time_pct !== null && "text-at-ontime",
                  )}
                >
                  {formatPct(p.on_time_pct)}
                </td>
                <td className={cn(CELL_CLASS, "text-right whitespace-nowrap")}>
                  <OffScheduleValue
                    signedSec={p.avg_delay_sec}
                    absSec={p.avg_abs_delay_sec}
                    mode={p.mode}
                  />
                </td>
                {/* Blank rather than a dash: no route being exclusive to a
                      platform is a fact about it, where the dash elsewhere on the
                      site means a figure the site does not have. */}
                <td className={CELL_CLASS}>
                  {p.only_routes.map((name, i) => {
                    const slug = p.route_slugs?.[name];
                    return (
                      <Fragment key={name}>
                        {i > 0 && ", "}
                        {slug ? (
                          <Link href={routeHref(slug, routeParams)} className="at-link">
                            {name}
                          </Link>
                        ) : (
                          name
                        )}
                      </Fragment>
                    );
                  })}
                </td>
              </tr>
            );
          })}
        </tbody>
      </DataTable>
      <p className="border-t border-at-border px-4 py-3 text-xs text-at-muted">
        {`${MIN_PLATFORM_EVENTS} arrivals needed to be listed, so a ${noun} used only a handful of times ${phrase} is not shown.`}
      </p>
    </Panel>
  );
}

/** A stop's departures for one service day, with what the board needs to draw them. */
interface StopBoardData {
  /** The lookup's outcome: the departures, or why there are none. */
  result: StopDepartures;
  /** Route id to short name. */
  routeNames: Map<string, string | null>;
  /** Route id to mode. */
  routeModes: Map<string, Mode>;
  /** Now on the day's GTFS clock, or null when the day is not today. */
  nowSeconds: number | null;
  /** Trip id > realtime status for the next hour; undefined on any day but today. */
  live: Map<string, LiveDepartureStatus> | undefined;
}

/**
 * Load the departures once for both the "Next departures" list and the schedule
 * table, so the two render from one read and one instant.
 *
 * One call covers a whole station: AT's schedule answers a parent id with every
 * platform's departures, already in order. Since no trip can appear twice once
 * the set-down-only rows are dropped, nothing is merged or deduped here.
 *
 * Names are resolved from the route table once the departures are known, not
 * from the "Worst routes here" board above. That board is the twelve worst by
 * off-schedule magnitude among routes that recorded an arrival, which differs
 * from "routes with a departure" in both directions: a thirteenth route, or one
 * whose every trip was cancelled, has a departure and no row there, and would
 * have printed its raw GTFS id. One cached read covers the whole table.
 *
 * The clock is read here rather than in the components so everything drawn from
 * the board places "now" at the same instant. Only today reads the realtime
 * status, and only for the departures in the next hour.
 * @param scheduleStopId - The id AT's schedule answers on for this page.
 * @param platformIds - The raw GTFS stop ids behind the page, for the stored predictions.
 * @param serviceDate - The service date to load.
 * @returns The board's data.
 */
async function loadStopBoard(
  scheduleStopId: string,
  platformIds: string[],
  serviceDate: string,
): Promise<StopBoardData> {
  const result = await getStopDepartures(scheduleStopId, serviceDate);
  const departures = result.status === "ok" ? result.departures : [];
  const routeIds = [...new Set(departures.map((d) => d.routeId))];
  const nowSeconds = serviceClockNow(serviceDate);
  const soon =
    nowSeconds === null
      ? []
      : departuresWithinHorizon(departures, nowSeconds)
          .map((d) => d.tripId)
          .filter(Boolean);
  // A route's mode decides how its headsign is read, so it is looked up beside
  // the names, from the same table and under its own single cache key.
  const [names, modes, live] = await Promise.all([
    getRouteNames(routeIds),
    getRouteModeMap(),
    nowSeconds === null
      ? undefined
      : getStopLiveStatus(platformIds, soon, serviceDate).catch(
          readFallback("stop-live", new Map<string, LiveDepartureStatus>()),
        ),
  ]);
  return {
    result,
    routeNames: new Map(Object.entries(names)),
    routeModes: modes,
    nowSeconds,
    live,
  };
}

/**
 * The next few departures under the worst-routes board, streamed in once the
 * board loads. Today only: a past day has no "next", and nothing is listed when
 * nothing more is scheduled.
 * @param root0 - Props.
 * @param root0.board - The departures, still loading.
 * @param root0.rows - How many rows the column has room for.
 * @param root0.platformLabels - A station's platform id > label.
 * @param root0.platformNoun - The station's word for its platforms.
 * @param root0.routeParams - Params each route link carries.
 * @returns The list, or null.
 */
async function NextDeparturesSection({
  board,
  rows,
  platformLabels,
  platformNoun,
  routeParams,
}: {
  board: Promise<StopBoardData>;
  rows: number;
  platformLabels: ReadonlyMap<string, string>;
  platformNoun: string;
  routeParams: LinkQuery;
}): Promise<JSX.Element | null> {
  const { result, routeNames, routeModes, nowSeconds, live } = await board;
  if (nowSeconds === null || result.status !== "ok") return null;
  const upcoming = departuresFromNow(result.departures, nowSeconds).filter(
    (d) => d.departureTime !== null,
  );
  if (upcoming.length === 0) return null;
  return (
    <NextDepartures
      departures={upcoming.slice(0, rows)}
      more={upcoming.length > rows}
      routeNames={routeNames}
      routeModes={routeModes}
      platformLabels={platformLabels}
      platformNoun={platformNoun}
      live={live ?? new Map()}
      routeParams={routeParams}
    />
  );
}

/**
 * Streamed departures board. Awaits the external AT call off the critical path
 * so the stop shell and stats render without waiting on it. Today opens on what
 * is still to come: a busy station is roughly 844 boardable rows and a platform
 * over 100, so the reader starts at the part of the day they can still catch.
 * @param root0 - Props.
 * @param root0.board - The departures, still loading (see {@link loadStopBoard}).
 * @param root0.serviceDate - The service date the schedule covers.
 * @param root0.showAll - Whether the reader asked for the whole day.
 * @param root0.nowHref - This page without the whole-day param.
 * @param root0.allHref - This page with it.
 * @param root0.routeParams - Params each route link carries.
 * @param root0.routeFilter - The route slug the board is narrowed to, or null.
 * @param root0.routeFilterHref - This page narrowed to a route, or to every route.
 * @param root0.platformLabels - A station's platform id > label, for the Platform column.
 * @param root0.platformNoun - The station's word for its platforms.
 * @returns The departures board.
 */
async function StopScheduleSection({
  board,
  serviceDate,
  showAll,
  nowHref,
  allHref,
  routeParams,
  routeFilter,
  routeFilterHref,
  platformLabels,
  platformNoun,
}: {
  board: Promise<StopBoardData>;
  serviceDate: string;
  showAll: boolean;
  nowHref: string;
  allHref: string;
  routeParams: LinkQuery;
  routeFilter: string | null;
  routeFilterHref: (slug: string | null) => string;
  platformLabels: ReadonlyMap<string, string>;
  platformNoun: string;
}): Promise<JSX.Element> {
  const { result, routeNames, routeModes, nowSeconds, live } = await board;
  return (
    <StopSchedule
      result={result}
      routeNames={routeNames}
      routeModes={routeModes}
      serviceDate={serviceDate}
      nowSeconds={nowSeconds}
      showAll={showAll}
      nowHref={nowHref}
      allHref={allHref}
      routeParams={routeParams}
      routeFilter={routeFilter}
      routeFilterHref={routeFilterHref}
      platformLabels={platformLabels}
      platformNoun={platformNoun}
      live={live}
    />
  );
}

/**
 * "Service alerts" banner for the stop, keeping the alerts that inform any of
 * its platforms, and on the current day a "Coming up" banner with those due in
 * the next week. Renders nothing when there are none.
 * @param root0 - Props.
 * @param root0.alertsPromise - The in-flight network-wide service-alerts fetch.
 * @param root0.stopIds - Raw GTFS stop ids behind the page (a station's platforms).
 * @param root0.pastWindow - Whether the page is showing a past service day.
 * @returns The alert banner.
 */
async function StopAlertBanner({
  alertsPromise,
  stopIds,
  pastWindow,
}: {
  alertsPromise: Promise<ServiceAlert[]>;
  stopIds: string[];
  pastWindow: boolean;
}): Promise<JSX.Element> {
  const upcoming = pastWindow ? [] : await getUpcomingAlerts().catch((): ServiceAlert[] => []);
  return (
    <>
      <AlertBanner
        alerts={alertsForStop(await alertsPromise, stopIds)}
        heading="Service alerts"
        pastWindow={pastWindow}
        defaultOpen
      />
      <AlertBanner alerts={alertsForStop(upcoming, stopIds)} heading="Coming up" upcoming />
    </>
  );
}
