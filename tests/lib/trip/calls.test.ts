// tests/lib/trip/calls.test.ts
import { nzServiceDayRange, serviceDayClockInstant } from "@/lib/time/service-day";
import { callIndexOf, mapDots } from "@/lib/trip/calls";
import { describe, expect, it } from "vitest";

const DAY = nzServiceDayRange("2026-12-27").start;

/**
 * A reading at a stop, due at a GTFS clock time on the test day.
 * @param id - Stop id.
 * @param h - Hour, past 23 after midnight.
 * @param m - Minute.
 * @returns The reading.
 */
function reading(id: string, h: number, m: number): { stop_id: string; scheduled_at: string } {
  return {
    stop_id: id,
    scheduled_at: serviceDayClockInstant(DAY, h * 3600 + m * 60).toISOString(),
  };
}

const LOOP = [
  { stop_id: "A", departure_time: "24:30:00" },
  { stop_id: "B", departure_time: "24:38:00" },
  { stop_id: "C", departure_time: "24:51:00" },
  { stop_id: "B", departure_time: "25:08:00" },
  { stop_id: "A", departure_time: "25:16:00" },
];

describe("callIndexOf", () => {
  it("tells a loop's departure from its last stop, past midnight", () => {
    const at = callIndexOf(LOOP, DAY);
    expect(at(reading("A", 24, 30))).toBe(0);
    expect(at(reading("A", 25, 16))).toBe(4);
    expect(at(reading("B", 24, 38))).toBe(1);
    expect(at(reading("B", 25, 9))).toBe(3);
  });

  it("matches a stop called at once whatever the time", () => {
    expect(callIndexOf(LOOP, DAY)(reading("C", 27, 0))).toBe(2);
    expect(callIndexOf(LOOP, null)(reading("C", 27, 0))).toBe(2);
  });

  it("gives null for a stop off the timetable", () => {
    expect(callIndexOf(LOOP, DAY)(reading("X", 24, 40))).toBeNull();
  });

  it("falls back to the first call without times or a day", () => {
    const untimed = LOOP.map((s) => ({ ...s, departure_time: null }));
    expect(callIndexOf(untimed, DAY)(reading("A", 25, 16))).toBe(0);
    expect(callIndexOf(LOOP, null)(reading("A", 25, 16))).toBe(0);
  });
});

describe("mapDots", () => {
  /**
   * A line stop as the map reads it.
   * @param id - Stop id.
   * @param dev - Recorded deviation, or null for none.
   * @returns The stop.
   */
  const stop = (id: string, dev: number | null): Parameters<typeof mapDots>[0][number] => ({
    stop_id: id,
    name: id,
    lat: 0,
    lon: 0,
    recorded: dev === null ? null : { deviation_sec: dev },
  });

  it("keeps a recorded first call when the last is still to come", () => {
    expect(mapDots([stop("A", 98), stop("B", 5), stop("A", null)])).toMatchObject([
      { stop_id: "A", avg_delay_sec: 98 },
      { stop_id: "B", avg_delay_sec: 5 },
    ]);
  });

  it("takes the latest recorded call, and stays neutral with none", () => {
    expect(mapDots([stop("A", 98), stop("B", null), stop("A", -20)])).toMatchObject([
      { stop_id: "A", avg_delay_sec: -20 },
      { stop_id: "B", avg_delay_sec: null },
    ]);
  });
});
