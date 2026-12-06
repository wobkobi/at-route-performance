// src/app/api/og/card-data.ts
// What each card shows, resolved the way its page resolves it: the same
// queries, the same thresholds and the same shown day (see resolveShownDay),
// so a card never prints a figure its page would not.

import type { NetworkCancelledTrip } from "@/lib/data";
import {
  findCanonicalRouteSlug,
  findSuccessorRouteSlug,
  getEarliestDataDay,
  getLatestEventDate,
  getLatestTripDay,
  getNetworkCancelledTrips,
  getRankings,
  getRouteBoardOfDay,
  getRouteBoardOfWeek,
  getRouteDailyStats,
  getRouteStats,
  getStopBoardOfDay,
  getStopBoardOfWeek,
  getStopStats,
  getTripBoardOfDay,
  getTripBoardOfWeek,
  getTripCancellation,
  getTripHeadsign,
  getTripScheduledStops,
  getTripTimeline,
  LIVE_DAY_REVALIDATE,
  PERIOD_REVALIDATE,
  TODAY_REVALIDATE,
} from "@/lib/data";
import { readFallback } from "@/lib/db";
import { scoredDeviation } from "@/lib/deviation";
import {
  formatCount,
  formatDuration,
  formatPct,
  OFF_SCHEDULE_TONE_CLASS,
  offScheduleValue,
  plural,
  pluralNoun,
} from "@/lib/format";
import {
  cardFilterLabel,
  type HomeCard,
  type ListCard,
  type RouteCard,
  type ShameCard,
  type StopCard,
  type TripCard,
} from "@/lib/og";
import { ON_TIME_LATE_SEC } from "@/lib/on-time";
import { filterLiveHours, resolveShownDay } from "@/lib/page/nav";
import type { PeriodWindow } from "@/lib/page/range";
import { clampPeriod, periodRangeNav } from "@/lib/page/range";
import { isCrownable, pickWorst } from "@/lib/page/shame";
import { summariseRows, visibleRows } from "@/lib/rankings";
import { measuredArrivals } from "@/lib/rider-wait";
import { routeDisplayName, routeSubtitle } from "@/lib/route/slug";
import { aggregateWeek } from "@/lib/route/week";
import { schoolAllows } from "@/lib/school-bus";
import { clampRangeToDataStart, clampServiceDate } from "@/lib/time/data-start";
import { formatGtfsTime, nzClockTime } from "@/lib/time/format";
import {
  dayRangeLabel,
  monthLabel,
  nzHourLabel,
  nzMonthKey,
  nzServiceDayRange,
  nzServiceDayString,
  nzWeekRange,
  serviceDatesInRange,
  serviceDayLabel,
  weekLabel,
  type DateRange,
} from "@/lib/time/service-day";
import {
  CANCELLATION_BADGE_MEANING,
  CANCELLATION_LABEL,
  cancellationStage,
} from "@/lib/trip/cancellation";
import { boundFor } from "@/lib/trip/departure-label";
import { dayVerdict } from "@/lib/verdict";
import type { FleetSummary, ShameRouteRow, ShameTrip } from "@/types/dashboard";
import type { SubjectBodyProps } from "./card-layout";

/**
 * A card's asked-for day, clamped into the archive as the page's own `?day`
 * redirect would clamp it, so an old link's card shows the day its page opens on.
 * @param day - The validated day, or null for the shown day.
 * @param today - Today's service date; read from the clock when omitted.
 * @returns The day to resolve, or null.
 */
function cardDay(day: string | null, today: string = nzServiceDayString()): string | null {
  return day === null ? null : clampServiceDate(day, today);
}

/** What the home card shows once its view is resolved. */
export interface HomeCardData {
  /** The period named in the eyebrow: a day, a span of days, or a month. */
  when: string;
  summary: FleetSummary;
  /** Whether the whole period is in the past, so the card can be cached long. */
  complete: boolean;
}

/** What a subject, shame or list card shows once its view is resolved. */
export interface SubjectCardData {
  eyebrow: string;
  body: SubjectBodyProps;
  /** Whether everything the card describes is in the past. */
  complete: boolean;
}

/**
 * The visits an on-time share was taken over, as a card line names them:
 * measured arrivals, plus the missed stops of cancelled trips when the share
 * counted any, so the line never calls a missed stop an arrival.
 * @param row - The figures behind the share.
 * @param row.events - Every visit counted, missed stops included.
 * @param row.missed_stops - Missed stops among them.
 * @returns "1,234 arrivals", or "1,234 arrivals and 56 missed stops".
 */
function arrivalsPhrase(row: { events: number; missed_stops?: number }): string {
  const arrivals = plural(measuredArrivals(row), "arrival");
  const missed = row.missed_stops ?? 0;
  return missed > 0 ? `${arrivals} and ${plural(missed, "missed stop")}` : arrivals;
}

/**
 * Resolve a home card's view the way the home page does: the shown day (see
 * {@link resolveShownDay}), or a week or month anchored on the latest day with
 * data.
 * @param card - The card state.
 * @returns The period label, the figures and whether the period is over.
 */
export async function homeCardData(card: HomeCard): Promise<HomeCardData> {
  const today = nzServiceDayString();
  const filter = { mode: card.mode, schools: card.schools };
  if (card.window === "day") {
    const { range, serviceDate } = await resolveShownDay(cardDay(card.day, today), today);
    const rows = await getRankings(range, TODAY_REVALIDATE);
    return {
      when: serviceDayLabel(serviceDate),
      summary: summariseRows(visibleRows(rows, filter)),
      complete: serviceDate < today,
    };
  }
  const period = await resolvePeriod(card.window, card.period);
  const rows = await getRankings(period.range, TODAY_REVALIDATE);
  return {
    when: period.when,
    summary: summariseRows(visibleRows(rows, filter)),
    complete: period.complete,
  };
}

/**
 * Resolve a week or month the way every range page does: anchored on the latest
 * day with data, and named by the days it covers rather than in the shame
 * boards' compact "14/09" form.
 * @param window - The week or month window.
 * @param rawPeriod - The validated period, or null for the current one.
 * @returns The range, its label and whether it is over.
 */
async function resolvePeriod(
  window: PeriodWindow,
  rawPeriod: string | null,
): Promise<{ range: DateRange; when: string; complete: boolean }> {
  const today = nzServiceDayString();
  const [latest, earliest] = await Promise.all([getLatestEventDate(), getEarliestDataDay(1)]);
  const anchor = latest ?? new Date();
  // Clamped here because the card must answer: periodRangeNav redirects a
  // period that ends before the archive, which a page wants and an image does not.
  const shownPeriod = clampPeriod(window, rawPeriod, today);
  const { range } = periodRangeNav("/", window, shownPeriod ?? undefined, anchor, earliest, today);
  // Name the days the figures cover: a week's dates up to today, not beyond.
  const dates = serviceDatesInRange(range);
  const shown = dates.filter((d) => d <= today);
  const first = shown[0] ?? dates[0] ?? today;
  const last = shown.at(-1) ?? today;
  return {
    range,
    when:
      window === "month"
        ? monthLabel(shownPeriod ?? nzMonthKey(anchor))
        : dayRangeLabel(first, last),
    complete: (dates.at(-1) ?? today) < today,
  };
}

/**
 * The on-time share as a hero figure, coloured by the verdict band it falls in
 * so a route's card reads on the same scale as the home page's word.
 * @param pct - The on-time share, or null.
 * @returns The hero, or null when there is no share.
 */
function onTimeHero(pct: number | null | undefined): SubjectBodyProps["hero"] {
  if (pct == null) return null;
  return { text: formatPct(pct), toneClass: dayVerdict(pct)?.toneClass ?? "text-at-ink" };
}

/**
 * Resolve a route card as the route page does: the day view on the shown day,
 * or the week folded from the route's daily summaries.
 * @param card - The card state.
 * @returns The card, or null when no such route exists.
 */
export async function routeCardData(card: RouteCard): Promise<SubjectCardData | null> {
  const canon = await findCanonicalRouteSlug(card.id);
  if (canon === null) return null;
  // A line retired by the CRL rename redirects to its successor on the page,
  // so its card describes the successor too.
  const slug = (await findSuccessorRouteSlug(canon)) ?? canon;
  const today = nzServiceDayString();

  const { range, serviceDate: date } = await resolveShownDay(cardDay(card.day, today), today);
  const stats = await getRouteStats({
    routeId: slug,
    from: range.start,
    to: range.end,
  });
  const route = stats.route;
  const glyph = route
    ? {
        mode: route.mode,
        shortName: route.shortName,
        longName: route.longName,
        colour: route.colour,
      }
    : null;
  const name = route ? routeDisplayName({ ...route, slug }) : slug;
  const subname = route ? routeSubtitle({ ...route, slug }) : null;

  if (card.window === "week") {
    const period = clampPeriod("week", card.period, today);
    const fixed = period ? nzWeekRange(period) : null;
    // The label names the calendar week; the read starts at the archive floor.
    const read = fixed ? clampRangeToDataStart(fixed) : null;
    const week = aggregateWeek(await getRouteDailyStats(slug, read?.start, read?.end));
    const lastDay = fixed ? serviceDatesInRange(fixed).at(-1) : undefined;
    return {
      eyebrow: `Route · ${fixed ? weekLabel(fixed) : "Last 7 days"}`,
      body: {
        route: glyph,
        name,
        subname: subname === name ? null : subname,
        hero: onTimeHero(week?.on_time_pct),
        lines: week
          ? [
              `of ${arrivalsPhrase(week)} on time`,
              week.avg_abs_delay_sec == null
                ? ""
                : `${formatDuration(week.avg_abs_delay_sec)} off schedule on average`,
            ]
          : [],
      },
      complete: lastDay !== undefined && lastDay < today,
    };
  }

  const summary = stats.summary;
  return {
    eyebrow: `Route · ${serviceDayLabel(date)}`,
    body: {
      route: glyph,
      name,
      subname: subname === name ? null : subname,
      hero: onTimeHero(summary?.on_time_pct),
      lines:
        summary && summary.on_time_pct != null
          ? [
              `of ${arrivalsPhrase(summary)} on time`,
              summary.avg_abs_delay_sec == null
                ? ""
                : `${formatDuration(summary.avg_abs_delay_sec)} off schedule on average`,
            ].filter(Boolean)
          : [],
    },
    complete: date < today,
  };
}

/**
 * Resolve a run's card as the trip page does: the run on its day, AT's
 * cancellation flag read against its recorded arrivals, and how far off it ran
 * across the stops it served.
 * @param card - The card state.
 * @returns The card, or null when nothing knows this run.
 */
export async function tripCardData(card: TripCard): Promise<SubjectCardData | null> {
  const shownDay = cardDay(card.day);
  const day = shownDay ? nzServiceDayRange(shownDay) : await getLatestTripDay(card.tripId);
  const [timeline, flag, scheduled, headsign] = await Promise.all([
    getTripTimeline(card.tripId, card.id, day ?? undefined),
    getTripCancellation(card.tripId, day),
    // The schedule only gives the start; an AT outage should cost the card
    // that, not the whole card.
    getTripScheduledStops(card.tripId).catch(readFallback("og-trip-scheduled-stops", [])),
    getTripHeadsign(card.tripId).catch(readFallback("og-trip-headsign", null)),
  ]);
  const { route, stops } = timeline;
  if (!route && stops.length === 0 && scheduled.length === 0) return null;
  const mode = route?.mode ?? "BUS";

  /**
   * When the vehicle reached a recorded stop.
   * @param s - A recorded stop.
   * @returns The ISO arrival instant (schedule plus deviation).
   */
  const actualAt = (s: (typeof stops)[number]): string =>
    new Date(Date.parse(s.scheduled_at) + s.deviation_sec * 1000).toISOString();
  const stage = flag ? cancellationStage(flag.detected_at, stops.map(actualAt)) : null;

  const departing = stops[0]
    ? nzClockTime(stops[0].scheduled_at)
    : scheduled[0]?.departure_time
      ? formatGtfsTime(scheduled[0].departure_time)
      : null;
  const date = day ? nzServiceDayString(day.start) : null;

  let hero: SubjectBodyProps["hero"] = null;
  let lines: string[] = [];
  if (stage === "before" || stage === "mid-trip") {
    hero = { text: CANCELLATION_LABEL[stage], toneClass: "text-at-late" };
    lines = [CANCELLATION_BADGE_MEANING[stage]];
  } else if (stops.length > 0) {
    const scored = stops.map((x) => scoredDeviation(x.deviation_sec, x.last_stop));
    const signed = scored.reduce((s, d) => s + d, 0) / stops.length;
    const abs = scored.reduce((s, d) => s + Math.abs(d), 0) / stops.length;
    const value = offScheduleValue(signed, abs, mode);
    hero = { text: value.text, toneClass: OFF_SCHEDULE_TONE_CLASS[value.tone] };
    lines = [`on average across ${plural(stops.length, "stop")}`];
    if (stage === "ran") lines.push(CANCELLATION_BADGE_MEANING.ran);
  }

  const when = [date ? serviceDayLabel(date) : null, departing].filter(Boolean).join(", ");
  return {
    eyebrow: when ? `Trip · ${when}` : "Trip",
    body: {
      route: route
        ? {
            mode: route.mode,
            shortName: route.shortName,
            longName: route.longName,
            colour: route.colour,
          }
        : null,
      name: route ? routeDisplayName({ ...route, slug: card.id }) : card.id,
      subname: boundFor(headsign, mode),
      hero,
      lines,
    },
    complete: date !== null && date < nzServiceDayString(),
  };
}

/**
 * Resolve a stop's card as the stop page does, on the shown day, week or month.
 * A stop mixes modes, so its hero is the plain distance off schedule with no
 * on-time colour.
 * @param card - The card state.
 * @returns The card, or null when no such stop exists.
 */
export async function stopCardData(card: StopCard): Promise<SubjectCardData | null> {
  let range: DateRange;
  let when: string;
  let complete: boolean;
  if (card.window === "day") {
    const shown = await resolveShownDay(cardDay(card.day));
    range = shown.range;
    when = serviceDayLabel(shown.serviceDate);
    complete = shown.serviceDate < nzServiceDayString();
  } else {
    ({ range, when, complete } = await resolvePeriod(card.window, card.period));
  }
  const stats = await getStopStats(card.id, range, LIVE_DAY_REVALIDATE);
  if (!stats) return null;
  const { summary } = stats;
  const abs = summary?.avg_abs_delay_sec;
  return {
    eyebrow: `Stop · ${when}`,
    body: {
      route: null,
      name: stats.stop.name,
      subname: `${plural(stats.routes_count, "route")} called here`,
      hero: abs == null ? null : { text: formatDuration(abs), toneClass: "text-at-ink" },
      lines:
        summary && abs != null
          ? [
              `off schedule on average, across ${plural(measuredArrivals(summary), "arrival")}`,
              summary.on_time_pct == null ? "" : `${formatPct(summary.on_time_pct)} on time`,
            ].filter(Boolean)
          : [],
    },
    complete,
  };
}

/**
 * An eyebrow from its parts, dropping the empty ones.
 * @param parts - The heading, the period and the filter.
 * @returns "Worst trip · Sun 20 Sep · Trains".
 */
function eyebrowOf(...parts: (string | null)[]): string {
  return parts.filter(Boolean).join(" · ");
}

/**
 * A route glyph from a shame row's route fields.
 * @param r - The row.
 * @returns The glyph route.
 */
function glyphOf(r: ShameTrip | ShameRouteRow): SubjectBodyProps["route"] {
  return { mode: r.mode, shortName: r.shortName, longName: r.longName, colour: r.colour };
}

/**
 * A run's headsign as the board prints it, or null when it is missing or only
 * a number (which names nothing).
 * @param t - The run.
 * @returns "to Britomart", or null.
 */
function destinationOf(t: ShameTrip): string | null {
  return boundFor(t.headsign, t.mode);
}

/**
 * The hero for a row with a signed and an absolute deviation, as the boards
 * print it through `offScheduleValue`.
 * @param signed - The signed average deviation.
 * @param abs - The average absolute deviation.
 * @param mode - The row's mode, for its on-time window.
 * @returns The hero.
 */
function offHero(signed: number, abs: number, mode: string): SubjectBodyProps["hero"] {
  const value = offScheduleValue(signed, abs, mode);
  return { text: value.text, toneClass: OFF_SCHEDULE_TONE_CLASS[value.tone] };
}

/** Each shame card's heading and the noun its empty state uses. */
const SHAME_HEADINGS = {
  trip: { head: "Worst trip", noun: "trip" },
  route: { head: "Worst route", noun: "route" },
  stop: { head: "Worst stop", noun: "stop" },
} as const;

/**
 * The body for a board whose rows were ranked and none was bad enough to crown.
 * @param noun - What the board ranks.
 * @returns The body.
 */
function nothingStoodOut(noun: string): SubjectBodyProps {
  return {
    route: null,
    name: null,
    subname: null,
    hero: { text: "No shame", toneClass: "text-at-ink" },
    lines: [`No ${noun} averaged more than ${formatDuration(ON_TIME_LATE_SEC)} off schedule`],
  };
}

/** The body for a board with nothing ranked at all. */
const NOTHING_RANKED: SubjectBodyProps = {
  route: null,
  name: null,
  subname: null,
  hero: null,
  lines: [],
};

/**
 * Resolve a shame day the way the shame pages do: the shown day (see
 * {@link resolveShownDay}) and its rows.
 * @param card - The card state.
 * @param fetch - The board's day query.
 * @returns The service day shown and its rows.
 */
async function shameDay<T extends { hours: unknown[] }>(
  card: ShameCard,
  fetch: (range: DateRange) => Promise<T>,
): Promise<{ date: string; data: T }> {
  const { range, serviceDate } = await resolveShownDay(cardDay(card.day));
  return { date: serviceDate, data: await fetch(range) };
}

/**
 * The body naming one run, as the worst-run board's row and the Shame of the
 * day card name it.
 * @param t - The run.
 * @param dated - Whether to name its day (on a week or month card).
 * @returns The body.
 */
function runBody(t: ShameTrip, dated: boolean): SubjectBodyProps {
  const time = nzClockTime(t.scheduled_start);
  return {
    route: glyphOf(t),
    name: routeDisplayName(t),
    subname: destinationOf(t),
    hero: offHero(t.avg_delay_sec, t.avg_abs_delay_sec, t.mode),
    lines: [
      `on average across ${plural(t.stops, "stop")}`,
      dated && t.date ? `The ${time} trip on ${serviceDayLabel(t.date)}` : `The ${time} trip`,
    ],
  };
}

/**
 * Resolve a shame board's card. Each names what its board crowns: the run, route
 * or stop, with the figure its row prints. On a day a board crowns only a row
 * past the late bound, so a quiet day reads "Nothing stood out".
 * @param card - The card state.
 * @returns The card.
 */
export async function shameCardData(card: ShameCard): Promise<SubjectCardData> {
  const { head, noun } = SHAME_HEADINGS[card.board];
  const filter = { mode: card.mode, schools: card.schools };
  const filterLabel = cardFilterLabel(card.mode, card.schools);
  const today = nzServiceDayString();

  if (card.window === "week" || card.window === "month") {
    const period = await resolvePeriod(card.window, card.period);
    let body: SubjectBodyProps = NOTHING_RANKED;
    if (card.board === "trip") {
      const t = (await getTripBoardOfWeek(period.range, filter, PERIOD_REVALIDATE)).worst;
      if (t) body = runBody(t, true);
    } else if (card.board === "route") {
      const r = (await getRouteBoardOfWeek(period.range, filter, PERIOD_REVALIDATE)).worst;
      if (r)
        body = {
          route: glyphOf(r),
          name: routeDisplayName(r),
          subname: null,
          hero: offHero(r.avg_delay_sec, r.avg_abs_delay_sec, r.mode),
          lines: [
            r.date ? `on average on ${serviceDayLabel(r.date)}` : "on average",
            `${plural(measuredArrivals(r), "arrival")} that day`,
          ],
        };
    } else {
      const s = (await getStopBoardOfWeek(period.range, filter, PERIOD_REVALIDATE)).worst;
      if (s)
        body = {
          route: null,
          name: s.name,
          subname: null,
          hero: { text: formatDuration(s.avg_abs_delay_sec), toneClass: "text-at-ink" },
          lines: [
            `off schedule on average on ${serviceDayLabel(s.date)}`,
            `${plural(measuredArrivals(s), "arrival")} that day`,
          ],
        };
    }
    return {
      eyebrow: eyebrowOf(head, period.when, filterLabel),
      body,
      complete: period.complete,
    };
  }

  // Day boards: the worst hour among the hours already over, crowned only past
  // the late bound, as the board's own badge is.
  let date: string;
  let body: SubjectBodyProps;
  if (card.board === "trip") {
    const day = await shameDay(card, (range) => getTripBoardOfDay(range, filter, TODAY_REVALIDATE));
    date = day.date;
    const hours = filterLiveHours(day.data.hours, date);
    const t = pickWorst(hours);
    if (!t) body = NOTHING_RANKED;
    else if (!isCrownable(t)) body = nothingStoodOut(noun);
    else body = runBody(t, false);
  } else if (card.board === "route") {
    const day = await shameDay(card, (range) =>
      getRouteBoardOfDay(range, filter, TODAY_REVALIDATE),
    );
    date = day.date;
    const r = pickWorst(filterLiveHours(day.data.hours, date));
    if (!r) body = NOTHING_RANKED;
    else if (!isCrownable(r)) body = nothingStoodOut(noun);
    else
      body = {
        route: glyphOf(r),
        name: routeDisplayName(r),
        subname: null,
        hero: offHero(r.avg_delay_sec, r.avg_abs_delay_sec, r.mode),
        lines: [
          `on average in the ${nzHourLabel(r.hour)} hour`,
          `${plural(measuredArrivals(r), "arrival")} in that hour`,
        ],
      };
  } else {
    const day = await shameDay(card, (range) => getStopBoardOfDay(range, filter, TODAY_REVALIDATE));
    date = day.date;
    const s = pickWorst(filterLiveHours(day.data.hours, date));
    if (!s) body = NOTHING_RANKED;
    else if (!isCrownable(s)) body = nothingStoodOut(noun);
    else
      body = {
        route: null,
        name: s.name,
        subname: null,
        hero: { text: formatDuration(s.avg_abs_delay_sec), toneClass: "text-at-ink" },
        lines: [
          `off schedule on average in the ${nzHourLabel(s.hour)} hour`,
          `${plural(measuredArrivals(s), "arrival")} in that hour`,
        ],
      };
  }
  return {
    eyebrow: eyebrowOf(head, serviceDayLabel(date), filterLabel),
    body,
    complete: date < today,
  };
}

/**
 * Resolve the Routes or Cancellations card as its page resolves the window:
 * the day with its fallback, or the week or month anchored on the latest data.
 * Routes leads with how many routes ran; Cancellations with how many trips AT
 * flagged, under the page's own mode and school filter.
 * @param card - The card state.
 * @returns The card.
 */
export async function listCardData(card: ListCard): Promise<SubjectCardData> {
  const filter = { mode: card.mode, schools: card.schools };
  const today = nzServiceDayString();
  const isRoutes = card.page === "routes";
  /**
   * A window's rows: the rankings for Routes, the flagged trips for Cancellations.
   * @param range - The window.
   * @returns The rows and whether there is anything to show.
   */
  const fetch = async (
    range: DateRange,
  ): Promise<{ routes: FleetSummary | null; count: number; trips: NetworkCancelledTrip[] }> => {
    if (isRoutes) {
      const rows = visibleRows(await getRankings(range, TODAY_REVALIDATE), filter);
      const ran = rows.filter((r) => r.events > 0);
      return { routes: summariseRows(ran), count: ran.length, trips: [] };
    }
    const trips = (await getNetworkCancelledTrips(range)).filter(
      (t) => (!card.mode || t.mode === card.mode) && schoolAllows(card.schools, t.school),
    );
    return { routes: null, count: trips.length, trips };
  };

  let when: string;
  let complete: boolean;
  let data: Awaited<ReturnType<typeof fetch>>;
  if (card.window === "day") {
    const { range, serviceDate } = await resolveShownDay(cardDay(card.day, today), today);
    data = await fetch(range);
    when = serviceDayLabel(serviceDate);
    complete = serviceDate < today;
  } else {
    const period = await resolvePeriod(card.window, card.period);
    data = await fetch(period.range);
    when = period.when;
    complete = period.complete;
  }

  const eyebrow = eyebrowOf(
    isRoutes ? "Routes" : "Cancellations",
    when,
    cardFilterLabel(card.mode, card.schools),
  );
  if (isRoutes) {
    const s = data.routes;
    return {
      eyebrow,
      body: {
        route: null,
        name: null,
        subname: null,
        hero:
          data.count > 0
            ? { text: `${formatCount(data.count)} routes`, toneClass: "text-at-ink" }
            : null,
        lines:
          s && s.on_time_pct != null
            ? [
                `ran ${arrivalsPhrase(s)}, ${formatPct(s.on_time_pct)} on time`,
                s.avg_abs_delay_sec == null
                  ? ""
                  : `${formatDuration(s.avg_abs_delay_sec)} off schedule on average`,
              ].filter(Boolean)
            : [],
      },
      complete,
    };
  }

  const { trips } = data;
  const byRoute = new Map<string, { name: string; n: number }>();
  for (const t of trips) {
    const row = byRoute.get(t.slug);
    if (row) row.n++;
    else byRoute.set(t.slug, { name: routeDisplayName(t), n: 1 });
  }
  const top = [...byRoute.values()].sort((a, b) => b.n - a.n)[0];
  const neverRan = trips.filter((t) => t.stage === "before").length;
  const cutShort = trips.filter((t) => t.stage === "mid-trip").length;
  return {
    eyebrow,
    body: {
      route: null,
      name: null,
      subname: null,
      hero:
        trips.length > 0
          ? { text: formatCount(trips.length), toneClass: "text-at-late" }
          : { text: "None", toneClass: "text-at-ontime" },
      lines:
        trips.length > 0
          ? [
              `${pluralNoun(trips.length, "trip")} flagged cancelled, reinstated ones included`,
              `${formatCount(neverRan)} never ran, ${formatCount(cutShort)} cut short`,
              top ? `Most on ${top.name}: ${formatCount(top.n)}` : "",
            ].filter(Boolean)
          : ["No trip was flagged cancelled"],
    },
    complete,
  };
}
