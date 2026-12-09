// tests/lib/page/range.test.ts
// Unit tests for the Day / Week / Month window helpers.
import {
  dayRangeNav,
  hasEarlierDay,
  monthPeriodOf,
  overviewHeading,
  parseRangeWindow,
  periodAnchorDay,
  periodForCarriedDay,
  periodInPhrase,
  rangeTabPeriods,
  routeLinkParams,
  weekPeriodOf,
  windowPhrase,
} from "@/lib/page/range";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { nzServiceDayRange } from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

const TODAY = "2026-09-14";
/** A day after the archive floor, for the tests that bound a stepper by the first day with data. */
const FLOOR_TODAY = "2026-12-14";

describe("parseRangeWindow", () => {
  it("defaults anything but week or month to the day view", () => {
    expect(parseRangeWindow(undefined)).toBe("day");
    expect(parseRangeWindow("year")).toBe("day");
    expect(parseRangeWindow("week")).toBe("week");
    expect(parseRangeWindow("month")).toBe("month");
  });
});

describe("dayRangeNav calendar", () => {
  it("bounds the picker by the first day with data and today", () => {
    const earliest = nzServiceDayRange("2026-12-11").start;
    expect(
      dayRangeNav({ serviceDate: "2026-12-12", nextPending: false }, earliest, FLOOR_TODAY)
        .calendar,
    ).toEqual({
      today: FLOOR_TODAY,
      minDay: "2026-12-11",
      maxDay: FLOOR_TODAY,
      from: "2026-12-12",
      to: "2026-12-12",
    });
  });

  it("stops at the day before while today has not opened", () => {
    const nav = dayRangeNav({ serviceDate: "2026-12-13", nextPending: true }, null, FLOOR_TODAY);
    expect(nav.calendar.maxDay).toBe("2026-12-13");
    expect(nav.calendar.minDay).toBe(DATA_START_DAY);
  });
});

describe("dayRangeNav", () => {
  // After the archive floor, so the live earliest day is what bounds the
  // stepper here rather than DATA_START_DAY standing in for it.
  const earliest = nzServiceDayRange("2026-12-11").start;

  /**
   * A shown day that was asked for, as `resolveShownDay` returns it.
   * @param serviceDate - The service date.
   * @returns The shown day, its next day not pending.
   */
  const asked = (serviceDate: string): { serviceDate: string; nextPending: boolean } => ({
    serviceDate,
    nextPending: false,
  });

  it("stops at today and at the earliest day with data", () => {
    expect(dayRangeNav(asked(FLOOR_TODAY), earliest, FLOOR_TODAY)).toMatchObject({
      isToday: true,
      hasPrev: true,
      hasNext: false,
    });
    expect(dayRangeNav(asked("2026-12-11"), earliest, FLOOR_TODAY)).toMatchObject({
      isToday: false,
      hasPrev: false,
      hasNext: true,
      nextIsToday: false,
    });
  });

  it("marks yesterday's next link as today", () => {
    expect(dayRangeNav(asked("2026-12-13"), earliest, FLOOR_TODAY)).toMatchObject({
      nextIsToday: true,
    });
  });

  it("offers no next day while today is pending, since its bare URL falls back here", () => {
    expect(
      dayRangeNav({ serviceDate: "2026-12-13", nextPending: true }, earliest, FLOOR_TODAY),
    ).toMatchObject({ hasNext: false, nextPending: true, isToday: false });
  });

  it("falls back to the archive floor when the earliest day is unknown", () => {
    expect(dayRangeNav(asked(DATA_START_DAY), null, FLOOR_TODAY).hasPrev).toBe(false);
    expect(dayRangeNav(asked("2026-12-11"), null, FLOOR_TODAY).hasPrev).toBe(true);
  });
});

describe("routeLinkParams", () => {
  it("pins only a past day", () => {
    expect(routeLinkParams("day", TODAY, null, TODAY)).toEqual({ day: undefined });
    expect(routeLinkParams("day", "2026-09-10", null, TODAY)).toEqual({ day: "2026-09-10" });
  });

  it("opens the week view, pinned to a stepped-back week", () => {
    expect(routeLinkParams("week", null, null, TODAY)).toEqual({ window: "week", period: null });
    expect(routeLinkParams("week", null, "2026-09-07", TODAY)).toEqual({
      window: "week",
      period: "2026-09-07",
    });
  });

  it("hands a month off to the week its last day falls in, since routes have no month view", () => {
    expect(routeLinkParams("month", null, "2026-08", TODAY)).toEqual({
      window: "week",
      period: "2026-08-31",
    });
  });

  it("leaves the running month on the rolling week rather than a future one", () => {
    // September still has days to come, so its last day clamps to today, whose
    // week is the rolling default the route page already shows.
    expect(routeLinkParams("month", null, "2026-09", TODAY)).toEqual({
      window: "week",
      period: null,
    });
  });
});

describe("weekPeriodOf", () => {
  it("keeps today on the rolling week", () => {
    expect(weekPeriodOf(TODAY, TODAY)).toBeNull();
  });

  it("snaps a past day to its Monday", () => {
    expect(weekPeriodOf("2026-09-13", TODAY)).toBe("2026-09-07");
    expect(weekPeriodOf("2026-09-07", TODAY)).toBe("2026-09-07");
    expect(weekPeriodOf("2026-09-01", TODAY)).toBe("2026-08-31");
  });

  it("keeps a past day whose week reaches today on the rolling week", () => {
    expect(weekPeriodOf("2026-09-30", "2026-10-02")).toBeNull();
    expect(weekPeriodOf("2026-09-27", "2026-10-02")).toBe("2026-09-21");
  });
});

describe("monthPeriodOf", () => {
  it("keeps today on the current month", () => {
    expect(monthPeriodOf(TODAY, TODAY)).toBeNull();
  });

  it("snaps a past day to its month key", () => {
    expect(monthPeriodOf("2026-08-31", TODAY)).toBe("2026-08");
    expect(monthPeriodOf("2025-01-05", TODAY)).toBe("2025-01");
  });

  it("keeps a past day in this month on the current month", () => {
    expect(monthPeriodOf("2026-09-01", TODAY)).toBeNull();
  });
});

describe("periodAnchorDay", () => {
  it("anchors a rolling period to today", () => {
    expect(periodAnchorDay("week", null, TODAY)).toBe(TODAY);
    expect(periodAnchorDay("month", null, TODAY)).toBe(TODAY);
  });

  it("anchors a past period to its last day", () => {
    expect(periodAnchorDay("week", "2026-08-31", TODAY)).toBe("2026-09-06");
    expect(periodAnchorDay("month", "2026-08", TODAY)).toBe("2026-08-31");
    // February, so a month-length table would have to be right about leap years.
    expect(periodAnchorDay("month", "2024-02", TODAY)).toBe("2024-02-29");
    expect(periodAnchorDay("month", "2026-02", TODAY)).toBe("2026-02-28");
  });

  it("clamps a period still running to today", () => {
    expect(periodAnchorDay("week", "2026-09-14", TODAY)).toBe(TODAY);
    expect(periodAnchorDay("month", "2026-09", TODAY)).toBe(TODAY);
  });
});

describe("rangeTabPeriods", () => {
  it("carries nothing when the view is already on today", () => {
    expect(rangeTabPeriods(TODAY, TODAY)).toEqual({ day: null, week: null, month: null });
  });

  it("carries a past day onto every tab", () => {
    expect(rangeTabPeriods("2026-08-20", TODAY)).toEqual({
      day: "2026-08-20",
      week: "2026-08-17",
      month: "2026-08",
    });
  });
});

describe("periodForCarriedDay", () => {
  it("keeps the period asked for, whichever day is carried beside it", () => {
    expect(periodForCarriedDay("week", "2026-08-17", "2026-07-02", TODAY)).toBe("2026-08-17");
    expect(periodForCarriedDay("month", "2026-08", undefined, TODAY)).toBe("2026-08");
  });

  it("shows the week or month holding a carried day, so a nav link keeps its date", () => {
    expect(periodForCarriedDay("week", undefined, "2026-08-20", TODAY)).toBe("2026-08-17");
    expect(periodForCarriedDay("month", undefined, "2026-08-20", TODAY)).toBe("2026-08");
  });

  it("takes the rolling default for today, for no day, and for a day that is not one", () => {
    expect(periodForCarriedDay("week", undefined, TODAY, TODAY)).toBeUndefined();
    expect(periodForCarriedDay("week", undefined, undefined, TODAY)).toBeUndefined();
    expect(periodForCarriedDay("week", undefined, "2026-02-31", TODAY)).toBeUndefined();
  });
});

describe("overviewHeading", () => {
  const tabs = { day: null, week: null, month: null } as const;
  const calendar = { today: TODAY, minDay: TODAY, maxDay: TODAY, from: TODAY, to: TODAY };
  const day = {
    window: "day",
    serviceDate: TODAY,
    nextPending: false,
    hasPrev: true,
    nextIsToday: false,
    atFloor: false,
    tabs,
    calendar,
  } as const;
  const week = {
    window: "week",
    label: "Last 7 days",
    prevHref: null,
    nextHref: null,
    partial: false,
    tabs,
    calendar,
  } as const;

  it("asks about a day that is still running in the present, and a finished one in the past", () => {
    expect(overviewHeading({ ...day, isToday: true, hasNext: false }, null)).toBe(
      "How bad is it today?",
    );
    expect(
      overviewHeading({ ...day, serviceDate: "2026-09-12", isToday: false, hasNext: true }, null),
    ).toBe("How bad was it on Sat 12 Sep?");
  });

  it("does not call yesterday today while today is pending, though neither has a next day", () => {
    expect(
      overviewHeading(
        { ...day, isToday: false, nextPending: true, nextIsToday: true, hasNext: false },
        null,
      ),
    ).toBe("How bad was it yesterday?");
  });

  it("tells the rolling week and the current month from a stepped-back one", () => {
    expect(overviewHeading(week, null)).toBe("How bad has it been over the last 7 days?");
    expect(overviewHeading(week, "2026-09-07")).toBe("How bad was it that week?");
    expect(overviewHeading({ ...week, window: "month" }, null)).toBe(
      "How bad has it been this month?",
    );
    expect(overviewHeading({ ...week, window: "month" }, "2026-08")).toBe(
      "How bad was it that month?",
    );
  });
});

describe("windowPhrase", () => {
  const tabs = { day: null, week: null, month: null } as const;
  const calendar = { today: TODAY, minDay: TODAY, maxDay: TODAY, from: TODAY, to: TODAY };

  it("says today only on today, yesterday for the day before, and names any earlier day", () => {
    const today = dayRangeNav({ serviceDate: TODAY, nextPending: false }, null, TODAY);
    const yesterday = dayRangeNav({ serviceDate: "2026-09-13", nextPending: false }, null, TODAY);
    const past = dayRangeNav({ serviceDate: "2026-09-12", nextPending: false }, null, TODAY);
    expect(windowPhrase(today, null)).toBe("today");
    expect(windowPhrase(yesterday, null)).toBe("yesterday");
    expect(windowPhrase(past, null)).toBe("on Sat 12 Sep");
  });

  it("names the rolling week as the last 7 days, since it is not the calendar week", () => {
    const week = {
      window: "week",
      label: "Last 7 days",
      prevHref: null,
      nextHref: null,
      partial: false,
      tabs,
      calendar,
    } as const;
    expect(windowPhrase(week, null)).toBe("over the last 7 days");
  });
});

describe("hasEarlierDay", () => {
  it("stops at the constant when no live floor is known", () => {
    expect(hasEarlierDay(DATA_START_DAY, null)).toBe(false);
    expect(hasEarlierDay("2026-12-11", null)).toBe(true);
  });
  it("lets the live floor win once it passes the constant", () => {
    expect(hasEarlierDay("2026-12-11", nzServiceDayRange("2026-12-17").start)).toBe(false);
    expect(hasEarlierDay("2026-12-18", nzServiceDayRange("2026-12-17").start)).toBe(true);
  });
  it("ignores a live floor that sits before the constant", () => {
    // The 10 September remnant must never re-open the stepper.
    expect(hasEarlierDay(DATA_START_DAY, nzServiceDayRange("2026-09-10").start)).toBe(false);
  });
});

describe("periodInPhrase", () => {
  it("names the rolling window by its days and a stepped-back one as that period", () => {
    expect(periodInPhrase("week", null)).toBe("the last 7 days");
    expect(periodInPhrase("week", "2026-09-14")).toBe("that week");
    expect(periodInPhrase("month", null)).toBe("this month");
    expect(periodInPhrase("month", "2026-08")).toBe("that month");
  });
});
