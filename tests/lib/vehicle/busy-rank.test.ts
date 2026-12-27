// tests/lib/vehicle/busy-rank.test.ts
// Unit tests for ranking a day by the vehicles it ran.
import {
  busyRanks,
  headlineRank,
  placeText,
  projectVehicles,
  referenceDays,
  type BusyRank,
} from "@/lib/vehicle/busy-rank";
import { describe, expect, it } from "vitest";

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

  it("gives one rank while the archive sits inside one month", () => {
    expect(
      busyRanks({ date: "2026-12-26", vehicles: 930 }, [
        { date: "2026-12-24", vehicles: 1278 },
        { date: "2026-12-25", vehicles: 910 },
      ]),
    ).toEqual([{ place: 2, tied: false, of: 3, group: "days on record" }]);
  });

  it("adds the year, month and weekday once each covers fewer days", () => {
    expect(
      busyRanks({ date: "2027-02-06", vehicles: 900 }, [
        { date: "2026-12-24", vehicles: 1278 },
        { date: "2027-01-05", vehicles: 1000 },
        { date: "2027-01-09", vehicles: 900 },
        { date: "2027-02-05", vehicles: 800 },
      ]),
    ).toEqual([
      { place: 3, tied: true, of: 5, group: "days on record" },
      { place: 2, tied: true, of: 4, group: "days in 2027" },
      { place: 1, tied: false, of: 2, group: "days in February 2027" },
      { place: 1, tied: true, of: 2, group: "Saturdays" },
    ]);
  });
});

describe("busyRanks by week", () => {
  it("ranks within the Monday to Sunday week, across a month end", () => {
    const ranks = busyRanks({ date: "2027-02-02", vehicles: 900 }, [
      { date: "2027-01-31", vehicles: 1200 },
      { date: "2027-02-01", vehicles: 800 },
      { date: "2027-02-08", vehicles: 1000 },
    ]);
    expect(ranks.at(-1)).toEqual({ place: 1, tied: false, of: 2, group: "days in the week" });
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
