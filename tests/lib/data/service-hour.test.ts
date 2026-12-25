// tests/lib/data/service-hour.test.ts
// The hour buckets the stop boards and the stop page share, and their order.
import { serviceHourExpr } from "@/lib/data/service-hour";
import { byServiceHour, nzServiceDayRange } from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

describe("serviceHourExpr", () => {
  it("files a run's tail past the day's end under 3am, the last hour", () => {
    const range = nzServiceDayRange("2026-12-24");
    const { $cond } = serviceHourExpr(range) as { $cond: unknown[] };
    expect($cond[0]).toEqual({ $lt: [{ $toLong: "$scheduledAt" }, range.end.getTime()] });
    expect($cond[2]).toBe(3);
  });
});

describe("byServiceHour", () => {
  it("runs 4am to 3am", () => {
    expect([0, 3, 4, 14, 23].sort(byServiceHour)).toEqual([4, 14, 23, 0, 3]);
  });
});
