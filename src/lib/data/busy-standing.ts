// src/lib/data/busy-standing.ts
// Where a day ranks by vehicles among the finished days on record. A day still under
// way is ranked on the total it is heading for, judged from recent days of its kind.

import type { ShameFilter } from "@/lib/data/shame-filter";
import { getDayBusyness } from "@/lib/data/vehicle-rank";
import { nzServiceDayRange, nzServiceDayString } from "@/lib/time/service-day";
import {
  busyRanks,
  projectVehicles,
  referenceDays,
  tooFewDays,
  type BusyRank,
  type DayTotal,
} from "@/lib/vehicle/busy-rank";
import type { CountedDay } from "@/lib/vehicle/concurrency";

/** A day's ranking. */
export interface BusyStanding {
  ranks: BusyRank[];
  /** The total a day under way is heading for; null for a finished day, or too early to say. */
  projected: number | null;
  /** Whether too little of a day under way has run to project it. */
  early: boolean;
  /** Whether too few days are on record to rank any. */
  tooFew: boolean;
}

/**
 * Rank a day against the finished days on record. A day under way needs the activity of a few
 * recent days, each held in its own day entry, so only a cold cache scans for them.
 * @param date - Service date (`YYYY-MM-DD`).
 * @param filter - Mode/school filters, the ones both reads were made with.
 * @param reads - The reads the caller already has running.
 * @param reads.busy - The day's activity; null when it failed.
 * @param reads.totals - Each finished day's vehicles; null when it failed.
 * @param now - The request's clock.
 * @param revalidate - TTL for a day still under way, in seconds.
 * @returns The ranking, or null when a read failed or the day recorded nothing.
 */
export async function getBusyStanding(
  date: string,
  filter: ShameFilter,
  reads: { busy: Promise<CountedDay | null>; totals: Promise<DayTotal[] | null> },
  now: Date,
  revalidate: number,
): Promise<BusyStanding | null> {
  const [busy, totals] = await Promise.all([reads.busy, reads.totals]);
  if (!busy || !totals || busy.vehicles === 0) return null;
  if (tooFewDays(date, totals)) {
    return { ranks: [], projected: null, early: false, tooFew: true };
  }
  if (date !== nzServiceDayString(now)) {
    return {
      ranks: busyRanks({ date, vehicles: busy.vehicles }, totals),
      projected: null,
      early: false,
      tooFew: false,
    };
  }
  const past = await Promise.all(
    referenceDays(date, totals).map((d) => getDayBusyness(d, filter, revalidate, "back")),
  );
  // Timed to the count rather than the clock: a stale count read as if it reached now would
  // project far too low.
  const elapsed = Math.floor((busy.asOf - nzServiceDayRange(date).start.getTime()) / 60_000);
  const projected = projectVehicles(busy, past, elapsed);
  return {
    ranks: projected === null ? [] : busyRanks({ date, vehicles: projected }, totals),
    projected,
    early: projected === null && past.length > 0,
    tooFew: false,
  };
}
