// tests/lib/page/rankings.test.ts
// The rankings windows are clamped to the archive floor while their labels keep
// naming the calendar period, so a partial first week reads as the week it is.
import { resolvePrevRange, resolveRange } from "@/lib/page/rankings";
import { DATA_START_DAY, rangeIsEmpty } from "@/lib/time/data-start";
import { nzServiceDayRange } from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

const anchor = new Date("2026-12-16T00:00:00Z");
const floor = nzServiceDayRange(DATA_START_DAY).start;

describe("resolveRange", () => {
  it("raises the first week to the floor but still labels the whole week", () => {
    const { range, label } = resolveRange("week", "2026-11-30", anchor);
    expect(range.start.toISOString()).toBe(floor.toISOString());
    expect(label).toBe("30 Nov to 6 Dec");
  });
  it("raises the first month to the floor and labels the month", () => {
    const { range, label } = resolveRange("month", "2026-12", anchor);
    expect(range.start.toISOString()).toBe(floor.toISOString());
    expect(label).toBe("December 2026");
  });
  it("leaves a window that already starts after the floor alone", () => {
    const { range } = resolveRange("week", "2026-12-07", anchor);
    // Mon 7 Dec 2026 04:00 NZDT, the week's first service day.
    expect(range.start.toISOString()).toBe("2026-12-06T15:00:00.000Z");
  });
});

describe("resolvePrevRange", () => {
  it("reports the week before the first week as an empty window", () => {
    expect(rangeIsEmpty(resolvePrevRange("week", "2026-12-07", anchor))).toBe(false);
    expect(rangeIsEmpty(resolvePrevRange("week", "2026-11-30", anchor))).toBe(true);
  });
  it("reports the month before the first month as an empty window", () => {
    expect(rangeIsEmpty(resolvePrevRange("month", "2026-12", anchor))).toBe(true);
  });
});
