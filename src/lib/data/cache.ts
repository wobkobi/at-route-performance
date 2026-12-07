// src/lib/data/cache.ts
// Cache policy for the date-scoped aggregations: when a window is final, how long it holds,
// and the live-day clip on scheduledAt.
import { type BsonWindow, dateWindow } from "@/lib/data/raw";
import {
  COMPLETED_DAY_REVALIDATE,
  ENDED_REVALIDATE,
  FIVE_MINUTE_REVALIDATE,
  LIVE_DAY_REVALIDATE,
  TODAY_REVALIDATE,
} from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import { realDeviationMatchFor } from "@/lib/deviation";
import { memCache, sharedInFlight, unstable_cache } from "@/lib/mem-cache";
import { timedRead } from "@/lib/read-timing";
import {
  type DateRange,
  MS_PER_HOUR,
  nzServiceDayRange,
  nzServiceDayString,
  serviceDatesInRange,
} from "@/lib/time/service-day";

/**
 * Bumped when a code change alters what a completed day's boards say, since
 * `unstable_cache` entries outlive deploys. A re-run of the aggregate needs no
 * bump: it moves the day's stamp ({@link summaryStampFor}).
 */
const PASS_VERSION = "g4";

/** How long a day's summary stamp is held in process before it is asked again. */
const MINUTE_SEC = 60;

/**
 * The full key an aggregation caches under: the classification version, the
 * caller's own parts, then the window's state.
 * @param keyParts - Cache key parts unique to the query and its window.
 * @param state - The window's state, from {@link cacheState}.
 * @returns The key parts, in order.
 */
export function cacheKey(keyParts: readonly string[], state: string): string[] {
  return [PASS_VERSION, ...keyParts, state];
}

/**
 * When the aggregate last wrote a service date's `DailyRouteSummary` rows. A
 * summary means the day's boards are final, and the write time goes into their
 * cache key so a re-run replaces them (within about five minutes: one minute in
 * process plus five in the Data Cache).
 *
 * Matches the date by range, not equality, so stored dates survive a move of
 * the service-day boundary hour.
 * @param date - Service date (`YYYY-MM-DD`).
 * @returns The latest write, epoch ms (0 when unstamped), or null with no summary.
 */
async function summaryStampFor(date: string): Promise<number | null> {
  return memCache(`summary-stamp:${date}`, MINUTE_SEC, () =>
    unstable_cache(
      async () => {
        const { start, end } = nzServiceDayRange(date);
        // Descending puts unstamped rows last, so any stamped row wins.
        const row = await prisma.dailyRouteSummary.findFirst({
          where: { date: { gte: start, lt: end } },
          orderBy: { aggregatedAt: "desc" },
          select: { aggregatedAt: true },
        });
        // A number, not the Date: the Data Cache stores JSON.
        return row === null ? null : (row.aggregatedAt?.getTime() ?? 0);
      },
      ["summary-stamp", date],
      { revalidate: FIVE_MINUTE_REVALIDATE },
    )(),
  );
}

/**
 * The summary stamp of a window whose every day is summarised, so its result
 * can be held for a week: the sum of the days' write times in base 36, which a
 * re-run of any one day raises.
 * @param range - The queried half-open window, or null.
 * @returns The window's stamp, or null while its result can still change.
 */
export async function rangeStamp(range: DateRange | null): Promise<string | null> {
  if (range === null || range.end > nzServiceDayRange().start) return null;
  const dates = serviceDatesInRange(range);
  if (dates.length === 0) return null;
  const stamps = await Promise.all(dates.map(summaryStampFor));
  let sum = 0;
  for (const stamp of stamps) {
    if (stamp === null) return null;
    sum += stamp;
  }
  return sum.toString(36);
}

/**
 * Whether every service day in a window is summarised ({@link rangeStamp}).
 * @param range - The queried half-open window, or null.
 * @returns True when the window's result can no longer change.
 */
export async function rangeIsFinal(range: DateRange | null): Promise<boolean> {
  return (await rangeStamp(range)) !== null;
}

/**
 * Which cache entry a window reads, as the last key part. The Data Cache serves
 * an expired entry stale once more, so the state is in the key to stop one
 * state's result leaking into the next:
 * - `final-<stamp>` once every day is summarised, held for a week; a re-run
 *   moves the stamp ({@link rangeStamp});
 * - `ended` for a window that is over but not yet summarised, so a board cut
 *   off mid-day is never served for the finished day;
 * - `open-<service date>` for a running window, one key per service day rather
 *   than per ingest run, so a reader gets the last result at once and the
 *   refresh happens behind them;
 * - `live-<n>` for a rolling window with no range, a new key every TTL.
 * @param stamp - The window's summary stamp, or null unless every day in it is summarised.
 * @param range - The queried half-open window, or null for a rolling live one.
 * @param liveRevalidate - TTL while the window can still change, in seconds.
 * @param now - The current time, epoch ms (injectable for tests).
 * @returns The key part.
 */
export function cacheState(
  stamp: string | null,
  range: DateRange | null,
  liveRevalidate: number,
  now: number = Date.now(),
): string {
  if (stamp !== null) return `final-${stamp}`;
  if (range !== null && range.end.getTime() <= now) return "ended";
  if (range !== null) return `open-${nzServiceDayString(new Date(now))}`;
  return `live-${Math.floor(now / (liveRevalidate * 1000))}`;
}

/**
 * How long a window's entry holds before the Data Cache refreshes it. A `final`
 * window holds for a week. An ended window keeps the caller's TTL for its first
 * hour, while trips that ran past its end land, then holds for
 * {@link ENDED_REVALIDATE}: until the nightly summary moves it to `final`, some
 * twenty hours on, its figures no longer move, and re-running yesterday's scans
 * every few minutes only loads the database. The TTL is not part of the key, so
 * an entry written in the first hour takes the longer TTL on its next refresh.
 * @param final - Whether every day in the window is summarised.
 * @param range - The queried half-open window, or null for a rolling live one.
 * @param liveRevalidate - TTL while the window can still change, in seconds.
 * @param now - The current time, epoch ms (injectable for tests).
 * @returns The entry's TTL, in seconds.
 */
export function entryRevalidate(
  final: boolean,
  range: DateRange | null,
  liveRevalidate: number,
  now: number = Date.now(),
): number {
  if (final) return COMPLETED_DAY_REVALIDATE;
  if (range !== null && now >= range.end.getTime() + MS_PER_HOUR) {
    return Math.max(liveRevalidate, ENDED_REVALIDATE);
  }
  return liveRevalidate;
}

/**
 * Cache a date-scoped aggregation. A window over completed days holds for a
 * week once every day in it is summarised: the nightly aggregate classifies
 * ghost readings some twenty hours after a day ends, and a board computed
 * before that would otherwise pin the unclassified result. Until then, and for
 * a window touching the live day, the caller's short TTL applies (stretched once
 * an ended window has settled, see {@link entryRevalidate}), and the key
 * carries the state (see {@link cacheState}) so no entry outlives the state it
 * was computed in. A week bounds staleness if a past day is ever re-ingested
 * while still covering a day's ~2-week navigable life in one computation.
 * The same flag tells the producer whether the window is classified, so its
 * pipeline can drop the unclassified magnitude guard (see
 * {@link realDeviationMatchFor}); a window mixing classified and live days
 * keeps the guard.
 * @param fn - Produces the value on a miss; receives whether the window is classified.
 * @param keyParts - Cache key, unique to the query and its window.
 * @param range - The queried half-open window, or null for a rolling live one.
 * @param liveRevalidate - TTL while the window can still change, in seconds.
 * @returns The cached or fresh value.
 */
export async function cachedForRange<T>(
  fn: (classified: boolean) => Promise<T>,
  keyParts: string[],
  range: DateRange | null,
  liveRevalidate: number,
): Promise<T> {
  const stamp = await rangeStamp(range);
  const final = stamp !== null;
  const now = Date.now();
  const key = cacheKey(keyParts, cacheState(stamp, range, liveRevalidate, now));
  // Timed around the call, not inside fn: the callback's source is part of the
  // Data Cache key, so wrapping it would move every entry. Lines log as reads end,
  // so a miss's aggregate prints just above its `cached` line; a slow `cached` line
  // without one is a slow cache read. Concurrent callers share one read, so two
  // parts of a page asking at once run a cold aggregation once; callers must treat
  // the shared result as read-only.
  const label = key.join(":");
  return timedRead(`cached ${label}`, () =>
    sharedInFlight(label, () =>
      unstable_cache(fn, key, {
        revalidate: entryRevalidate(final, range, liveRevalidate, now),
      })(final),
    ),
  );
}

/**
 * {@link cachedForRange} for one service day.
 * @param fn - Produces the value on a miss; receives whether the day is classified.
 * @param keyParts - Cache key, unique to the query and its day.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param liveRevalidate - TTL while the day can still change, in seconds.
 * @returns The cached or fresh value.
 */
export function cachedForDay<T>(
  fn: (classified: boolean) => Promise<T>,
  keyParts: string[],
  date: string,
  liveRevalidate: number,
): Promise<T> {
  return cachedForRange(fn, keyParts, nzServiceDayRange(date), liveRevalidate);
}

/**
 * The TTL of a per-day entry that a window's read goes through, for its key and its
 * {@link cachedForDay} call. Today holds for one ingest interval and every other day for
 * five minutes, whatever the caller's own TTL, so the day view and every week or month
 * view covering a day read one shared entry: a TTL that followed the caller would key
 * today once per caller and run its heaviest scans once for each. Read these entries
 * outside any other {@link unstable_cache} callback: a nested call skips its cache read.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param today - The current service date.
 * @returns The day entry's TTL, in seconds.
 */
export function dayEntryRevalidate(date: string, today: string = nzServiceDayString()): number {
  return date === today ? TODAY_REVALIDATE : LIVE_DAY_REVALIDATE;
}

/**
 * The `scheduledAt` match for a stats aggregation over a window. The ingest
 * stores AT's predicted arrival for every remaining stop of a running trip and
 * revises it each poll until the vehicle passes, so a window reaching past the
 * present would count guesses for stops not yet due; the end is clipped to now.
 * Windows over completed days are returned as they are. Callers cache the live
 * day for minutes, so the clip advances with the cache.
 * @param range - UTC half-open window.
 * @returns The `$gte`/`$lt` bounds in extended JSON.
 */
export function scheduledAtWindow(range: DateRange): BsonWindow {
  return dateWindow({ start: range.start, end: windowEnd(range) });
}

/**
 * How far a window's figures actually reach: its own end once it has passed,
 * and now while it is still open.
 *
 * One definition, because anything weighed against those figures has to stop at
 * the same instant. The cancellation penalty did not, and charged this evening's
 * cancellation against a morning's arrivals (see lib/data/rider-wait.ts).
 * @param range - UTC half-open window.
 * @returns The end of the window, clipped to now while it is open.
 */
export function windowEnd(range: DateRange): Date {
  return range.end.getTime() > Date.now() ? new Date() : range.end;
}
