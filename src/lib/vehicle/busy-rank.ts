// src/lib/vehicle/busy-rank.ts
// Where a day's vehicle count ranks among the days on record: of all of them, its
// year, its month, its weekday and its week, keeping only the groups that add something. A whole
// week or month is ranked by its average day. Every rank waits for enough on record. Also the
// total a day still under way is heading for, so it can be ranked before it ends.

import { median } from "@/lib/collections";
import type { PeriodWindow } from "@/lib/page/range";
import { DATA_START_DAY } from "@/lib/time/data-start";
import {
  mondayOf,
  monthLabel,
  monthLastDay,
  monthOf,
  shiftDays,
  shiftMonth,
  weekdayShort,
} from "@/lib/time/service-day";
import { SEEN_STEP_MIN, type DayBusyness } from "@/lib/vehicle/concurrency";

/** Distinct vehicles on one service day. */
export interface DayTotal {
  /** Service date (`YYYY-MM-DD`). */
  date: string;
  vehicles: number;
}

/** A day, week or month's place in one group of its kind. */
export interface BusyRank {
  /** 1 for the busiest. */
  place: number;
  /** Whether another in the group ran the same number. */
  tied: boolean;
  /** How many are in the group, the ranked one included. */
  of: number;
  /** The group, to follow the count: "days on record", "Saturdays". */
  group: string;
}

/** Fewest days on record before a day's place is worth a headline, the ranked one included. */
const MIN_DAYS = 7;

/** Fewest days in a narrower group, such as Sundays, the ranked one included. */
const MIN_GROUP_DAYS = 4;

/** Fewest whole periods on record before one is ranked. */
const MIN_PERIODS: Record<PeriodWindow, number> = { week: 4, month: 3 };

const WEEKDAY_NAMES: Record<string, string> = {
  Mon: "Mondays",
  Tue: "Tuesdays",
  Wed: "Wednesdays",
  Thu: "Thursdays",
  Fri: "Fridays",
  Sat: "Saturdays",
  Sun: "Sundays",
};

/**
 * A place as an ordinal: "1st", "2nd", "11th".
 * @param place - The place, from 1.
 * @returns The ordinal.
 */
export function ordinal(place: number): string {
  const teen = place % 100 >= 11 && place % 100 <= 13;
  const suffix = teen ? "th" : (["th", "st", "nd", "rd"][place % 10] ?? "th");
  return `${place}${suffix}`;
}

/**
 * A place in words: "busiest", "2nd busiest", "11th busiest".
 * @param place - The place, 1 for the busiest.
 * @returns The words.
 */
export function placeText(place: number): string {
  return place === 1 ? "busiest" : `${ordinal(place)} busiest`;
}

/**
 * The days a day is ranked against.
 * @param date - The day to rank.
 * @param totals - Each day's vehicles; an entry for the ranked day is ignored.
 * @returns The other days that ran anything.
 */
function otherDays(date: string, totals: readonly DayTotal[]): DayTotal[] {
  return totals.filter((d) => d.date !== date && d.vehicles > 0);
}

/**
 * Whether too few days are on record for a day's place to be a headline.
 * @param date - The day to rank.
 * @param totals - Each day's vehicles; an entry for the ranked day is ignored.
 * @returns True under a week, the ranked day included.
 */
export function tooFewDays(date: string, totals: readonly DayTotal[]): boolean {
  return otherDays(date, totals).length + 1 < MIN_DAYS;
}

/**
 * Whether the calendar alone allows a day's place to be a headline, so a page can leave its place out before
 * counting anything. Today is ranked beside the finished days, a past day is one of them.
 * @param date - The day to rank.
 * @param today - Today's service date.
 * @returns True once a week is on record.
 */
export function canRankDay(date: string, today: string): boolean {
  const lastRanked = date === today ? today : shiftDays(today, -1);
  return lastRanked >= shiftDays(DATA_START_DAY, MIN_DAYS - 1);
}

/**
 * Rank a day by the vehicles it ran, among all days on record however few. A small narrower
 * group says little, and one holding the same days as an earlier one repeats its place, so both
 * are left out: a young archive gives one rank and gains the others as it grows.
 * @param day - The day to rank.
 * @param others - The other days; an entry for the ranked day is ignored.
 * @returns The ranks: all time, year, month, weekday, then week.
 */
export function busyRanks(day: DayTotal, others: readonly DayTotal[]): BusyRank[] {
  const rest = otherDays(day.date, others);
  if (rest.length === 0) return [];
  const year = day.date.slice(0, 4);
  const month = monthOf(day.date);
  const weekday = weekdayShort(day.date);
  const inYear = rest.filter((d) => d.date.startsWith(year));
  const inMonth = inYear.filter((d) => monthOf(d.date) === month);
  const onWeekday = rest.filter((d) => weekdayShort(d.date) === weekday);
  const monday = mondayOf(day.date);
  const inWeek = rest.filter((d) => mondayOf(d.date) === monday);
  const groups = [
    { group: "days on record", days: rest },
    { group: `days in ${year}`, days: inYear },
    { group: `days in ${monthLabel(month)}`, days: inMonth },
    { group: WEEKDAY_NAMES[weekday] ?? "", days: onWeekday },
    { group: "days in the week", days: inWeek },
  ];
  const seen = new Set<string>();
  return groups
    .filter(({ days }) => {
      const key = days.map((d) => d.date).join();
      if ((days !== rest && days.length + 1 < MIN_GROUP_DAYS) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ group, days }) => ({
      place: 1 + days.filter((d) => d.vehicles > day.vehicles).length,
      tied: days.some((d) => d.vehicles === day.vehicles),
      of: days.length + 1,
      group,
    }));
}

/** A whole week or month's place among those on record. */
export interface PeriodStanding {
  rank: BusyRank;
  /** Its average vehicles a day, rounded. */
  perDay: number;
}

/**
 * The period a day falls in.
 * @param window - "week" or "month".
 * @param day - Service date (`YYYY-MM-DD`).
 * @returns The week's Monday, or the month as `YYYY-MM`.
 */
function periodKeyOf(window: PeriodWindow, day: string): string {
  return window === "week" ? mondayOf(day) : monthOf(day);
}

/**
 * The last day of a period.
 * @param window - "week" or "month".
 * @param key - The week's Monday, or the month as `YYYY-MM`.
 * @returns Its last service date.
 */
function periodLastDay(window: PeriodWindow, key: string): string {
  return window === "week" ? shiftDays(key, 6) : monthLastDay(key);
}

/**
 * Shift a period by whole weeks or months.
 * @param window - "week" or "month".
 * @param key - The week's Monday, or the month as `YYYY-MM`.
 * @param by - How many periods on.
 * @returns The other period's key.
 */
function shiftPeriod(window: PeriodWindow, key: string, by: number): string {
  return window === "week" ? shiftDays(key, by * 7) : shiftMonth(key, by);
}

/**
 * The key of a page's `?period`.
 * @param window - "week" or "month".
 * @param period - Any day of a week, or a month as `YYYY-MM`.
 * @returns The week's Monday, or the month.
 */
function periodKey(window: PeriodWindow, period: string): string {
  return window === "week" ? mondayOf(period) : period;
}

/**
 * Whether the calendar alone allows a week or month to be ranked, so a page can leave its place
 * out, and not wait for the counts, until enough whole ones have passed.
 * @param window - "week" or "month".
 * @param period - Any day of the week, or the month as `YYYY-MM`.
 * @param today - Today's service date.
 * @returns True for a finished whole period with enough others beside it.
 */
export function canRankPeriod(window: PeriodWindow, period: string, today: string): boolean {
  const key = periodKey(window, period);
  // The day before the archive shares its first day's period unless that day opens one.
  const start = periodKeyOf(window, DATA_START_DAY);
  const opensPeriod = periodKeyOf(window, shiftDays(DATA_START_DAY, -1)) !== start;
  const first = opensPeriod ? start : shiftPeriod(window, start, 1);
  const lastNeeded = shiftPeriod(window, first, MIN_PERIODS[window] - 1);
  return (
    key >= first && periodLastDay(window, key) < today && periodLastDay(window, lastNeeded) < today
  );
}

/**
 * Rank a week or month by its average vehicles a day, so a 28-day month compares fairly with a
 * 31-day one. Only whole periods count: one with a day missing, still running, or cut short by
 * the start of records is neither ranked nor ranked against.
 * @param window - "week" or "month".
 * @param period - Any day of the week, or the month as `YYYY-MM`.
 * @param totals - Each finished day's vehicles.
 * @returns The standing, or null when the period is not whole or too few are on record.
 */
export function periodStanding(
  window: PeriodWindow,
  period: string,
  totals: readonly DayTotal[],
): PeriodStanding | null {
  const sums = new Map<string, { days: number; vehicles: number }>();
  for (const { date, vehicles } of totals) {
    if (vehicles <= 0) continue;
    const key = periodKeyOf(window, date);
    const sum = sums.get(key) ?? { days: 0, vehicles: 0 };
    sums.set(key, { days: sum.days + 1, vehicles: sum.vehicles + vehicles });
  }
  // Compared as printed, so two that read the same are a tie.
  const averages = new Map<string, number>();
  for (const [key, { days, vehicles }] of sums) {
    const whole = window === "week" ? 7 : Number(monthLastDay(key).slice(8));
    if (days === whole) averages.set(key, Math.round(vehicles / days));
  }
  const key = periodKey(window, period);
  const perDay = averages.get(key);
  if (perDay === undefined || averages.size < MIN_PERIODS[window]) return null;
  averages.delete(key);
  const others = [...averages.values()];
  return {
    rank: {
      place: 1 + others.filter((n) => n > perDay).length,
      tied: others.includes(perDay),
      of: others.length + 1,
      group: `${window}s on record`,
    },
    perDay,
  };
}

/** The lowest place worth leading with before a narrower group is tried. */
const NOTABLE_PLACE = 3;

/**
 * The one rank to lead with: the widest group the day is near the top of, so a day that is
 * 105th on record but 2nd in its month reads as 2nd in its month. Last place is never "near
 * the top", however small the group. A day near the top of none takes its best place.
 * @param ranks - The day's ranks from {@link busyRanks}, widest group first.
 * @returns The rank, or null with none.
 */
export function headlineRank(ranks: readonly BusyRank[]): BusyRank | null {
  const notable = ranks.find((r) => r.place <= NOTABLE_PLACE && r.place < r.of);
  if (notable) return notable;
  return ranks.reduce<BusyRank | null>((a, b) => (a && a.place <= b.place ? a : b), null);
}

/** Recent days a projection is judged from. */
const REFERENCE_DAYS = 4;

/**
 * The share of a day's vehicles that must usually be out before a projection is made. Under it,
 * a few early buses either way would swing the total by hundreds.
 */
const MIN_SHARE_OUT = 0.3;

/**
 * Whether a date falls on a weekend, whose service starts later and builds more slowly.
 * @param ymd - Service date (`YYYY-MM-DD`).
 * @returns True for Saturday and Sunday.
 */
function isWeekend(ymd: string): boolean {
  return ["Sat", "Sun"].includes(weekdayShort(ymd));
}

/**
 * The finished days to project a day from: the latest few of its kind, weekday or weekend, or
 * the latest of any kind while the archive holds none.
 * @param date - The day under way.
 * @param totals - Each finished day's vehicles.
 * @returns Service dates, latest first.
 */
export function referenceDays(date: string, totals: readonly DayTotal[]): string[] {
  const past = totals
    .filter((d) => d.date < date && d.vehicles > 0)
    .map((d) => d.date)
    .sort()
    .reverse();
  const alike = past.filter((d) => isWeekend(d) === isWeekend(date));
  return (alike.length > 0 ? alike : past).slice(0, REFERENCE_DAYS);
}

/**
 * The share of a finished day's vehicles that were out by a minute of it, read between the
 * steps of its running count.
 * @param day - The finished day.
 * @param minute - Minutes from the service day's start.
 * @returns The share, 0 to 1.
 */
function shareOutBy(day: Pick<DayBusyness, "vehicles" | "seen">, minute: number): number {
  const at = minute / SEEN_STEP_MIN;
  const step = Math.floor(at);
  // `seen[i]` is the count at the END of step i, so the one before it opens the step.
  const from = step === 0 ? 0 : (day.seen[step - 1] ?? day.vehicles);
  const to = day.seen[step] ?? day.vehicles;
  return (from + (to - from) * (at - step)) / day.vehicles;
}

/**
 * The vehicles a day under way is heading for: its count so far over the share usually out by
 * now. The middle share is used, so one odd day, such as a public holiday, cannot steer it.
 * @param day - The day so far.
 * @param past - Finished days like it.
 * @param elapsed - Minutes since the day began.
 * @returns The projected total, or null with no day to judge by or too early to say.
 */
export function projectVehicles(
  day: Pick<DayBusyness, "vehicles">,
  past: readonly Pick<DayBusyness, "vehicles" | "seen">[],
  elapsed: number,
): number | null {
  const share = median(past.filter((d) => d.vehicles > 0).map((d) => shareOutBy(d, elapsed)));
  if (share === null || share < MIN_SHARE_OUT) return null;
  return Math.round(day.vehicles / share);
}
