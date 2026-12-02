// tests/lib/page/period-clamp.test.ts
// A `?period` that ends before the archive starts: the pages redirect it to the
// first period, and the share card maps it there without redirecting.
import { clampPeriod, firstPeriod, periodBeforeDataStart, periodRangeNav } from "@/lib/page/range";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  /**
   * Stand-in for Next's redirect, which throws to unwind the render.
   * @param href - Where the page would be sent.
   */
  redirect: (href: string): never => {
    throw new Error(`REDIRECT ${href}`);
  },
}));

const TODAY = "2027-02-10";
const anchor = new Date("2027-02-09T23:00:00Z");

describe("periodBeforeDataStart", () => {
  it("is true only for a period whose last day precedes the archive", () => {
    expect(periodBeforeDataStart("week", "2026-11-23")).toBe(true);
    // 30 Nov to 6 Dec reaches into the archive.
    expect(periodBeforeDataStart("week", "2026-11-30")).toBe(false);
    expect(periodBeforeDataStart("month", "2026-11")).toBe(true);
    expect(periodBeforeDataStart("month", "2026-12")).toBe(false);
  });
});

describe("firstPeriod", () => {
  it("names the week and month holding the archive's first day", () => {
    expect(firstPeriod("week", TODAY)).toBe("2026-11-30");
    expect(firstPeriod("month", TODAY)).toBe("2026-12");
  });

  it("is the window's default while that period still reaches today", () => {
    expect(firstPeriod("week", "2026-12-05")).toBeNull();
    expect(firstPeriod("month", "2026-12-20")).toBeNull();
  });
});

describe("clampPeriod", () => {
  it("maps a pre-archive period onto the first and leaves the rest alone", () => {
    expect(clampPeriod("week", "2026-09-14", TODAY)).toBe("2026-11-30");
    expect(clampPeriod("month", "2026-09", TODAY)).toBe("2026-12");
    expect(clampPeriod("week", "2027-01-04", TODAY)).toBe("2027-01-04");
    expect(clampPeriod("week", null, TODAY)).toBeNull();
  });
});

describe("periodRangeNav", () => {
  it("redirects a week before the archive to the first week", () => {
    expect(() => periodRangeNav("/days", "week", "2026-09-14", anchor, null, TODAY)).toThrow(
      "REDIRECT /days?window=week&period=2026-11-30",
    );
  });

  it("redirects a month before the archive to the first month", () => {
    expect(() => periodRangeNav("/", "month", "2026-10", anchor, null, TODAY)).toThrow(
      "REDIRECT /?window=month&period=2026-12",
    );
  });

  it("drops the period when the first period is still the current one", () => {
    const early = new Date("2026-12-04T23:00:00Z");
    expect(() => periodRangeNav("/", "week", "2026-11-16", early, null, "2026-12-05")).toThrow(
      "REDIRECT /?window=week",
    );
  });

  it("resolves the partial first week without redirecting", () => {
    const { period, nav } = periodRangeNav("/", "week", "2026-11-30", anchor, null, TODAY);
    expect(period).toBe("2026-11-30");
    expect(nav.window === "week" && nav.partial).toBe(true);
  });
});
