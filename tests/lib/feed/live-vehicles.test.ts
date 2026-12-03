// tests/lib/feed/live-vehicles.test.ts
// Unit tests for the live map's position-age filter, which runs on every read
// of the cached vehicle list so a stale cache entry cannot show old positions.
import type { LiveVehicle } from "@/lib/feed/vehicles";
import { currentPositions, POSITION_MAX_AGE_SEC } from "@/lib/map/live-staleness";
import { describe, expect, it } from "vitest";

const NOW_MS = Date.parse("2026-12-04T05:00:00.000Z");
const NOW_SEC = NOW_MS / 1000;

/**
 * A live vehicle with only the fields the filter reads set meaningfully.
 * @param vehicleId - The feed id.
 * @param seenAt - The position timestamp, epoch seconds, or null.
 * @returns The vehicle.
 */
function vehicle(vehicleId: string, seenAt: number | null): LiveVehicle {
  return {
    vehicleId,
    label: null,
    routeId: "NX1",
    tripId: null,
    lat: -36.85,
    lon: 174.76,
    delaySec: null,
    bearing: null,
    directionId: null,
    cars: null,
    plate: null,
    occupancy: null,
    speedKmh: null,
    odometerKm: null,
    seenAt,
  };
}

describe("currentPositions", () => {
  it("keeps recent positions and drops old ones, in order", () => {
    const list = [
      vehicle("a", NOW_SEC - 30),
      vehicle("b", NOW_SEC - POSITION_MAX_AGE_SEC - 1),
      vehicle("c", NOW_SEC - 5 * 60),
      vehicle("d", NOW_SEC - 6 * 3600),
    ];
    expect(currentPositions(list, NOW_MS).map((v) => v.vehicleId)).toEqual(["a", "c"]);
  });

  it("keeps a position exactly at the cutoff", () => {
    const list = [vehicle("edge", NOW_SEC - POSITION_MAX_AGE_SEC)];
    expect(currentPositions(list, NOW_MS)).toHaveLength(1);
  });

  it("keeps a vehicle with no position timestamp", () => {
    expect(currentPositions([vehicle("untimed", null)], NOW_MS)).toHaveLength(1);
  });

  it("keeps a position stamped a moment ahead of the clock", () => {
    expect(currentPositions([vehicle("ahead", NOW_SEC + 5)], NOW_MS)).toHaveLength(1);
  });

  it("empties a list frozen hours ago", () => {
    const frozen = [vehicle("x", NOW_SEC - 4 * 3600), vehicle("y", NOW_SEC - 4 * 3600 + 10)];
    expect(currentPositions(frozen, NOW_MS)).toEqual([]);
  });

  it("takes a custom window", () => {
    const list = [vehicle("a", NOW_SEC - 61), vehicle("b", NOW_SEC - 59)];
    expect(currentPositions(list, NOW_MS, 60).map((v) => v.vehicleId)).toEqual(["b"]);
  });
});
