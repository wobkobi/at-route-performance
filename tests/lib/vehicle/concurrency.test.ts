// tests/lib/vehicle/concurrency.test.ts
// Unit tests for the day's vehicle activity: distinct counts and vehicles out at once.
import type { Mode } from "@/lib/mode";
import { summariseDay, type TripSpan } from "@/lib/vehicle/concurrency";
import { describe, expect, it } from "vitest";

const DAY = 24 * 60;
const modes = new Map<string, Mode>([
  ["70-201", "BUS"],
  ["70-202", "BUS"],
  ["NX1-201", "BUS"],
  ["STH-201", "TRAIN"],
  ["DEV-201", "FERRY"],
]);

/**
 * A trip by one vehicle.
 * @param v - Vehicle id.
 * @param t - Trip id.
 * @param s - First minute.
 * @param e - Last minute.
 * @param r - Route id.
 * @returns The span.
 */
const trip = (v: string, t: string, s: number, e: number, r = "70-201"): TripSpan => ({
  v,
  t,
  r,
  s,
  e,
});

describe("summariseDay", () => {
  it("gives zeros and no peak for a day with no trips", () => {
    const day = summariseDay([], modes, DAY);
    expect(day).toMatchObject({ vehicles: 0, trips: 0, peak: null, modes: [], routes: [] });
    expect(day.hours).toEqual(Array(24).fill(0));
  });

  it("counts a vehicle once while its own trips overlap or touch", () => {
    const day = summariseDay(
      [trip("1", "a", 0, 40), trip("1", "b", 30, 60), trip("1", "c", 60, 90)],
      modes,
      DAY,
    );
    expect(day).toMatchObject({ vehicles: 1, trips: 3, peak: { count: 1, minute: 0 } });
  });

  it("does not count a vehicle while it waits between trips", () => {
    const day = summariseDay(
      [trip("1", "a", 0, 10), trip("1", "b", 130, 140), trip("2", "c", 60, 70)],
      modes,
      DAY,
    );
    expect(day.hours.slice(0, 4)).toEqual([1, 1, 1, 0]);
    expect(day.peak?.count).toBe(1);
  });

  it("keeps the first of two equal peaks", () => {
    const day = summariseDay(
      [
        trip("1", "a", 10, 20),
        trip("2", "b", 15, 25),
        trip("1", "c", 100, 110),
        trip("2", "d", 100, 110),
      ],
      modes,
      DAY,
    );
    expect(day.peak).toEqual({ count: 2, minute: 15 });
  });

  it("counts a vehicle in every hour its trip runs through", () => {
    const day = summariseDay([trip("1", "a", 50, 185)], modes, DAY);
    expect(day.hours.slice(0, 5)).toEqual([1, 1, 1, 1, 0]);
  });

  it("keeps a running count of the vehicles seen, each from its first trip", () => {
    const day = summariseDay(
      [
        trip("1", "a", 40, 50),
        trip("1", "b", 5, 10),
        trip("2", "c", 20, 25),
        trip("3", "d", DAY + 9, DAY + 20),
      ],
      modes,
      DAY,
    );
    expect(day.seen).toHaveLength(96);
    expect(day.seen.slice(0, 3)).toEqual([1, 2, 2]);
    expect(day.seen.at(-1)).toBe(day.vehicles);
  });

  it("counts a trip recorded at a single stop", () => {
    expect(summariseDay([trip("1", "a", 5, 5)], modes, DAY).peak).toEqual({ count: 1, minute: 5 });
  });

  it("counts ferries as vehicles and trips but never as out at once", () => {
    const day = summariseDay([trip("1", "a", 0, 10), trip("8", "f", 5, 5, "DEV-201")], modes, DAY);
    expect(day).toMatchObject({ vehicles: 2, trips: 2, peak: { count: 1, minute: 0 } });
    expect(day.hours[0]).toBe(1);
    expect(day.modes.find((m) => m.mode === "FERRY")).toMatchObject({ vehicles: 1, peak: null });
  });

  it("has no peak for a day of ferries alone", () => {
    const day = summariseDay([trip("8", "f", 5, 60, "DEV-201")], modes, DAY);
    expect(day).toMatchObject({ vehicles: 1, peak: null });
  });

  it("cuts a trip off at the end of the day", () => {
    const day = summariseDay([trip("1", "a", DAY - 5, DAY + 30)], modes, DAY);
    expect(day.hours).toHaveLength(24);
    expect(day.hours.at(-1)).toBe(1);
  });

  it.each([23, 25])("has %i hours on a daylight saving day", (hours) => {
    const day = summariseDay([trip("1", "a", hours * 60 - 1, hours * 60 - 1)], modes, hours * 60);
    expect(day.hours).toHaveLength(hours);
    expect(day.hours.at(-1)).toBe(1);
  });

  it("folds a route's versions together and ranks routes by vehicles", () => {
    const day = summariseDay(
      [
        trip("9", "x", 0, 5, "NX1-201"),
        trip("1", "a", 0, 5, "70-201"),
        trip("2", "b", 0, 5, "70-202"),
      ],
      modes,
      DAY,
    );
    expect(day.routes.map((r) => [r.slug, r.vehicles, r.trips])).toEqual([
      ["70", 2, 2],
      ["NX1", 1, 1],
    ]);
  });

  it("splits by mode, leaves out unknown routes and counts a handed-over trip once", () => {
    const day = summariseDay(
      [
        trip("1", "a", 0, 5),
        trip("2", "a", 6, 9),
        trip("5", "s", 0, 5, "STH-201"),
        trip("7", "g", 0, 5, "GONE"),
      ],
      modes,
      DAY,
    );
    expect(day).toMatchObject({ vehicles: 3, trips: 2 });
    expect(day.modes).toEqual([
      { mode: "BUS", vehicles: 2, trips: 1, peak: { count: 1, minute: 0 } },
      { mode: "TRAIN", vehicles: 1, trips: 1, peak: { count: 1, minute: 0 } },
    ]);
  });
});
