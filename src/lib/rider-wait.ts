// src/lib/rider-wait.ts
// Cancellations counted the way a rider feels them. A cancelled trip records no
// arrival, so on arrivals alone it can never be late - cancelling a run quietly
// improves a route's figures. Here a rider who planned on the trip is taken to
// board the next one that ran in the same direction, so every stop the trip
// failed to serve counts as late by that gap. A trip that never ran costs all its
// stops; one cut short costs the stops after the cut; one reinstated costs
// nothing. The penalty joins the measured arrivals in every punctuality figure
// that reads route rows (see applyPenalty).

import { median, pushTo } from "@/lib/collections";
import { ON_TIME_LATE_SEC } from "@/lib/on-time";
import { routeSlug } from "@/lib/route/slug";
import { roundTenth } from "@/lib/stats";
import { nzLocalHour } from "@/lib/time/service-day";
import { isHourInRange, type HourRange } from "@/lib/time/time-of-day";
import type { CancellationStage } from "@/lib/trip/cancellation";
import type { PerTripStat } from "@/types/api";

/**
 * Longest wait one cancellation can cost, in seconds. The last trip of the night
 * has no next trip, and an hourly route's gap is already an hour; past that the
 * rider has found another way.
 */
export const WAIT_CAP_SEC = 3600;

/** A run that recorded arrivals on the day. */
export interface DayRun {
  tripId: string;
  /** Route slug. */
  route: string;
  /** GTFS direction id, or null when unknown. */
  direction: number | null;
  /** Scheduled start, epoch ms. */
  start: number;
  /** Distinct stops with a real arrival. */
  stops: number;
  /** Those stops' ids, when known: lets a flag leave out the stops closed while it was due. */
  stopIds?: readonly string[] | undefined;
}

/** A flagged trip on the day. */
export interface DayFlag {
  tripId: string;
  /** Route slug. */
  route: string;
  direction: number | null;
  /** Scheduled start, epoch ms, or null when it cannot be told. */
  start: number | null;
  stage: CancellationStage;
  /**
   * Stops a closure had shut when the trip was due (see closesStops in lib/strip/marks.ts). A
   * rider was told not to wait there, and rule 26 already leaves the stops' readings out, so
   * the trip is not charged for them either.
   */
  closedStops?: ReadonlySet<string> | undefined;
}

/** What a route's cancellations add to its figures. */
export interface Penalty {
  /** Stop visits the cancellations removed. */
  events: number;
  /** Sum of the wait over those visits, in seconds. */
  delaySec: number;
  /** Of those visits, how many waited past the late bound. */
  lateEvents: number;
}

/** What one flagged trip adds. */
export interface TripPenalty {
  /** The wait for the next trip, in seconds. */
  waitSec: number;
  /** Stops the trip failed to serve. */
  events: number;
}

/** A flagged trip's penalty with the route and start it belongs to. */
export interface FlaggedTripPenalty extends TripPenalty {
  /** Route slug. */
  route: string;
  /** Scheduled start, epoch ms. */
  start: number;
}

/**
 * The rider-wait penalty of a day's cancellations, per route and per trip. The
 * next trip is the first run of the same route and direction scheduled after the
 * flagged one (any direction only when the flag's is unknown: a rider bound one
 * way is not served by a bus going the other); with none, the wait is the cap. A
 * trip's stop count is the median of the same-direction runs, or of every run on
 * the route when that direction recorded none, since a cancelled trip leaves no
 * count of its own. A flag with no scheduled start, or on a route with no runs
 * to measure against, adds nothing. A flag carrying closed stops counts each
 * run's stops less those, so a trip AT cancelled for an announced closure is
 * charged only at the stops still open (none, when the whole route was shut).
 *
 * On a day still under way, a run with no readings yet may be the next trip, so
 * a flag that finds none is left out until the cap has passed since its start:
 * charging the cap then would count a wait nobody has finished waiting.
 * @param runs - The day's runs.
 * @param flags - The day's flagged trips.
 * @param now - The present in epoch ms, on a day still under way; omit for a finished day.
 * @returns Penalties keyed by route slug and by trip id.
 */
export function riderWaitPenalties(
  runs: readonly DayRun[],
  flags: readonly DayFlag[],
  now?: number,
): { routes: Record<string, Penalty>; trips: Record<string, FlaggedTripPenalty> } {
  const groups = new Map<string, DayRun[]>();
  for (const r of runs) {
    for (const key of [`${r.route}|${r.direction ?? "?"}`, `${r.route}|*`]) {
      pushTo(groups, key, r);
    }
  }
  const runById = new Map(runs.map((r) => [r.tripId, r]));
  // A flagged trip is never the next trip, nor a stop count to go by: one that
  // never ran can still carry a leftover prediction row, and one cut short did
  // not serve the stops a rider was waiting at.
  const flaggedIds = new Set(flags.filter((f) => f.stage !== "ran").map((f) => f.tripId));
  const routes: Record<string, Penalty> = {};
  const trips: Record<string, FlaggedTripPenalty> = {};

  for (const f of flags) {
    if (f.stage === "ran" || f.start === null) continue;
    const start = f.start;
    /**
     * The unflagged runs filed under a group key.
     * @param key - Route and direction, as the groups are keyed.
     * @returns Those runs.
     */
    const unflagged = (key: string): DayRun[] =>
      (groups.get(key) ?? []).filter((r) => !flaggedIds.has(r.tripId));
    const sameWay = unflagged(`${f.route}|${f.direction ?? "*"}`);
    const closed = f.closedStops;
    const mid = median(
      (sameWay.length > 0 ? sameWay : unflagged(`${f.route}|*`)).map((r) =>
        closed && closed.size > 0 && r.stopIds
          ? r.stopIds.filter((s) => !closed.has(s)).length
          : r.stops,
      ),
    );
    if (mid === null) continue;
    // Rounded to a whole stop.
    const stopCount = Math.round(mid);
    const next = sameWay
      .map((r) => r.start)
      .filter((s) => s > start)
      .sort((a, b) => a - b)[0];
    if (next === undefined && now !== undefined && now < start + WAIT_CAP_SEC * 1000) continue;
    const waitSec =
      next === undefined ? WAIT_CAP_SEC : Math.min(WAIT_CAP_SEC, (next - start) / 1000);
    const served = f.stage === "mid-trip" ? (runById.get(f.tripId)?.stops ?? 0) : 0;
    const events = Math.max(0, stopCount - served);
    if (events === 0) continue;
    trips[f.tripId] = { waitSec, events, route: f.route, start };
    const p = (routes[f.route] ??= { events: 0, delaySec: 0, lateEvents: 0 });
    p.events += events;
    p.delaySec += waitSec * events;
    if (waitSec > ON_TIME_LATE_SEC) p.lateEvents += events;
  }
  return { routes, trips };
}

/**
 * The route penalties of the flagged trips that were due to start in a part of
 * the day, rebuilt trip by trip the way {@link riderWaitPenalties} sums them. A
 * trip is placed by its scheduled start, as a run is on the shame boards; its
 * unserved stops may have fallen in the next hour, but the rider was left
 * waiting in the one it was due.
 * @param trips - Trip id to its penalty, as {@link riderWaitPenalties} returns them.
 * @param hours - The part of the day.
 * @returns Route slug to the penalty of its trips in those hours.
 */
export function penaltiesInHours(
  trips: Readonly<Record<string, FlaggedTripPenalty>>,
  hours: HourRange,
): Record<string, Penalty> {
  const out: Record<string, Penalty> = {};
  for (const t of Object.values(trips)) {
    if (!isHourInRange(nzLocalHour(new Date(t.start)), hours)) continue;
    const p = (out[t.route] ??= { events: 0, delaySec: 0, lateEvents: 0 });
    p.events += t.events;
    p.delaySec += t.waitSec * t.events;
    if (t.waitSec > ON_TIME_LATE_SEC) p.lateEvents += t.events;
  }
  return out;
}

/**
 * Add two penalties.
 * @param a - First penalty.
 * @param b - Second penalty.
 * @returns Their sum.
 */
export function addPenalties(a: Penalty, b: Penalty): Penalty {
  return {
    events: a.events + b.events,
    delaySec: a.delaySec + b.delaySec,
    lateEvents: a.lateEvents + b.lateEvents,
  };
}

/** The punctuality fields a penalty folds into. */
export interface PunctualityFields {
  events: number;
  avg_delay_sec: number | null;
  avg_abs_delay_sec: number | null;
  on_time_pct: number | null;
  early_pct?: number | null;
  late_pct?: number | null;
  /**
   * Stops cancelled trips missed, counted inside `events` as rider waits (see
   * `applyPenalty` in lib/rider-wait.ts); absent or 0 when none were.
   */
  missed_stops?: number;
}

/**
 * The arrivals actually read: a row's events less the missed stops a penalty
 * added, for an Arrivals figure that counts what was measured.
 * @param row - A row that may carry folded-in penalty visits.
 * @param row.events - Its events, penalty visits included.
 * @param row.missed_stops - Penalty visits among them.
 * @returns The measured arrivals.
 */
export function measuredArrivals(row: { events: number; missed_stops?: number }): number {
  return row.events - (row.missed_stops ?? 0);
}

/**
 * Fold a penalty into a row's figures by event weight: the waits join both
 * averages (a wait is late, so it adds the same to the signed and the absolute
 * average), and each penalty visit counts on time or late by its wait. Seconds
 * round to one decimal and shares to one-decimal percent, as the rows do.
 * @param row - The measured figures.
 * @param p - The penalty.
 * @returns The row with the penalty folded in (the same row when there is none).
 */
export function applyPenalty<T extends PunctualityFields>(row: T, p: Penalty | undefined): T {
  if (!p || p.events === 0) return row;
  const e = row.events;
  const total = e + p.events;
  /**
   * A share of the combined visits, from a measured share plus penalty visits.
   * @param pct - The measured share, in percent.
   * @param extra - Penalty visits in the share.
   * @returns The combined share, in percent.
   */
  const share = (pct: number | null | undefined, extra: number): number =>
    roundTenth(((((pct ?? 0) / 100) * e + extra) / total) * 100);
  return {
    ...row,
    events: total,
    missed_stops: (row.missed_stops ?? 0) + p.events,
    avg_delay_sec: roundTenth(((row.avg_delay_sec ?? 0) * e + p.delaySec) / total),
    avg_abs_delay_sec: roundTenth(((row.avg_abs_delay_sec ?? 0) * e + p.delaySec) / total),
    on_time_pct: share(row.on_time_pct, p.events - p.lateEvents),
    early_pct: share(row.early_pct, 0),
    late_pct: share(row.late_pct, p.lateEvents),
  };
}

/**
 * Fold each route's penalty into its ranking row.
 * @param rows - Per-route rows, one per route.
 * @param penalties - Route slug to penalty.
 * @returns The rows with their penalties folded in.
 */
export function applyRoutePenalties<T extends PunctualityFields & { routeId: string }>(
  rows: readonly T[],
  penalties: Record<string, Penalty>,
): T[] {
  return rows.map((r) => applyPenalty(r, penaltyForRoute(penalties, routeSlug(r.routeId))));
}

/**
 * One route's penalty from a slug-keyed set. An own-property read, so a slug that
 * names an Object prototype member finds nothing.
 * @param penalties - Route slug to penalty.
 * @param slug - The route's slug.
 * @returns The route's penalty, or undefined when it has none.
 */
export function penaltyForRoute(
  penalties: Record<string, Penalty>,
  slug: string,
): Penalty | undefined {
  return Object.hasOwn(penalties, slug) ? penalties[slug] : undefined;
}

/**
 * Fold a cut-short run's unserved stops into its own figures, for the trip
 * board: each counts as a delay of the wait for the next trip.
 * @param run - The run as measured.
 * @param p - The run's penalty, when it was cut short.
 * @returns The run with its penalty folded in (the same run when there is none).
 */
export function withTripPenalty<
  T extends Pick<PerTripStat, "stops" | "avg_delay_sec" | "avg_abs_delay_sec" | "worst_delay_sec">,
>(run: T, p: TripPenalty | undefined): T {
  if (!p || p.events === 0) return run;
  const total = run.stops + p.events;
  const extra = p.waitSec * p.events;
  return {
    ...run,
    avg_delay_sec: roundTenth(((run.avg_delay_sec ?? 0) * run.stops + extra) / total),
    avg_abs_delay_sec: roundTenth(((run.avg_abs_delay_sec ?? 0) * run.stops + extra) / total),
    worst_delay_sec: Math.max(run.worst_delay_sec ?? 0, p.waitSec),
  };
}
