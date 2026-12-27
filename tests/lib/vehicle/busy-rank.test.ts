// tests/lib/vehicle/busy-rank.test.ts
// Unit tests for ranking a day by the vehicles it ran.
import { shiftDays } from "@/lib/time/service-day";
import {
  busyRanks,
  canRankDay,
  canRankPeriod,
  headlineRank,
  periodStanding,
  placeText,
  projectVehicles,
  referenceDays,
  tooFewDays,
  type BusyRank,
  type DayTotal,
} from "@/lib/vehicle/busy-rank";
import { describe, expect, it } from "vitest";

/**
 * Consecutive days that each ran the same number.
 * @param from - The first service date.
 * @param days - How many days.
 * @param vehicles - Vehicles on each.
 * @returns The totals.
 */
function run(from: string, days: number, vehicles = 1000): DayTotal[] {
  return Array.from({ length: days }, (_, i) => ({ date: shiftDays(from, i), vehicles }));
}

describe("placeText", () => {
  it.each([
    [1, "busiest"],
    [2, "2nd busiest"],
    [3, "3rd busiest"],
    [4, "4th busiest"],
    [11, "11th busiest"],
    [12, "12th busiest"],
    [21, "21st busiest"],
    [113, "113th busiest"],
  ])("puts %i as %s", (place, text) => {
    expect(placeText(place)).toBe(text);
  });
});

describe("busyRanks", () => {
  it("gives nothing with no other day to rank against", () => {
    const day = { date: "2026-12-24", vehicles: 900 };
    expect(busyRanks(day, [])).toEqual([]);
    expect(busyRanks(day, [{ ...day, vehicles: 1 }])).toEqual([]);
  });

  it("ranks among all days on record however few, and calls under a week too few", () => {
    const day = { date: "2026-12-30", vehicles: 930 };
    expect(busyRanks(day, run("2026-12-24", 1))).toEqual([
      { place: 2, tied: false, of: 2, group: "days on record" },
    ]);
    expect(tooFewDays(day.date, run("2026-12-25", 5))).toBe(true);
    expect(tooFewDays(day.date, run("2026-12-24", 6))).toBe(false);
  });

  it("adds a narrower group once it covers fewer days and at least four", () => {
    // Fri 1 Jan to Thu 4 Feb 2027, with the ranked Friday after them.
    const ranks = busyRanks({ date: "2027-02-05", vehicles: 1000 }, [
      ...run("2026-12-24", 8, 900),
      ...run("2027-01-01", 35, 1000),
    ]);
    expect(ranks).toEqual([
      { place: 1, tied: true, of: 44, group: "days on record" },
      { place: 1, tied: true, of: 36, group: "days in 2027" },
      { place: 1, tied: true, of: 5, group: "days in February 2027" },
      { place: 1, tied: true, of: 7, group: "Fridays" },
    ]);
  });

  it("leaves out a narrower group of three days", () => {
    const groups = busyRanks({ date: "2027-02-03", vehicles: 900 }, run("2027-01-01", 33)).map(
      (r) => r.group,
    );
    expect(groups).toEqual(["days on record", "Wednesdays"]);
  });
});

describe("busyRanks by week", () => {
  it("ranks within the Monday to Sunday week, across a month end", () => {
    const ranks = busyRanks({ date: "2027-03-04", vehicles: 1100 }, [
      ...run("2027-02-15", 14, 1200),
      ...run("2027-03-01", 3, 1000),
    ]);
    // The week starts on the 1st, so March so far holds the same days and speaks for both.
    expect(ranks.at(-1)).toEqual({ place: 1, tied: false, of: 4, group: "days in March 2027" });
    const across = busyRanks({ date: "2027-04-02", vehicles: 1100 }, run("2027-03-08", 25, 1200));
    expect(across.at(-1)).toEqual({ place: 5, tied: false, of: 5, group: "days in the week" });
  });
});

describe("periodStanding", () => {
  /**
   * Whole weeks from Mon 28 Dec 2026, the first on record, each busier than the last.
   * @param n - How many weeks.
   * @returns Their days.
   */
  const weeks = (n: number): DayTotal[] =>
    Array.from({ length: n }, (_, i) =>
      run(shiftDays("2026-12-28", i * 7), 7, 1000 + i * 10),
    ).flat();

  it("waits for four whole weeks", () => {
    const early = run("2026-12-24", 4, 5000);
    expect(periodStanding("week", "2026-12-28", [...early, ...weeks(3)])).toBeNull();
    expect(periodStanding("week", "2027-01-18", [...early, ...weeks(4)])).toEqual({
      rank: { place: 1, tied: false, of: 4, group: "weeks on record" },
      perDay: 1030,
    });
  });

  it("reads any day of the week as that week", () => {
    expect(periodStanding("week", "2027-01-06", weeks(4))?.rank.place).toBe(3);
  });

  it("gives nothing for a week with a day missing", () => {
    expect(
      periodStanding("week", "2027-01-18", weeks(5).slice(0, -8).concat(weeks(5).slice(-7))),
    ).toBeNull();
    expect(periodStanding("week", "2026-12-21", weeks(5))).toBeNull();
  });

  it("waits for three whole months, leaving out the one records began in", () => {
    /**
     * The archive's first days, then 2027 so far.
     * @param days - Days of 2027.
     * @returns The totals.
     */
    const upTo = (days: number): DayTotal[] => [
      ...run("2026-12-24", 8, 9000),
      ...run("2027-01-01", days, 1000),
    ];
    expect(periodStanding("month", "2027-01", upTo(59))).toBeNull();
    expect(periodStanding("month", "2027-01", upTo(90))).toEqual({
      rank: { place: 1, tied: true, of: 3, group: "months on record" },
      perDay: 1000,
    });
    expect(periodStanding("month", "2026-12", upTo(90))).toBeNull();
  });

  it("ranks by vehicles a day, so a short month is not marked down", () => {
    const totals = [
      ...run("2027-01-01", 31, 1000),
      ...run("2027-02-01", 28, 1050),
      ...run("2027-03-01", 31, 900),
    ];
    expect(periodStanding("month", "2027-02", totals)?.rank.place).toBe(1);
  });
});

describe("canRankDay", () => {
  it("opens on the seventh day for today, and a day later for a finished day", () => {
    expect(canRankDay("2026-12-29", "2026-12-29")).toBe(false);
    expect(canRankDay("2026-12-30", "2026-12-30")).toBe(true);
    expect(canRankDay("2026-12-29", "2026-12-30")).toBe(false);
    expect(canRankDay("2026-12-29", "2026-12-31")).toBe(true);
  });
});

describe("canRankPeriod", () => {
  it("opens for finished weeks once four whole ones have passed", () => {
    expect(canRankPeriod("week", "2027-01-11", "2027-01-24")).toBe(false);
    expect(canRankPeriod("week", "2027-01-18", "2027-01-25")).toBe(true);
    expect(canRankPeriod("week", "2027-01-25", "2027-01-26")).toBe(false);
    expect(canRankPeriod("week", "2026-12-24", "2027-02-26")).toBe(false);
  });

  it("opens for finished months once three whole ones have passed", () => {
    expect(canRankPeriod("month", "2027-01", "2027-03-31")).toBe(false);
    expect(canRankPeriod("month", "2027-01", "2027-04-01")).toBe(true);
    expect(canRankPeriod("month", "2027-04", "2027-04-20")).toBe(false);
    expect(canRankPeriod("month", "2026-12", "2027-04-20")).toBe(false);
  });
});

describe("headlineRank", () => {
  /**
   * An untied rank.
   * @param place - The place.
   * @param of - Days in the group.
   * @param group - The group.
   * @returns The rank.
   */
  const rank = (place: number, of: number, group: string): BusyRank => ({
    place,
    of,
    group,
    tied: false,
  });

  it("steps down to the widest group the day is near the top of", () => {
    const month = rank(2, 31, "month");
    expect(headlineRank([rank(105, 400, "all"), month, rank(1, 7, "week")])).toBe(month);
    const week = rank(1, 7, "week");
    expect(headlineRank([rank(105, 400, "all"), rank(12, 31, "month"), week])).toBe(week);
  });

  it("keeps all time when the day is near the top of it", () => {
    const all = rank(3, 400, "all");
    expect(headlineRank([all, rank(1, 31, "month")])).toBe(all);
  });

  it("does not count last place as near the top", () => {
    const week = rank(3, 6, "week");
    expect(headlineRank([rank(105, 400, "all"), rank(2, 2, "month"), week])).toBe(week);
  });

  it("falls back to the best place, and to nothing with no ranks", () => {
    const week = rank(6, 7, "week");
    expect(headlineRank([rank(300, 400, "all"), rank(28, 31, "month"), week])).toBe(week);
    expect(headlineRank([])).toBeNull();
  });
});

describe("referenceDays", () => {
  const totals = [
    "2026-12-24",
    "2026-12-25",
    "2026-12-26",
    "2026-12-28",
    "2026-12-29",
    "2026-12-30",
  ].map((date) => ({ date, vehicles: 100 }));

  it("takes the latest few days of the same kind", () => {
    expect(referenceDays("2026-12-31", totals)).toEqual([
      "2026-12-30",
      "2026-12-29",
      "2026-12-28",
      "2026-12-25",
    ]);
    expect(referenceDays("2027-01-02", totals)).toEqual(["2026-12-26"]);
  });

  it("falls back to any day while there is none of its kind", () => {
    expect(referenceDays("2026-12-26", totals)).toEqual(["2026-12-25", "2026-12-24"]);
  });
});

describe("projectVehicles", () => {
  // Out by 15 minutes: 20 of 100; by 30: 60; by 45: 100.
  const past = { vehicles: 100, seen: [20, 60, 100] };

  it("scales the count by the share usually out, read between steps", () => {
    expect(projectVehicles({ vehicles: 30 }, [past], 30)).toBe(50);
    expect(projectVehicles({ vehicles: 40 }, [past], 22.5)).toBe(100);
  });

  it("never projects under the count so far, and settles on it at the end", () => {
    expect(projectVehicles({ vehicles: 80 }, [past], 45)).toBe(80);
    expect(projectVehicles({ vehicles: 80 }, [past], 500)).toBe(80);
  });

  it("uses the middle share, so one odd day does not steer it", () => {
    const odd = { vehicles: 100, seen: [100, 100, 100] };
    expect(projectVehicles({ vehicles: 30 }, [past, past, odd], 30)).toBe(50);
  });

  it("gives nothing too early in the day or with no day to judge by", () => {
    expect(projectVehicles({ vehicles: 5 }, [past], 10)).toBeNull();
    expect(projectVehicles({ vehicles: 5 }, [], 30)).toBeNull();
  });
});
