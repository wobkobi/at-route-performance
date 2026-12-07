// src/lib/cron/aggregate.ts
// Nightly rollup of one completed NZ service day into per-route
// DailyRouteSummary rows and per-route, per-hour HourlyRouteSummary rows, and
// the catch-up rule that picks which days a run covers. The route handler is a thin wrapper so the pipeline, the upsert ops
// and the catch-up choice can be tested as plain functions.
import { classifyGhosts, type GhostPassResult } from "@/lib/cron/ghost-pass";
import { DAY_MARKER, writeTripPunctuality } from "@/lib/cron/trip-punctuality";
import { writeVehicleSets } from "@/lib/cron/vehicle-sets";
import { aggregateRows, dateWindow } from "@/lib/data/raw";
import { networkClosedArrivalsMatch } from "@/lib/data/route-closures";
import { prisma, runCommand, throwOnWriteErrors } from "@/lib/db";
import { NO_DELAY_SOURCE, realDeviationExprFor, scoreLastStopStage } from "@/lib/deviation";
import {
  earlyTwoCounts,
  lateSum,
  ON_TIME_LATE_SEC,
  onTimeTwoCounts,
  pickEarlyByRouteMode,
  pickOnTimeByRouteMode,
} from "@/lib/on-time";
import { NZ_TZ } from "@/lib/time/nz-tz";
import { nzServiceDayRange, shiftDays, type DateRange } from "@/lib/time/service-day";
import type { Prisma } from "@prisma/client";

/** One route's rolled-up day, as the pipeline projects it. */
export interface DailyStats {
  /** Route id. */
  _id: string;
  events: number;
  avg_delay_sec: number;
  avg_abs_delay_sec: number;
  on_time_pct: number;
  early_pct: number;
  late_pct: number;
}

/** What one day's rollup did, for the ingest log. */
export interface AggregateDayResult {
  /** Routes summarised. */
  aggregated: number;
  /** Route-hours summarised, or null when the hourly rollup failed. */
  hourly: number | null;
  /** Routes whose trips were judged AT's way, or null when that pass failed. */
  punctuality: number | null;
  /** Routes whose vehicles were stored, or null when that pass failed. */
  vehicleSets: number | null;
  ghosts: GhostPassResult;
  /**
   * The error message of each sub-pass that failed, keyed by pass. Empty when
   * the day rolled up whole; anything here means the run is recorded as failed
   * and the day stays incomplete for the catch-up to retry.
   */
  failures: Partial<Record<"hourly" | "punctuality" | "vehicleSets", string>>;
}

/**
 * How many completed days before yesterday a default run looks back over for
 * one that has events but did not roll up whole. A month covers an outage of
 * weeks (the NAS was unreachable from 9 Nov to 2 Dec 2026) without the read
 * growing past a few dozen indexed point reads.
 */
export const CATCH_UP_LOOKBACK_DAYS = 30;

/**
 * Most earlier days one run catches up, beside yesterday. Each costs a full
 * day's rollup, so a long gap closes over successive nights, oldest first,
 * rather than in one run that would collide with the cleanup at 03:00.
 */
export const CATCH_UP_MAX_DAYS = 3;

/**
 * The aggregation that rolls a service day up per route. The initial `$match`
 * carries no deviation filter; the real readings are picked out by one `$cond`
 * guard instead. Every stored figure - `events`, the averages and all three
 * rates - counts only those, so a run the nightly pass hid moves neither a
 * route's on-time figure nor its place against the rankings threshold, and a
 * summary day reads the same as the live scan of the day. With the day classified (its ghost
 * pass has just run) the guard drops the magnitude bound, so a genuine
 * three-hour delay counts.
 * Routes missing from the static Route collection (seen in realtime before the
 * nightly GTFS sync catches up) are kept with a bare `$unwind` that preserves
 * empties; their on-time pick falls through to the strict (bus) rule.
 * Readings timed at a stop while it was closed stay out entirely, as the route
 * page and the live rankings leave them out (see `networkClosedArrivalsMatch`).
 * @param range - The service-day window, half-open like every other read.
 * @param classified - Whether the day's ghost pass has run.
 * @param closed - The day's closure filter (`networkClosedArrivalsMatch`), folded into the
 *   reading match; `{}` for none.
 * @returns The pipeline stages.
 */
export function dailySummaryPipeline(
  range: DateRange,
  classified: boolean,
  closed: Prisma.InputJsonObject = {},
): Prisma.InputJsonObject[] {
  const plausible = realDeviationExprFor(classified);
  return [
    {
      $match: {
        scheduledAt: dateWindow(range),
        // Loose-mode rows carry no delay and store deviationSec 0; they would
        // read as perfectly on-time arrivals that were never observed.
        source: { $ne: NO_DELAY_SOURCE },
        ...closed,
      },
    },
    scoreLastStopStage(),
    {
      $group: {
        _id: "$routeId",
        // Real-reading count: the denominator for every figure below, and the
        // stored `events`, so a summary day weighs and reads its arrivals the
        // way the live scan of an unsummarised day does.
        _plausible: { $sum: { $cond: [plausible, 1, 0] } },
        w_delay: { $sum: { $cond: [plausible, "$deviationSec", 0] } },
        w_abs: { $sum: { $cond: [plausible, { $abs: "$deviationSec" }, 0] } },
        ...onTimeTwoCounts(plausible),
        ...earlyTwoCounts(plausible),
        late_count: lateSum(plausible),
      },
    },
    { $lookup: { from: "Route", localField: "_id", foreignField: "_id", as: "route" } },
    { $unwind: { path: "$route", preserveNullAndEmptyArrays: true } },
    { $addFields: { on_time_count: pickOnTimeByRouteMode, early_count: pickEarlyByRouteMode } },
    {
      $addFields: {
        avg_delay_sec: { $divide: ["$w_delay", { $max: [1, "$_plausible"] }] },
        avg_abs_delay_sec: { $divide: ["$w_abs", { $max: [1, "$_plausible"] }] },
        on_time_pct: {
          $multiply: [{ $divide: ["$on_time_count", { $max: [1, "$_plausible"] }] }, 100],
        },
        early_pct: {
          $multiply: [{ $divide: ["$early_count", { $max: [1, "$_plausible"] }] }, 100],
        },
        late_pct: { $multiply: [{ $divide: ["$late_count", { $max: [1, "$_plausible"] }] }, 100] },
      },
    },
    {
      $project: {
        _id: 1,
        events: "$_plausible",
        avg_delay_sec: 1,
        avg_abs_delay_sec: 1,
        on_time_pct: 1,
        early_pct: 1,
        late_pct: 1,
      },
    },
  ];
}

/**
 * The bulk-update entries that store a day's rows, keyed on `(routeId, date)`
 * and upserted so overlapping runs on the same day stay safe (each entry is
 * atomic per document).
 * @param stats - The pipeline's rows.
 * @param dayStart - The service day's start, the stored `date`.
 * @param thresholdSec - The late bound the on-time rates were computed with, stored beside them.
 * @param aggregatedAt - When this run wrote the rows; cached boards key on it.
 * @returns The update entries.
 */
export function summaryUpsertOps(
  stats: readonly DailyStats[],
  dayStart: Date,
  thresholdSec: number,
  aggregatedAt: Date,
): Prisma.InputJsonObject[] {
  const dateBson = { $date: dayStart.toISOString() };
  const stampBson = { $date: aggregatedAt.toISOString() };
  return stats.map((stat) => ({
    q: { routeId: stat._id, date: dateBson },
    u: {
      $set: {
        routeId: stat._id,
        date: dateBson,
        events: stat.events,
        avgDelaySec: stat.avg_delay_sec,
        avgAbsDelaySec: stat.avg_abs_delay_sec,
        onTimePct: stat.on_time_pct,
        earlyPct: stat.early_pct,
        latePct: stat.late_pct,
        thresholdSec,
        aggregatedAt: stampBson,
      },
    },
    upsert: true,
  }));
}

/** One route's rolled-up hour, as {@link hourlySummaryPipeline} projects it. */
export interface HourlyStats {
  _id: {
    routeId: string;
    /** Auckland clock hour of the scheduled arrival, 0-23. */
    hour: number;
  };
  events: number;
  /** Real readings, the denominator for every figure below. */
  plausible: number;
  /** Sum of the real readings' signed deviation, in seconds. */
  sum_delay: number;
  /** Sum of the real readings' absolute deviation, in seconds. */
  sum_abs: number;
  on_time: number;
  early: number;
  late: number;
}

/**
 * The aggregation that rolls a service day up per route and per Auckland clock
 * hour, for the time-of-day filters on long windows. It counts exactly what
 * {@link dailySummaryPipeline} counts, but stores the counts and sums rather
 * than the rates: hours are added together at read time, and a sum of rates
 * would need the denominators back. The on-time and early counts are already
 * picked by mode here, so a reader needs no route lookup to add them up.
 * @param range - The service-day window.
 * @param classified - Whether the day's ghost pass has run.
 * @param closed - The day's closure filter (`networkClosedArrivalsMatch`), folded into the
 *   reading match; `{}` for none.
 * @returns The pipeline stages.
 */
export function hourlySummaryPipeline(
  range: DateRange,
  classified: boolean,
  closed: Prisma.InputJsonObject = {},
): Prisma.InputJsonObject[] {
  const plausible = realDeviationExprFor(classified);
  return [
    {
      $match: {
        scheduledAt: dateWindow(range),
        source: { $ne: NO_DELAY_SOURCE },
        ...closed,
      },
    },
    scoreLastStopStage(),
    {
      $group: {
        _id: {
          routeId: "$routeId",
          hour: { $hour: { date: "$scheduledAt", timezone: NZ_TZ } },
        },
        events: { $sum: 1 },
        plausible: { $sum: { $cond: [plausible, 1, 0] } },
        sum_delay: { $sum: { $cond: [plausible, "$deviationSec", 0] } },
        sum_abs: { $sum: { $cond: [plausible, { $abs: "$deviationSec" }, 0] } },
        ...onTimeTwoCounts(plausible),
        ...earlyTwoCounts(plausible),
        late: lateSum(plausible),
      },
    },
    { $lookup: { from: "Route", localField: "_id.routeId", foreignField: "_id", as: "route" } },
    { $unwind: { path: "$route", preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 1,
        events: 1,
        plausible: 1,
        sum_delay: 1,
        sum_abs: 1,
        on_time: pickOnTimeByRouteMode,
        early: pickEarlyByRouteMode,
        late: 1,
      },
    },
  ];
}

/**
 * The bulk-update entries that store a day's hourly rows, keyed on
 * `(routeId, date, hour)` and upserted like {@link summaryUpsertOps}.
 * @param stats - The hourly pipeline's rows.
 * @param dayStart - The service day's start, the stored `date`.
 * @param thresholdSec - The late bound the counts were taken with, stored beside them.
 * @returns The update entries.
 */
export function hourlyUpsertOps(
  stats: readonly HourlyStats[],
  dayStart: Date,
  thresholdSec: number,
): Prisma.InputJsonObject[] {
  const dateBson = { $date: dayStart.toISOString() };
  return stats.map((stat) => ({
    q: { routeId: stat._id.routeId, date: dateBson, hour: stat._id.hour },
    u: {
      $set: {
        routeId: stat._id.routeId,
        date: dateBson,
        hour: stat._id.hour,
        events: stat.events,
        plausible: stat.plausible,
        sumDelaySec: stat.sum_delay,
        sumAbsDelaySec: stat.sum_abs,
        onTime: stat.on_time,
        early: stat.early,
        late: stat.late,
        thresholdSec,
      },
    },
    upsert: true,
  }));
}

/**
 * The indexes HourlyRouteSummary needs, created by the writer itself so the
 * collection works before a schema push. The names are the ones Prisma gives
 * the model's `@@unique` and `@@index`, so a later `db push` finds them in place
 * rather than failing on a second index over the same keys.
 */
export const HOURLY_SUMMARY_INDEXES: Prisma.InputJsonObject = {
  createIndexes: "HourlyRouteSummary",
  indexes: [
    {
      key: { routeId: 1, date: 1, hour: 1 },
      name: "HourlyRouteSummary_routeId_date_hour_key",
      unique: true,
    },
    { key: { date: 1 }, name: "HourlyRouteSummary_date_idx" },
  ],
};

/**
 * Roll one service day up by route and hour and upsert the rows. Run after the
 * day's ghost pass (so `classified` holds); the backfill script calls it alone
 * for days whose daily rollup already exists.
 * @param range - The service-day window.
 * @param closed - The day's closure filter, when the caller has already read it.
 * @returns How many route-hours were written.
 */
export async function writeHourlySummary(
  range: DateRange,
  closed?: Prisma.InputJsonObject,
): Promise<number> {
  const stats = await aggregateRows<HourlyStats>(
    "ArrivalEvent",
    hourlySummaryPipeline(range, true, closed ?? (await networkClosedArrivalsMatch(range))),
  );
  if (stats.length === 0) return 0;
  // A no-op once the indexes exist; without the unique one every upsert below
  // would scan the collection to find its row.
  await runCommand(() => prisma.$runCommandRaw(HOURLY_SUMMARY_INDEXES));
  const reply = await runCommand(() =>
    prisma.$runCommandRaw({
      update: "HourlyRouteSummary",
      updates: hourlyUpsertOps(stats, range.start, ON_TIME_LATE_SEC),
      ordered: false,
    }),
  );
  throwOnWriteErrors(reply, [], "HourlyRouteSummary upsert");
  return stats.length;
}

/**
 * The earlier service dates a default run looks back over, oldest first: the
 * {@link CATCH_UP_LOOKBACK_DAYS} days before yesterday.
 * @param yesterday - The most recently completed service date (`YYYY-MM-DD`).
 * @param lookback - How many earlier days to consider.
 * @returns The candidate dates, oldest first.
 */
export function catchUpCandidates(yesterday: string, lookback = CATCH_UP_LOOKBACK_DAYS): string[] {
  return Array.from({ length: lookback }, (_, i) => shiftDays(yesterday, -(lookback - i)));
}

/**
 * The service dates a default run covers, oldest first: up to
 * {@link CATCH_UP_MAX_DAYS} of the candidate days that have arrival events but
 * did not roll up whole, then yesterday always. A day an earlier run completed is
 * left alone, and a day with no events (a purge, or an outage) is nothing to
 * catch up. Oldest first, so a long gap closes in order and a day is never left
 * behind until it ages out of the lookback.
 * @param yesterday - The most recently completed service date (`YYYY-MM-DD`).
 * @param isComplete - Whether a date already rolled up whole (see {@link dayRollupComplete}).
 * @param hasEvents - Whether a date has any arrival events.
 * @param lookback - How many earlier days to consider.
 * @param max - Most earlier days to take.
 * @returns The dates to aggregate, oldest first.
 */
export function catchUpDates(
  yesterday: string,
  isComplete: (date: string) => boolean,
  hasEvents: (date: string) => boolean,
  lookback = CATCH_UP_LOOKBACK_DAYS,
  max = CATCH_UP_MAX_DAYS,
): string[] {
  const dates: string[] = [];
  for (const date of catchUpCandidates(yesterday, lookback)) {
    if (dates.length >= max) break;
    if (!isComplete(date) && hasEvents(date)) dates.push(date);
  }
  dates.push(yesterday);
  return dates;
}

/**
 * Whether a service date already has at least one summary row. A range match,
 * as every other summary read is: the stored `date` is a service-day start
 * instant, and an equality match breaks the moment the boundary hour moves
 * while stored stamps still carry the old one. Each stored day lands in exactly
 * one window under both a 5am and a 4am rule, so this read is indifferent to
 * which hour wrote the stamp.
 * @param date - Service date (`YYYY-MM-DD`).
 * @returns True when the day was rolled up before.
 */
export async function daySummarised(date: string): Promise<boolean> {
  const { start, end } = nzServiceDayRange(date);
  const row = await prisma.dailyRouteSummary.findFirst({
    where: { date: { gte: start, lt: end } },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Whether a service date rolled up whole: its daily summary, its hourly rows and
 * both day markers (trip tallies and vehicle sets) are all in place. The markers
 * are written last by their own passes, so a pass that failed part way leaves
 * its marker absent, and the day reads as incomplete until a later run finishes
 * it. Four indexed point reads on each collection's `date` index, ranged like
 * {@link daySummarised}.
 *
 * A day whose arrivals are all no-delay rows has no summary to write and stays
 * incomplete; the catch-up takes one of its slots for it until the day ages out
 * of the lookback.
 * @param date - Service date (`YYYY-MM-DD`).
 * @returns True when nothing about the day is left to roll up.
 */
export async function dayRollupComplete(date: string): Promise<boolean> {
  const { start, end } = nzServiceDayRange(date);
  const day = { date: { gte: start, lt: end } };
  const marked = { ...day, routeId: DAY_MARKER };
  const select = { id: true } as const;
  const rows = await Promise.all([
    prisma.dailyRouteSummary.findFirst({ where: day, select }),
    prisma.hourlyRouteSummary.findFirst({ where: day, select }),
    prisma.dailyTripTally.findFirst({ where: marked, select }),
    prisma.dailyVehicleSet.findFirst({ where: marked, select }),
  ]);
  return rows.every((row) => row !== null);
}

/**
 * Whether a service date holds any arrival events.
 * @param date - Service date (`YYYY-MM-DD`).
 * @returns True when at least one event falls in the day.
 */
export async function dayHasEvents(date: string): Promise<boolean> {
  const { start, end } = nzServiceDayRange(date);
  const row = await prisma.arrivalEvent.findFirst({
    where: { scheduledAt: { gte: start, lt: end } },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Roll one completed service day up: classify its ghosts, run the pipeline and
 * upsert the rows, then write the hourly rows, the trip measures and the
 * vehicle sets. A ghost-pass failure throws out of here and so fails the day,
 * leaving it unsummarised for the next run's catch-up to retry; rolling it up
 * unclassified would pin the noise into the archive for good. A failure in the
 * hourly, trip or vehicle pass is logged and returned in `failures` rather than
 * thrown: readers scan a day missing those rows live, so the gap costs speed,
 * not correctness, and it must not hold back the daily rollup every page reads.
 * The caller records such a day as failed, and {@link dayRollupComplete} keeps
 * it in the catch-up until a run completes it.
 * @param range - The service-day window.
 * @param serviceDate - Its service date (`YYYY-MM-DD`), for the log and for the
 *   ghost pass's record of any run it hides.
 * @returns Routes, route-hours, trip-measure routes and vehicle-set routes
 *   summarised, and the ghost pass's counts.
 */
export async function aggregateDay(
  range: DateRange,
  serviceDate: string,
): Promise<AggregateDayResult> {
  console.log("[AGGREGATE] Starting", {
    date: serviceDate,
    start: range.start.toISOString(),
    end: range.end.toISOString(),
  });

  const ghosts = await classifyGhosts(range, serviceDate);
  console.log("[AGGREGATE] Ghost pass complete", { date: serviceDate, ...ghosts });

  // Read once for both rollups: a few dozen rows, against a day of arrivals.
  const closed = await networkClosedArrivalsMatch(range);
  const stats = await aggregateRows<DailyStats>(
    "ArrivalEvent",
    dailySummaryPipeline(range, true, closed),
  );

  if (stats.length > 0) {
    const reply = await runCommand(() =>
      prisma.$runCommandRaw({
        update: "DailyRouteSummary",
        updates: summaryUpsertOps(stats, range.start, ON_TIME_LATE_SEC, new Date()),
        ordered: false,
      }),
    );
    throwOnWriteErrors(reply, [], "DailyRouteSummary upsert");
  }

  const failures: AggregateDayResult["failures"] = {};
  let hourly: number | null = null;
  try {
    hourly = await writeHourlySummary(range, closed);
  } catch (error) {
    failures.hourly = error instanceof Error ? error.message : String(error);
    console.error("[AGGREGATE] Hourly rollup failed", {
      date: serviceDate,
      error: failures.hourly,
    });
  }

  // Like the hourly rows, a failure is logged rather than holding back the
  // rollup. The day is left without its complete-day marker, so the pages judge
  // it live from the arrivals: the gap costs speed, not the figure.
  let punctuality: number | null = null;
  try {
    punctuality = await writeTripPunctuality(serviceDate);
  } catch (error) {
    failures.punctuality = error instanceof Error ? error.message : String(error);
    console.error("[AGGREGATE] Trip punctuality failed", {
      date: serviceDate,
      error: failures.punctuality,
    });
  }

  // The same for the vehicle sets: an unmarked day is scanned live for the home counts.
  let vehicleSets: number | null = null;
  try {
    vehicleSets = await writeVehicleSets(serviceDate);
  } catch (error) {
    failures.vehicleSets = error instanceof Error ? error.message : String(error);
    console.error("[AGGREGATE] Vehicle sets failed", {
      date: serviceDate,
      error: failures.vehicleSets,
    });
  }

  return { aggregated: stats.length, hourly, punctuality, vehicleSets, ghosts, failures };
}
