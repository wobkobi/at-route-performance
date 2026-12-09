// tests/lib/time/data-start.test.ts
// The archive floor: clamping a service date to it in both directions, and
// clamping a window without losing its first service day.
import {
  clampRangeToDataStart,
  clampServiceDate,
  DATA_START_DAY,
  DATA_START_LABEL,
  DATA_START_SHORT,
  dataStartDate,
  isBeforeDataStart,
  isEarlyArchive,
  rangeIsEmpty,
} from "@/lib/time/data-start";
import {
  nzServiceDayRange,
  nzServiceDayString,
  nzWeekRange,
  parseYmd,
  serviceDatesInRange,
} from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

describe("clampServiceDate", () => {
  it("raises anything before the archive to its first day", () => {
    expect(clampServiceDate("2026-12-07")).toBe(DATA_START_DAY);
    expect(clampServiceDate("2020-01-01")).toBe(DATA_START_DAY);
  });
  it("lowers anything past today onto today, and leaves the middle alone", () => {
    expect(clampServiceDate("2027-01-01", "2026-12-17")).toBe("2026-12-17");
    expect(clampServiceDate("2026-12-12", "2026-12-17")).toBe("2026-12-12");
    expect(clampServiceDate("2026-12-17", "2026-12-17")).toBe("2026-12-17");
  });
  it("names the days on either side of the floor", () => {
    expect(isBeforeDataStart("2026-12-09")).toBe(true);
    expect(isBeforeDataStart(DATA_START_DAY)).toBe(false);
  });
});

describe("clampRangeToDataStart", () => {
  it("raises the first week's start to exactly the floor's own start", () => {
    const clamped = clampRangeToDataStart(nzWeekRange("2026-12-07"));
    expect(clamped.start.toISOString()).toBe(nzServiceDayRange(DATA_START_DAY).start.toISOString());
    // The exact match is load-bearing: one millisecond later and
    // serviceDatesInRange drops 10 December.
    expect(serviceDatesInRange(clamped)[0]).toBe(DATA_START_DAY);
  });
  it("leaves a week that already starts after the floor untouched", () => {
    const week = nzWeekRange("2026-12-14");
    expect(clampRangeToDataStart(week)).toBe(week);
  });
  it("reports a window entirely before the floor as empty", () => {
    expect(rangeIsEmpty(clampRangeToDataStart(nzWeekRange("2026-11-30")))).toBe(true);
    expect(rangeIsEmpty(nzWeekRange("2026-12-14"))).toBe(false);
  });
});

describe("dataStartDate", () => {
  it("sits inside the first service day", () => {
    expect(nzServiceDayString(dataStartDate())).toBe(DATA_START_DAY);
  });
});

describe("DATA_START_LABEL", () => {
  it("names the same day as DATA_START_DAY", () => {
    const { y, mo, d } = parseYmd(DATA_START_DAY);
    expect(DATA_START_LABEL).toBe(`${d} ${MONTH_NAMES[mo - 1]} ${y}`);
  });
  it("has a short form that names the same day", () => {
    const { mo, d } = parseYmd(DATA_START_DAY);
    expect(DATA_START_SHORT).toBe(`${d} ${MONTH_NAMES[mo - 1]?.slice(0, 3)}`);
  });
});

describe("isEarlyArchive", () => {
  it("holds for a day before the archive and for its first week", () => {
    expect(isEarlyArchive(nzServiceDayRange("2026-12-09"))).toBe(true);
    expect(isEarlyArchive(nzServiceDayRange(DATA_START_DAY))).toBe(true);
    expect(isEarlyArchive(nzServiceDayRange("2026-12-16"))).toBe(true);
  });

  it("stops holding from the archive's eighth day", () => {
    expect(isEarlyArchive(nzServiceDayRange("2026-12-17"))).toBe(false);
    expect(isEarlyArchive(nzServiceDayRange("2027-03-01"))).toBe(false);
  });
});
