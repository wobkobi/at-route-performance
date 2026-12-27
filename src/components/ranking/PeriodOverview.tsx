// src/components/ranking/PeriodOverview.tsx
// The home page's week or month data: one ranking batch, loaded once and
// streamed into three places (the verdict strip, the shame cards and the rank
// boards), so the headings and filter chips between them render straight away.
// A cold month fans out to ~30 per-day aggregations, which is why none of it
// blocks the page shell.

import { BusyPeriodPlace } from "@/components/BusyRating";
import { FleetSummary } from "@/components/ranking/FleetSummary";
import { RankBoard, type RankDeltas } from "@/components/ranking/RankBoard";
import { WorstRouteCard } from "@/components/ranking/WorstRouteCard";
import { WorstStopCard } from "@/components/ranking/WorstStopCard";
import { ShameOfDay } from "@/components/shame/ShameOfDay";
import { OFF_SCHEDULE_CAPTION, ON_TIME_SHARE_CAPTION } from "@/lib/copy";
import {
  getCancelledByRoute,
  getCancelledCount,
  getFilteredCancellations,
  getFilteredRankings,
  getRouteBoardOfWeek,
  getStopBoardOfWeek,
  getTripBoardOfWeek,
  PERIOD_REVALIDATE,
  startTripPunctuality,
} from "@/lib/data";
import { modeWord, type Mode } from "@/lib/mode";
import { CANCELLED_SPLIT_COPY } from "@/lib/on-time";
import type { PeriodWindow } from "@/lib/page/range";
import { routeLinkParams } from "@/lib/page/range";
import { resolvePrevRange } from "@/lib/page/rankings";
import { hasRankingFilters, type RankingFilters } from "@/lib/ranking-filters";
import {
  computeRankDelta,
  deriveBoards,
  deriveOffSchedule,
  MIN_BOARD_EVENTS,
  MIN_MODE_EVENTS,
  summariseRows,
  type DelayDirection,
} from "@/lib/rankings";
import { viewQuery } from "@/lib/route/explorer";
import { shownRouteSlugs } from "@/lib/route/slug";
import {
  rowAllowedBySchool,
  schoolDelta,
  type SchoolDelta,
  type SchoolFilter,
} from "@/lib/school-bus";
import { rangeIsEmpty } from "@/lib/time/data-start";
import { soFarPhrase } from "@/lib/time/format";
import { requestNow } from "@/lib/time/request-now";
import type { DateRange } from "@/lib/time/service-day";
import type { PunctualityCounts } from "@/lib/trip/punctuality";
import { buildHref, headStart, settleWithin } from "@/lib/utils";
import type { PeriodStanding } from "@/lib/vehicle/busy-rank";
import type { RouteRow } from "@/types/api";
import type {
  FleetSummary as FleetSummaryData,
  ShameOfWeek,
  ShameRouteOfWeek,
  ShameStopOfWeek,
} from "@/types/dashboard";
import { after } from "next/server";
import { Suspense, type JSX } from "react";

/** Routes each board shows; the full ranking is on the Routes page. */
const BOARD_SIZE = 10;

/**
 * How long the boards give the previous window once their own rows are in. It is
 * read beside the rows, so a cached one has usually landed already and its arrows
 * render in place; one still running streams its arrows in after the boards.
 */
const PREV_HEAD_START_MS = 50;

/**
 * How long streamed arrows may hold the page's stream open. Past this the badge
 * slots stay empty, and the read runs on after the response to fill its caches
 * for the next visit.
 */
const PREV_WAIT_MS = 2_500;

/** The view a period batch is loaded for. */
export interface PeriodView {
  window: PeriodWindow;
  mode: Mode | null;
  dir: DelayDirection;
  schools: SchoolFilter;
  /** Raw `?period=` value, used for the previous range and row links. */
  period: string | undefined;
  range: DateRange;
  /** The latest day with data (or now). */
  anchor: Date;
  /** Time of day, day type and area, narrowing the rankings and the strip. */
  filters: RankingFilters;
}

/** Everything the ranking parts of the week or month home render from. */
export interface PeriodCore {
  heroData: FleetSummaryData;
  /** What including school services added to each count, or null while they are left out. */
  schoolAdded: SchoolDelta | null;
  /** Modes with at least one route over the board bar, for the mode chips. */
  availableModes: Set<string>;
  offSchedule: RouteRow[];
  reliable: RouteRow[];
  cancelledByRoute: Awaited<ReturnType<typeof getCancelledByRoute>>;
  /**
   * AT's trip punctuality over the strip's routes, still loading; null under a time-of-day
   * or day-type filter, which the per-day tallies cannot follow, and for school services
   * alone, which have no stop times to judge their trips by.
   */
  tripPunctuality: Promise<PunctualityCounts | null> | null;
  /** A mode is chosen and none of its routes clears the bar. */
  noModeData: boolean;
  /** "so far, to 12:02 pm" while the window is still running, else null. */
  soFar: string | null;
}

/**
 * The week or month home's independent reads, each its own promise so each
 * streamed part waits only for its own: the verdict and boards for the
 * rankings, and each shame card for the board query it names. Sharing one
 * promise made the whole page wait for the slowest of them.
 */
export interface PeriodBatch {
  core: Promise<PeriodCore>;
  /** The previous window's rows under the same filters, for the rank arrows only. */
  prev: Promise<RouteRow[]>;
  shame: Promise<ShameOfWeek>;
  shameRoute: Promise<ShameRouteOfWeek>;
  shameStop: Promise<ShameStopOfWeek>;
}

/**
 * Mark a promise as handled without changing it. The parts that await these
 * render in stream order, so one can reject before its part is reached, and
 * Node would report that as an unhandled rejection. The part still sees the
 * rejection when it awaits, so errors reach the error boundary as before.
 * @param p - The promise.
 * @returns The same promise.
 */
function handled<T>(p: Promise<T>): Promise<T> {
  p.catch(() => undefined);
  return p;
}

/**
 * Start the week or month reads. Called once per request and not awaited: each
 * streamed part awaits the promise it needs, so the queries run once however
 * many parts read them.
 * @param view - The window, filters and range to load.
 * @returns The reads, in flight.
 */
export function loadPeriodBatch(view: PeriodView): PeriodBatch {
  const { window, mode, schools, period, range, anchor, filters } = view;
  // A previous window the archive floor cuts into is no fair base: resolvePrevRange
  // returns it empty, and querying that would rank every route as a new entry.
  // Read under the same filters, so a rank arrow compares like with like (last
  // month's Saturdays against this month's).
  const prevRange = resolvePrevRange(window, period, anchor);
  return {
    core: handled(loadPeriodCore(view)),
    prev: handled(
      rangeIsEmpty(prevRange)
        ? Promise.resolve<RouteRow[]>([])
        : getFilteredRankings(prevRange, filters, PERIOD_REVALIDATE),
    ),
    shame: handled(getTripBoardOfWeek(range, { mode, schools }, PERIOD_REVALIDATE)),
    shameRoute: handled(getRouteBoardOfWeek(range, { mode, schools }, PERIOD_REVALIDATE)),
    shameStop: handled(getStopBoardOfWeek(range, { mode, schools }, PERIOD_REVALIDATE)),
  };
}

/**
 * Run the ranking queries and derive the verdict strip and the boards.
 * @param view - The window, filters and range to load.
 * @returns The derived figures.
 */
async function loadPeriodCore(view: PeriodView): Promise<PeriodCore> {
  const { mode, dir, schools, range, filters } = view;
  // AT's trip measures are kept per whole day of any type, so a part-of-day or day-type view
  // goes without, as does a view of school services alone. Started beside the rankings,
  // since the tallies do not depend on which routes those show.
  const sumTripPunctuality =
    filters.hours == null && filters.days == null && schools !== "only"
      ? startTripPunctuality(range, PERIOD_REVALIDATE)
      : null;
  const [rows, [cancelled, cancelledByRoute, cancelledWithoutSchool], now] = await Promise.all([
    getFilteredRankings(range, filters, PERIOD_REVALIDATE),
    hasRankingFilters(filters)
      ? getFilteredCancellations(range, filters, { mode, schools }).then(
          (c) => [c.total, c.byRoute, schools === "include" ? c.withoutSchool : null] as const,
        )
      : Promise.all([
          getCancelledCount(range, { mode, schools }, PERIOD_REVALIDATE),
          getCancelledByRoute(range, { mode, schools }, PERIOD_REVALIDATE),
          // The count school services leave out, for the "+N" beside each figure.
          schools === "include"
            ? getCancelledCount(range, { mode, schools: "exclude" }, PERIOD_REVALIDATE)
            : null,
        ]),
    requestNow(),
  ]);
  const modeFiltered = mode ? rows.filter((r) => r.mode === mode) : rows;
  const visible = modeFiltered.filter((r) => rowAllowedBySchool(r, schools));
  // A single-mode view uses a lower bar so low-frequency modes (ferries) appear.
  const boardMin = mode ? MIN_MODE_EVENTS : MIN_BOARD_EVENTS;
  // Full ranked lists: the boards show the top 10 and link to the rest on the
  // Routes page, and deltas are computed across the whole list (current and previous).
  const boards = deriveBoards(visible, { minEvents: boardMin, size: Infinity });
  const offSchedule = deriveOffSchedule(visible, {
    minEvents: boardMin,
    direction: dir,
    size: Infinity,
  });
  return {
    // The KPI strip reflects exactly the visible rows, so the mode filter and the
    // school-bus toggle both flow through to the totals (no separate fleet query).
    // Cancellations are the exception: they produce no arrival row, so they come
    // from their own count under the same filters.
    heroData: { ...summariseRows(visible), cancelled },
    // "+N" only when school services sit beside the rest; alone they add to nothing.
    schoolAdded:
      schools === "include" ? schoolDelta(visible, cancelled, cancelledWithoutSchool) : null,
    availableModes: new Set(rows.filter((r) => r.events >= boardMin).map((r) => r.mode)),
    offSchedule,
    reliable: boards.reliable,
    cancelledByRoute,
    tripPunctuality:
      sumTripPunctuality?.(shownRouteSlugs(visible, cancelledByRoute.keys())) ?? null,
    noModeData: mode !== null && visible.every((r) => r.events < boardMin),
    soFar: soFarPhrase(range.end, now),
  };
}

/**
 * The verdict and KPI strip for the period.
 * @param props - Component props.
 * @param props.batch - The period's reads.
 * @param props.cancelledHref - The Cancellations page for the period, linking that figure.
 * @param props.busy - How busy the period was, already given its limited wait, and the page
 *   behind it. The figure is left out when the read comes back null.
 * @returns The strip.
 */
export async function PeriodVerdict({
  batch,
  cancelledHref,
  busy = null,
}: {
  batch: PeriodBatch;
  cancelledHref?: string;
  busy?: { read: Promise<PeriodStanding | null>; href: string } | null;
}): Promise<JSX.Element> {
  const [core, standing] = await Promise.all([batch.core, busy?.read ?? null]);
  return (
    <FleetSummary
      data={core.heroData}
      verdict
      schoolAdded={core.schoolAdded}
      tripPunctuality={core.tripPunctuality}
      soFar={core.soFar}
      cancelledHref={cancelledHref}
      busy={
        busy && standing
          ? { place: <BusyPeriodPlace standing={standing} />, href: busy.href }
          : null
      }
    />
  );
}

/**
 * The period's worst-run card, as the worst-trips board crowns it. It opens that
 * run, on the day it ran.
 * @param props - Component props.
 * @param props.batch - The period's reads.
 * @param props.when - The shown window as words, for the empty-state copy.
 * @param props.boardView - The worst-trips board's window and filters, for the trip page's back link.
 * @returns The card.
 */
export async function PeriodTripCard({
  batch,
  when,
  boardView,
}: {
  batch: PeriodBatch;
  when: string;
  boardView?: Readonly<Record<string, string | undefined>>;
}): Promise<JSX.Element> {
  const shame = await batch.shame;
  return (
    <ShameOfDay
      trip={shame.worst}
      ranked={shame.days.length > 0}
      when={when}
      boardView={boardView}
    />
  );
}

/**
 * The period's worst-route card, as the worst-routes board crowns it. Its
 * figures are one day's, so it opens the route on that day.
 * @param props - Component props.
 * @param props.batch - The period's reads.
 * @param props.when - The shown window as words, for the empty-state copy.
 * @returns The card.
 */
export async function PeriodRouteCard({
  batch,
  when,
}: {
  batch: PeriodBatch;
  when: string;
}): Promise<JSX.Element> {
  const shame = await batch.shameRoute;
  return (
    <WorstRouteCard
      route={shame.worst}
      ranked={shame.days.length > 0}
      when={when}
      day={shame.worst?.date}
    />
  );
}

/**
 * The period's worst-stop card, as the worst-stops board crowns it. Its figures
 * are one day's, so it opens the stop on that day rather than on a window
 * /stop cannot show.
 * @param props - Component props.
 * @param props.batch - The period's reads.
 * @param props.when - The shown window as words, for the empty-state copy.
 * @returns The card.
 */
export async function PeriodStopCard({
  batch,
  when,
}: {
  batch: PeriodBatch;
  when: string;
}): Promise<JSX.Element> {
  const shame = await batch.shameStop;
  return (
    <WorstStopCard
      stop={shame.worst}
      ranked={shame.days.length > 0}
      when={when}
      day={shame.worst?.date}
    />
  );
}

/** Rank movement on each board, undefined where there is nothing to compare. */
interface BoardDeltas {
  offSchedule: RankDeltas | undefined;
  reliable: RankDeltas | undefined;
}

/**
 * Rank movement on both boards against the previous window, or none without one.
 * Deltas run across the whole ranked lists, so a route entering the top ten from
 * further down shows how far it climbed.
 * @param b - The period's derived boards.
 * @param prevRows - The previous window's rows, or null when they did not arrive in time.
 * @param view - The window and filters the batch was loaded for.
 * @returns The movement for each board, undefined where there is nothing to compare.
 */
function rankDeltas(b: PeriodCore, prevRows: RouteRow[] | null, view: PeriodView): BoardDeltas {
  const { mode, dir, schools } = view;
  const prev = (prevRows ?? []).filter(
    (r) => (!mode || r.mode === mode) && rowAllowedBySchool(r, schools),
  );
  if (prev.length === 0) return { offSchedule: undefined, reliable: undefined };
  // The same bar loadPeriodCore ranked the current window by.
  const minEvents = mode ? MIN_MODE_EVENTS : MIN_BOARD_EVENTS;
  return {
    offSchedule: computeRankDelta(
      b.offSchedule,
      deriveOffSchedule(prev, { minEvents, direction: dir, size: Infinity }),
    ),
    reliable: computeRankDelta(
      b.reliable,
      deriveBoards(prev, { minEvents, size: Infinity }).reliable,
    ),
  };
}

/**
 * The footnote sentence naming what the movement arrows compare against.
 * @param window - The shown window.
 * @returns The sentence, with its leading space.
 */
function movementSentence(window: PeriodWindow): string {
  return ` Movement arrows compare each route to its position in the previous ${window === "month" ? "month" : "week"}.`;
}

/**
 * The footnote's arrows sentence once streamed deltas land; nothing when they
 * brought no arrows.
 * @param props - Component props.
 * @param props.deltas - Both boards' movement, still loading.
 * @param props.window - The shown window.
 * @returns The sentence, or null.
 */
async function MovementNote({
  deltas,
  window,
}: {
  deltas: Promise<BoardDeltas>;
  window: PeriodWindow;
}): Promise<string | null> {
  const d = await deltas;
  return (d.offSchedule ?? d.reliable) ? movementSentence(window) : null;
}

/**
 * The two rank boards with rank movement against the previous period, the
 * not-enough-data note above and the refresh note below. The previous window is
 * read beside the rows and given {@link PREV_HEAD_START_MS}: a cached one
 * renders its arrows in place, a cold one streams them into their reserved
 * column for at most {@link PREV_WAIT_MS}.
 * @param props - Component props.
 * @param props.batch - The period's reads.
 * @param props.view - The window and filters the batch was loaded for.
 * @returns The boards.
 */
export async function PeriodBoards({
  batch,
  view,
}: {
  batch: PeriodBatch;
  view: PeriodView;
}): Promise<JSX.Element> {
  const { window, mode, dir, schools, period, filters } = view;
  const b = await batch.core;
  // Keep the function alive past the response until the previous window lands, so
  // a read cut off by the wait still fills its caches for the next visit.
  after(() => batch.prev.catch(() => undefined));
  const prevSafe = batch.prev.catch(() => null);
  // A first week or month resolves its empty previous window at once, so it
  // always settles here and its boards reserve no arrow column.
  const early = await headStart(prevSafe, PREV_HEAD_START_MS);
  const streamed = early.settled
    ? null
    : handled(settleWithin(prevSafe, PREV_WAIT_MS).then((prev) => rankDeltas(b, prev, view)));
  const deltas = early.settled ? rankDeltas(b, early.value, view) : null;
  const offScheduleDeltas = streamed
    ? handled(streamed.then((d) => d.offSchedule))
    : deltas?.offSchedule;
  const reliableDeltas = streamed ? handled(streamed.then((d) => d.reliable)) : deltas?.reliable;
  // No hours on the route links: the route page's week view has no part-of-day
  // figures to open on.
  const routeParams = routeLinkParams(window, null, period);
  // The same bar loadPeriodCore ranked by, so an empty board can name it.
  const boardMin = mode ? MIN_MODE_EVENTS : MIN_BOARD_EVENTS;
  return (
    <>
      {b.noModeData && mode && (
        <p className="text-sm text-at-muted">
          Not enough {modeWord(mode)} data for this period. Try a wider window or switch back to
          All.
        </p>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <RankBoard
          title="Most off-schedule"
          accentClass="text-at-ink"
          rows={b.offSchedule.slice(0, BOARD_SIZE)}
          metric="delay"
          caption={OFF_SCHEDULE_CAPTION}
          cancelled={b.cancelledByRoute}
          deltas={offScheduleDeltas}
          routeParams={routeParams}
          total={b.offSchedule.length}
          minEvents={boardMin}
          seeAllHref={buildHref("/routes", {
            window,
            period,
            ...viewQuery("off", { mode, school: schools, direction: dir, areas: filters.areas }),
          })}
        />
        <RankBoard
          title="Most reliable"
          accentClass="text-at-ontime"
          rows={b.reliable.slice(0, BOARD_SIZE)}
          metric="onTime"
          caption={ON_TIME_SHARE_CAPTION}
          deltas={reliableDeltas}
          routeParams={routeParams}
          total={b.reliable.length}
          minEvents={boardMin}
          seeAllHref={buildHref("/routes", {
            window,
            period,
            ...viewQuery("reliable", { mode, school: schools, areas: filters.areas }),
          })}
        />
      </div>

      <p className="text-xs text-at-muted">
        Rankings are built from real-time arrivals and refresh hourly. {CANCELLED_SPLIT_COPY}
        {streamed ? (
          <Suspense fallback={null}>
            <MovementNote deltas={streamed} window={window} />
          </Suspense>
        ) : (
          (deltas?.offSchedule ?? deltas?.reliable) && movementSentence(window)
        )}
      </p>
    </>
  );
}
