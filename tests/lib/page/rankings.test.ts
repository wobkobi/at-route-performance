// tests/lib/page/rankings.test.ts
// The rankings windows are clamped to the archive floor while their labels keep
// naming the calendar period, so a partial first week reads as the week it is.
import { resolvePrevRange, resolveRange } from "@/lib/page/rankings";
import { DATA_START_DAY, rangeIsEmpty } from "@/lib/time/data-start";
import { nzServiceDayRange } from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

const anchor = new Date("2027-01-06T00:00:00Z");
const floor = nzServiceDayRange(DATA_START_DAY).start;

describe("resolveRange", () => {
  it("raises the first week to the floor but still labels the whole week", () => {
    const { range, label } = resolveRange("week", "2026-12-21", anchor);
    expect(range.start.toISOString()).toBe(floor.toISOString());
    expect(label).toBe("21 to 27 Dec");
  });
  it("raises the first month to the floor and labels the month", () => {
    const { range, label } = resolveRange("month", "2026-12", anchor);
    expect(range.start.toISOString()).toBe(floor.toISOString());
    expect(label).toBe("December 2026");
  });
  it("leaves a window that already starts after the floor alone", () => {
    const { range } = resolveRange("week", "2026-12-28", anchor);
    // Mon 28 Dec 2026 04:00 NZDT, the week's first service day.
    expect(range.start.toISOString()).toBe("2026-12-27T15:00:00.000Z");
  });
});

describe("resolvePrevRange", () => {
  it("reports the week before the first week as an empty window", () => {
    expect(rangeIsEmpty(resolvePrevRange("week", "2026-12-21", anchor))).toBe(true);
  });
  it("skips a previous week the archive floor cuts short", () => {
    // 21 to 27 Dec holds only four archived days against the next week's seven.
    expect(rangeIsEmpty(resolvePrevRange("week", "2026-12-28", anchor))).toBe(true);
    expect(rangeIsEmpty(resolvePrevRange("week", "2027-01-04", anchor))).toBe(false);
  });
  it("skips a rolling week whose previous seven days predate the archive", () => {
    // The rolling week to 2 Jan compares against the seven days to 26 Dec.
    const early = new Date("2027-01-02T00:00:00Z");
    expect(rangeIsEmpty(resolvePrevRange("week", undefined, early))).toBe(true);
    expect(rangeIsEmpty(resolvePrevRange("week", undefined, anchor))).toBe(false);
  });
  it("reports the month before the first month as an empty window", () => {
    expect(rangeIsEmpty(resolvePrevRange("month", "2026-12", anchor))).toBe(true);
  });
  it("skips the first partial month as a base, but not a short full month", () => {
    expect(rangeIsEmpty(resolvePrevRange("month", "2027-01", anchor))).toBe(true);
    // February has fewer days than March but none of them predate the archive.
    expect(rangeIsEmpty(resolvePrevRange("month", "2027-03", anchor))).toBe(false);
  });
});
