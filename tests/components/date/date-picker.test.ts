// tests/components/date/date-picker.test.ts
// Unit tests for the calendar's keyboard steps (APG date picker keys).
import { stepCursor } from "@/components/date/DatePicker";
import { describe, expect, it } from "vitest";

const BOUNDS = { minDay: "2026-09-10", maxDay: "2026-12-03" };

describe("stepCursor, day view", () => {
  it("moves a day with left and right, a week with up and down", () => {
    expect(stepCursor("day", "2026-10-15", "ArrowLeft", false, BOUNDS)).toBe("2026-10-14");
    expect(stepCursor("day", "2026-10-15", "ArrowRight", false, BOUNDS)).toBe("2026-10-16");
    expect(stepCursor("day", "2026-10-15", "ArrowUp", false, BOUNDS)).toBe("2026-10-08");
    expect(stepCursor("day", "2026-10-15", "ArrowDown", false, BOUNDS)).toBe("2026-10-22");
  });

  it("goes to the row's Monday and Sunday with Home and End", () => {
    // 15 October 2026 is a Thursday.
    expect(stepCursor("day", "2026-10-15", "Home", false, BOUNDS)).toBe("2026-10-12");
    expect(stepCursor("day", "2026-10-15", "End", false, BOUNDS)).toBe("2026-10-18");
  });

  it("pages a month, holding the day to the month's end", () => {
    expect(stepCursor("day", "2026-10-31", "PageDown", false, BOUNDS)).toBe("2026-11-30");
    expect(stepCursor("day", "2026-10-15", "PageUp", false, BOUNDS)).toBe("2026-09-15");
  });

  it("holds every move inside the openable range", () => {
    expect(stepCursor("day", "2026-09-12", "ArrowUp", false, BOUNDS)).toBe("2026-09-10");
    expect(stepCursor("day", "2026-11-20", "PageDown", true, BOUNDS)).toBe("2026-12-03");
  });

  it("ignores keys the grid does not use", () => {
    expect(stepCursor("day", "2026-10-15", "Enter", false, BOUNDS)).toBeNull();
  });
});

describe("stepCursor, week view", () => {
  it("moves a row at a time, landing on Mondays", () => {
    expect(stepCursor("week", "2026-10-12", "ArrowDown", false, BOUNDS)).toBe("2026-10-19");
    expect(stepCursor("week", "2026-10-12", "PageDown", false, BOUNDS)).toBe("2026-11-09");
    expect(stepCursor("week", "2026-10-12", "ArrowLeft", false, BOUNDS)).toBeNull();
  });

  it("keeps a first week the archive starts part-way through", () => {
    // The week of 7 September holds the first openable day, 10 September.
    expect(stepCursor("week", "2026-09-14", "ArrowUp", false, BOUNDS)).toBe("2026-09-07");
    expect(stepCursor("week", "2026-09-07", "ArrowUp", false, BOUNDS)).toBe("2026-09-07");
  });
});

describe("stepCursor, month view", () => {
  const WIDE = { minDay: "2025-03-01", maxDay: "2026-12-03" };

  it("moves along a grid three wide, a year a page", () => {
    expect(stepCursor("month", "2026-05", "ArrowRight", false, WIDE)).toBe("2026-06");
    expect(stepCursor("month", "2026-05", "ArrowDown", false, WIDE)).toBe("2026-08");
    expect(stepCursor("month", "2026-05", "PageUp", false, WIDE)).toBe("2025-05");
    expect(stepCursor("month", "2026-05", "Home", false, WIDE)).toBe("2026-01");
  });

  it("holds the move inside the openable months", () => {
    expect(stepCursor("month", "2026-05", "End", false, WIDE)).toBe("2026-12");
    expect(stepCursor("month", "2025-05", "PageUp", false, WIDE)).toBe("2025-03");
  });
});
