// tests/lib/copy.test.ts
// The notes printed under an arrivals count.
import { missedStopsNote, smallSampleNote } from "@/lib/copy";
import { MIN_BOARD_EVENTS } from "@/lib/rankings";
import { describe, expect, it } from "vitest";

describe("missedStopsNote", () => {
  it("counts the stops cancelled trips missed, singular and plural", () => {
    expect(missedStopsNote(1)).toBe("+1 missed stop counted as waits");
    expect(missedStopsNote(1200)).toBe("+1,200 missed stops counted as waits");
  });

  it("says nothing when no stop was missed", () => {
    expect(missedStopsNote(0)).toBeNull();
    expect(missedStopsNote(undefined)).toBeNull();
  });
});

describe("smallSampleNote", () => {
  it("flags a count under the boards' bar", () => {
    expect(smallSampleNote(MIN_BOARD_EVENTS - 1)).toBe(
      `Small sample, under ${MIN_BOARD_EVENTS} arrivals`,
    );
  });

  it("says nothing at the bar or with no arrivals", () => {
    expect(smallSampleNote(MIN_BOARD_EVENTS)).toBeNull();
    expect(smallSampleNote(0)).toBeNull();
  });
});
