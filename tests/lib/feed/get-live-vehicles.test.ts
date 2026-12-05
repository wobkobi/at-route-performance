// tests/lib/feed/get-live-vehicles.test.ts
// Unit tests for getLiveFeed's stale-entry handling: the Data Cache serves an
// expired entry once before refreshing it, and a read that gets one must go to
// the feed itself rather than filter that entry down to nothing.
import type { LiveVehicle } from "@/lib/feed/vehicles";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cache = vi.hoisted(() => ({
  entry: { at: 0, list: [] as unknown[] },
  direct: vi.fn(),
}));

vi.mock("@/lib/mem-cache", () => ({
  /**
   * The Data Cache stand-in: whatever entry the test has set.
   * @returns A read that resolves the test's entry.
   */
  unstable_cache: () => () => Promise.resolve(cache.entry),
  /**
   * The in-process cache stand-in: the test's direct-read spy.
   * @returns The spy's result.
   */
  memCache: (): unknown => cache.direct(),
}));

const { getLiveFeed } = await import("@/lib/feed/vehicles");

/**
 * A live vehicle with only the fields the read path looks at set meaningfully.
 * @param vehicleId - The feed id.
 * @param seenAt - The position timestamp, epoch seconds, or null.
 * @returns The vehicle.
 */
function vehicle(vehicleId: string, seenAt: number | null): LiveVehicle {
  return {
    vehicleId,
    label: null,
    routeId: "NX1",
    tripId: "t",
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

/**
 * The current time in whole seconds.
 * @returns Epoch seconds.
 */
function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

describe("getLiveFeed", () => {
  beforeEach(() => {
    cache.direct.mockReset();
  });

  it("serves a fresh entry without reading the feed", async () => {
    cache.entry = { at: Date.now() - 30_000, list: [vehicle("a", nowSec() - 40)] };
    const feed = await getLiveFeed();
    expect(feed.vehicles.map((v) => v.vehicleId)).toEqual(["a"]);
    expect(cache.direct).not.toHaveBeenCalled();
  });

  it("reads the feed when the entry is old", async () => {
    cache.entry = { at: Date.now() - 20 * 60_000, list: [vehicle("old", nowSec() - 20 * 60)] };
    cache.direct.mockResolvedValue({ at: Date.now(), list: [vehicle("new", nowSec() - 20)] });
    const feed = await getLiveFeed();
    expect(feed.vehicles.map((v) => v.vehicleId)).toEqual(["new"]);
  });

  it("reads the feed when an old entry was cached empty", async () => {
    cache.entry = { at: Date.now() - 20 * 60_000, list: [] };
    cache.direct.mockResolvedValue({ at: Date.now(), list: [vehicle("new", nowSec() - 20)] });
    expect((await getLiveFeed()).vehicles).toHaveLength(1);
  });

  it("falls back to the old entry, aged, when the direct read fails", async () => {
    const stale = nowSec() - 20 * 60;
    cache.entry = { at: Date.now() - 20 * 60_000, list: [vehicle("old", stale)] };
    cache.direct.mockRejectedValue(new Error("AT vehicle locations 503"));
    const feed = await getLiveFeed();
    expect(feed.vehicles).toEqual([]);
    expect(feed.newestAt).toBe(stale);
  });
});
