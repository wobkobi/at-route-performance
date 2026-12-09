// tests/lib/validate.test.ts
// Unit tests for the API query schemas and the sanitised issue shape.
import {
  aggregateQuery,
  clampStatsWindow,
  isPathId,
  MAX_STATS_DAYS,
  queryIssues,
  routeStatsQuery,
  stopsQuery,
  topRoutesQuery,
} from "@/lib/validate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("topRoutesQuery", () => {
  it("applies the defaults to an empty query", () => {
    expect(topRoutesQuery.parse({})).toEqual({ limit: 50, metric: "on_time_rate" });
  });

  it("reads an empty value as unset rather than failing", () => {
    expect(topRoutesQuery.parse({ limit: "", week: "", mode: "", metric: "" })).toEqual({
      limit: 50,
      metric: "on_time_rate",
    });
  });

  it("coerces and bounds the numbers", () => {
    expect(topRoutesQuery.parse({ limit: "25" })).toMatchObject({ limit: 25 });
    expect(topRoutesQuery.safeParse({ limit: "0" }).success).toBe(false);
    expect(topRoutesQuery.safeParse({ limit: "501" }).success).toBe(false);
    expect(topRoutesQuery.safeParse({ limit: "abc" }).success).toBe(false);
  });

  it("accepts only a real ISO week and a known mode", () => {
    expect(topRoutesQuery.parse({ week: "2026-W37", mode: "TRAIN" })).toMatchObject({
      week: "2026-W37",
      mode: "TRAIN",
    });
    expect(topRoutesQuery.safeParse({ week: "2026-W60" }).success).toBe(false);
    expect(topRoutesQuery.safeParse({ mode: "TRAM" }).success).toBe(false);
  });
});

describe("routeStatsQuery", () => {
  // Noon NZ on 20 Jan 2027, so "today" is a fixed service day well past the archive start.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-19T23:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads empty dates as the default window", () => {
    expect(routeStatsQuery.parse({ from: "", to: "" })).toEqual({ range: null, sort: "events" });
  });

  it("takes both dates as NZ service days, 4am to the 4am after the last", () => {
    // NZDT is UTC+13 in January, so 4am NZ is 15:00 UTC the day before.
    expect(routeStatsQuery.parse({ from: "2027-01-01", to: "2027-01-07" }).range).toEqual({
      start: new Date("2026-12-31T15:00:00Z"),
      end: new Date("2027-01-07T15:00:00Z"),
    });
  });

  it("rejects a lone date, a backwards window, an overlong one and an unreal date", () => {
    expect(routeStatsQuery.safeParse({ from: "2027-01-01" }).success).toBe(false);
    expect(routeStatsQuery.safeParse({ to: "2027-01-01" }).success).toBe(false);
    expect(routeStatsQuery.safeParse({ from: "2027-01-07", to: "2027-01-01" }).success).toBe(false);
    expect(routeStatsQuery.safeParse({ from: "2026-12-10", to: "2027-01-19" }).success).toBe(false);
    expect(routeStatsQuery.safeParse({ from: "2027-02-30", to: "2027-03-02" }).success).toBe(false);
  });

  it("caps a window at MAX_STATS_DAYS service days", () => {
    expect(MAX_STATS_DAYS).toBe(31);
    expect(routeStatsQuery.safeParse({ from: "2026-12-10", to: "2027-01-09" }).success).toBe(true);
    expect(routeStatsQuery.safeParse({ from: "2026-12-10", to: "2027-01-10" }).success).toBe(false);
  });

  it("clamps both ends into the archive before resolving the range", () => {
    // A from long before the archive reads as 10 Dec, and a to next year as today.
    const clamped = routeStatsQuery.parse({ from: "2020-01-01", to: "2027-01-02" }).range;
    expect(clamped).toEqual(routeStatsQuery.parse({ from: "2026-12-10", to: "2027-01-02" }).range);
    const future = routeStatsQuery.parse({ from: "2027-01-15", to: "2028-01-01" }).range;
    expect(future).toEqual(routeStatsQuery.parse({ from: "2027-01-15", to: "2027-01-20" }).range);
  });

  it("passes the stop order through", () => {
    expect(routeStatsQuery.parse({ sort: "avg_delay" }).sort).toBe("avg_delay");
  });
});

describe("clampStatsWindow", () => {
  it("raises an early from to the archive start and lowers a late to to today", () => {
    expect(clampStatsWindow("2026-01-01", "2027-06-01", "2027-01-20")).toEqual({
      from: "2026-12-10",
      to: "2027-01-20",
    });
    expect(clampStatsWindow("2026-12-12", "2026-12-13", "2027-01-20")).toEqual({
      from: "2026-12-12",
      to: "2026-12-13",
    });
  });
});

describe("stopsQuery", () => {
  it("defaults, bounds and refuses junk rather than guessing", () => {
    expect(stopsQuery.parse({})).toEqual({ limit: 200, offset: 0 });
    expect(stopsQuery.parse({ limit: "50", offset: "100" })).toEqual({ limit: 50, offset: 100 });
    expect(stopsQuery.safeParse({ limit: "5000" }).success).toBe(false);
    expect(stopsQuery.safeParse({ limit: "abc" }).success).toBe(false);
    expect(stopsQuery.safeParse({ offset: "-1" }).success).toBe(false);
  });
});

describe("aggregateQuery", () => {
  it("takes one real service date or none", () => {
    expect(aggregateQuery.parse({})).toEqual({});
    expect(aggregateQuery.parse({ date: "2026-09-20" })).toEqual({ date: "2026-09-20" });
    expect(aggregateQuery.safeParse({ date: "2026-02-31" }).success).toBe(false);
    expect(aggregateQuery.safeParse({ date: "yesterday" }).success).toBe(false);
  });
});

describe("queryIssues", () => {
  it("keeps each issue's field and message and nothing else", () => {
    const parsed = topRoutesQuery.safeParse({ limit: "abc", mode: "TRAM" });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const issues = queryIssues(parsed.error.issues);
    expect(issues.map((i) => i.path).sort()).toEqual(["limit", "mode"]);
    for (const issue of issues) {
      expect(Object.keys(issue).sort()).toEqual(["message", "path"]);
      expect(typeof issue.message).toBe("string");
    }
  });
});

describe("isPathId", () => {
  it("accepts route and stop ids as AT writes them", () => {
    for (const id of ["NX1", "WEST-201", "133-202409", "1234-a1b2c3", "a.b:c_d"]) {
      expect(isPathId(id)).toBe(true);
    }
    expect(isPathId("x".repeat(64))).toBe(true);
  });

  it("rejects empty, overlong and punctuated ids", () => {
    for (const id of ["", "x".repeat(65), "a b", "a/b", "<script>", "a%2Fb", "ab\n"]) {
      expect(isPathId(id)).toBe(false);
    }
  });
});
