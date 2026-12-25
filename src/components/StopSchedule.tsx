// src/components/StopSchedule.tsx
// Render a stop's scheduled departures for a service date, and say which of the
// five things happened when there is no table to draw. The three failures are
// worded apart on purpose: AT answers all of them with the same 404, and a
// reader told "no departures" for a day whose timetable has simply been retired
// would read it as a quiet stop.

import { ChipGroup, ChipLink } from "@/components/Chip";
import { CELL_CLASS, DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { EmptyState } from "@/components/ui/EmptyState";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import type { StopDepartures } from "@/lib/feed/at-stop-trips";
import { UNKNOWN_VALUE } from "@/lib/format";
import type { Mode } from "@/lib/mode";
import { type LinkQuery, routeHref, tripHref } from "@/lib/page/hrefs";
import { compareRouteNumbers, routeSlug } from "@/lib/route/slug";
import { departuresFromNow } from "@/lib/stop/departure-board";
import {
  LIVE_TONE_CLASS,
  type LiveDepartureStatus,
  liveStatusText,
  platformCellLabel,
} from "@/lib/stop/live-departures";
import { formatGtfsTime } from "@/lib/time/format";
import {
  afterMidnightNote,
  gtfsServiceSeconds,
  SEC_PER_DAY,
  serviceDateLabel,
  serviceDayLabel,
} from "@/lib/time/service-day";
import { departureLabel } from "@/lib/trip/departure-label";
import Link from "next/link";
import { Fragment, type JSX } from "react";

/** Props for {@link StopSchedule}. */
export interface StopScheduleProps {
  /** The lookup's outcome: the departures, or why there are none to show. */
  result: StopDepartures;
  /** Route id to short name, for display. */
  routeNames: Map<string, string | null>;
  /** Route id to its mode, which decides how its headsign is read. */
  routeModes: Map<string, Mode>;
  /** Service date as YYYY-MM-DD. */
  serviceDate: string;
  /** Where now falls on this day's GTFS clock, or null when it is not today. */
  nowSeconds: number | null;
  /** Whether the reader asked for the whole day rather than what is still to come. */
  showAll: boolean;
  /** This page without the whole-day param. */
  nowHref: string;
  /** This page with it. */
  allHref: string;
  /** Params each route link carries, from `routeLinkParams`, so a route opens on the same day. */
  routeParams?: LinkQuery;
  /** The route slug the reader narrowed the list to, or null for every route. */
  routeFilter?: string | null;
  /** This page narrowed to one route (by slug), or to every route for null. */
  routeFilterHref?: (slug: string | null) => string;
  /**
   * A station's platform id > its label, for the Platform column. Empty or
   * omitted for a single stop, which has no platforms to tell apart.
   */
  platformLabels?: ReadonlyMap<string, string>;
  /** What the station calls its platforms ("platform", "stop"), heading that column. */
  platformNoun?: string;
  /**
   * Trip id > realtime status, for the departures in the next hour. Omitted on
   * any day but today, which drops the Live column.
   */
  live?: ReadonlyMap<string, LiveDepartureStatus>;
}

/**
 * The sentence for a state with no table behind it.
 * @param result - The lookup's outcome.
 * @param serviceDate - The service date being shown.
 * @param shown - How many departures the current view draws.
 * @param routeName - The route the list is narrowed to, or null for every route.
 * @returns The notice, or null when there are departures to draw instead.
 */
function noticeFor(
  result: StopDepartures,
  serviceDate: string,
  shown: number,
  routeName: string | null,
): string | null {
  if (result.status === "unavailable") {
    return "This stop's timetable is not available right now.";
  }
  if (result.status === "outside-feed") {
    // Generated from the live window rather than written down: AT publishes
    // about four months at a time and the start rolls forward with each
    // republish, so this sentence names different dates over time.
    return `AT publishes timetables from ${serviceDateLabel(result.window.start)} to ${serviceDateLabel(result.window.end)} only, so this day's timetable is gone. The figures above still cover it.`;
  }
  // "No service" and "nothing a rider can board" are the same fact to a reader.
  if (result.status === "no-service" || result.departures.length === 0) {
    return `No departures scheduled here on ${serviceDayLabel(serviceDate)}.`;
  }
  // The day has departures but none of them are ahead of the reader. Said as a
  // fact about the rest of today, with the whole-day chip still beside it.
  if (shown === 0) {
    // The line under the list names the routes whose times are missing.
    if (!routeName && result.missingRoutes?.length) return "No other route has more to come today.";
    return routeName
      ? `Nothing more is scheduled here today on route ${routeName}.`
      : "Nothing more is scheduled here today.";
  }
  return null;
}

/** The most missing routes named before the sentence only counts them. */
const MAX_NAMED_MISSING = 6;

/**
 * Say which routes the list leaves out.
 * @param names - The routes' short names, one or more.
 * @returns The sentence.
 */
export function missingRoutesText(names: string[]): string {
  const sorted = names.toSorted(compareRouteNumbers);
  const which =
    names.length > MAX_NAMED_MISSING
      ? `${names.length} other routes`
      : `${names.length === 1 ? "Route" : "Routes"} ${new Intl.ListFormat("en-NZ").format(sorted)}`;
  return `${which} can also stop here, but ${names.length === 1 ? "its" : "their"} times are not available right now.`;
}

/**
 * A named day's scheduled departures at a stop, as a compact table matching the
 * other stop-page sections. The departures run 4am to 4am, so the ones after
 * midnight close the list under a line naming the day they still count towards.
 * @param props - Component props.
 * @param props.result - The departures, or the state that stopped them loading.
 * @param props.routeNames - Route ID to short name map.
 * @param props.routeModes - Route ID to mode map, for reading headsigns.
 * @param props.serviceDate - Service date string (YYYY-MM-DD).
 * @param props.nowSeconds - Now on this day's GTFS clock, or null when it is not today.
 * @param props.showAll - Whether the whole day was asked for.
 * @param props.nowHref - This page without the whole-day param.
 * @param props.allHref - This page with it.
 * @param props.routeParams - Params each route link carries.
 * @param props.routeFilter - The route slug the list is narrowed to, or null.
 * @param props.routeFilterHref - This page narrowed to a route, or to every route.
 * @param props.platformLabels - A station's platform id > label, for the Platform column.
 * @param props.platformNoun - The station's word for its platforms, heading that column.
 * @param props.live - Trip id > realtime status for the next hour, today only.
 * @returns The schedule table, or a notice in place of it.
 */
export function StopSchedule({
  result,
  routeNames,
  routeModes,
  serviceDate,
  nowSeconds,
  showAll,
  nowHref,
  allHref,
  routeParams,
  routeFilter = null,
  routeFilterHref,
  platformLabels,
  platformNoun = "platform",
  live,
}: StopScheduleProps): JSX.Element {
  const isToday = nowSeconds !== null;
  const heading = isToday ? "Today's schedule" : `Schedule for ${serviceDayLabel(serviceDate)}`;
  const every = result.status === "ok" ? result.departures : [];
  // The routes calling here, by number, for the route chips: a busy station's
  // whole day runs to hundreds of rows, and a rider wants one route's.
  const routes = [...new Map(every.map((d) => [routeSlug(d.routeId), d.routeId])).entries()]
    .map(([slug, routeId]) => ({ slug, name: routeNames.get(routeId) ?? slug }))
    .sort((a, b) => compareRouteNumbers(a.name, b.name));
  // A slug no departure carries is dropped rather than emptying the list.
  const picked = routes.find((r) => r.slug === routeFilter) ?? null;
  const all = picked ? every.filter((d) => routeSlug(d.routeId) === picked.slug) : every;
  // A day that is over or has not started has no "now" to count from, so the
  // whole day is the only view of it and there is nothing to offer a chip for.
  const showingAll = showAll || nowSeconds === null;
  // Counted even while the whole day is shown, because the other chip names it.
  const fromNow = nowSeconds === null ? all : departuresFromNow(all, nowSeconds);
  const departures = showingAll ? all : fromNow;
  const notice = noticeFor(result, serviceDate, departures.length, picked?.name ?? null);
  // In today's whole-day view, the row where what is still to come begins: the
  // list gets a "Now" line there and the rows above it are dimmed, so the day's
  // gone departures do not read as the next ones. -1 when there is no split.
  const firstUpcoming =
    showingAll && nowSeconds !== null && fromNow.length > 0 ? departures.indexOf(fromNow[0]!) : -1;
  // Past 24h on the service clock is after midnight (the list is sorted by it).
  const firstAfterMidnight = departures.findIndex(
    (d) => d.departureTime !== null && (gtfsServiceSeconds(d.departureTime) ?? 0) >= SEC_PER_DAY,
  );
  // A platform only earns a column when the departures leave from more than one.
  const showPlatform =
    platformLabels !== undefined &&
    new Set(every.map((d) => platformLabels.get(d.stopId)).filter(Boolean)).size > 1;
  // Dropped when the feed knows nothing of any listed run (late at night, say),
  // rather than drawn as a column of blanks.
  const showLive =
    live !== undefined && nowSeconds !== null && departures.some((d) => live.has(d.tripId));
  const missing = result.status === "ok" ? (result.missingRoutes ?? []) : [];
  const columns = 3 + (showPlatform ? 1 : 0) + (showLive ? 1 : 0);

  return (
    // Capped: five short columns stretched across a wide screen read as gaps.
    <section id="departures" className="max-w-280 scroll-mt-24 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionHeading>{heading}</SectionHeading>
        {nowSeconds !== null && all.length > 0 && (
          <ChipGroup label="Departures shown">
            {/* One template string per label, so each chip is a single text
                node: React separates adjacent ones with a comment marker, which
                reads as a stray space to anything parsing the page. */}
            <ChipLink href={nowHref} active={!showingAll}>
              {`From now (${fromNow.length})`}
            </ChipLink>
            <ChipLink href={allHref} active={showingAll}>
              {`Whole day (${all.length})`}
            </ChipLink>
          </ChipGroup>
        )}
      </div>
      {routeFilterHref && routes.length > 1 && (
        <ChipGroup label="Route">
          <ChipLink href={routeFilterHref(null)} active={picked === null}>
            All routes
          </ChipLink>
          {routes.map((r) => (
            <ChipLink key={r.slug} href={routeFilterHref(r.slug)} active={picked?.slug === r.slug}>
              {r.name}
            </ChipLink>
          ))}
        </ChipGroup>
      )}
      {notice !== null ? (
        <EmptyState>{notice}</EmptyState>
      ) : (
        <DataTable caption={heading}>
          <thead>
            <tr className="at-th-row">
              <th scope="col" className={CELL_CLASS}>
                Route
              </th>
              <th scope="col" className={CELL_CLASS}>
                Destination
              </th>
              <th scope="col" className={CELL_CLASS}>
                Departs
              </th>
              {showPlatform && (
                <th scope="col" className={CELL_CLASS}>
                  {platformNoun.replace(/^./, (c) => c.toUpperCase())}
                </th>
              )}
              {showLive && (
                <th scope="col" className={CELL_CLASS}>
                  Live
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {departures.map((dep, i) => {
              const bound = departureLabel(
                dep.headsign,
                dep.stopHeadsign,
                routeModes.get(dep.routeId) ?? "BUS",
              );
              return (
                <Fragment key={dep.tripId || i}>
                  {i === firstUpcoming && i > 0 && (
                    <tr className="no-stripe border-b border-at-shore">
                      <td colSpan={columns} className="at-eyebrow px-3 pt-3 pb-1 text-at-shore">
                        Now
                      </td>
                    </tr>
                  )}
                  {i === firstAfterMidnight && (
                    <tr className="no-stripe border-b border-at-border/40">
                      <td colSpan={columns} className="px-3 pt-3 pb-1 text-xs text-at-muted">
                        {afterMidnightNote(serviceDate)}
                      </td>
                    </tr>
                  )}
                  <tr
                    className={cn(
                      ROW_CLASS,
                      firstUpcoming > 0 && i < firstUpcoming && "opacity-60",
                    )}
                  >
                    <th scope="row" className={cn(CELL_CLASS, "text-left font-semibold")}>
                      <Link href={routeHref(dep.routeId, routeParams)} className="at-link">
                        {routeNames.get(dep.routeId) ?? routeSlug(dep.routeId)}
                      </Link>
                    </th>
                    <td className={cn(CELL_CLASS, "text-at-ink")}>
                      {dep.tripId ? (
                        <Link
                          href={tripHref(dep.routeId, dep.tripId, serviceDate)}
                          className="hover:text-at-shore hover:underline"
                        >
                          {bound.destination ? `to ${bound.destination}` : UNKNOWN_VALUE}
                        </Link>
                      ) : bound.destination ? (
                        `to ${bound.destination}`
                      ) : (
                        UNKNOWN_VALUE
                      )}
                      {bound.via !== null && (
                        <span className="block text-xs text-at-muted">via {bound.via}</span>
                      )}
                    </td>
                    <td className={cn(CELL_CLASS, "text-at-ink tabular-nums")}>
                      {formatGtfsTime(dep.departureTime) ?? UNKNOWN_VALUE}
                    </td>
                    {showPlatform && (
                      <td className={cn(CELL_CLASS, "whitespace-nowrap text-at-ink tabular-nums")}>
                        {platformCellLabel(
                          platformLabels?.get(dep.stopId) ?? UNKNOWN_VALUE,
                          platformNoun,
                        )}
                      </td>
                    )}
                    {showLive && (
                      <td className={cn(CELL_CLASS, "whitespace-nowrap")}>
                        <LiveCell
                          status={live.get(dep.tripId)}
                          mode={routeModes.get(dep.routeId) ?? "BUS"}
                        />
                      </td>
                    )}
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </DataTable>
      )}
      {missing.length > 0 && (
        <p className="text-sm text-at-muted">
          {missingRoutesText(missing.map((id) => routeNames.get(id) ?? routeSlug(id)))}
        </p>
      )}
    </section>
  );
}

/**
 * One departure's Live cell: blank when the feed knows nothing of the run, which
 * includes every run more than an hour out.
 * @param props - Component props.
 * @param props.status - The run's realtime status, if any.
 * @param props.mode - The route's mode, which sets the on-time window.
 * @returns The cell's content, or null.
 */
export function LiveCell({
  status,
  mode,
}: {
  status: LiveDepartureStatus | undefined;
  mode: Mode;
}): JSX.Element | null {
  if (!status) return null;
  const { text, tone } = liveStatusText(status, mode);
  return <span className={cn("font-semibold", LIVE_TONE_CLASS[tone])}>{text}</span>;
}
