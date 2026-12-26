// tests/lib/feed/vehicle-speed.test.ts
// Unit tests for the live speed's unit: AT's buses send km/h, its trains and
// ferries metres per second.
import { toLiveVehicles } from "@/lib/feed/vehicles";
import { describe, expect, it } from "vitest";

/**
 * The speed shown for one vehicle in the feed.
 * @param id - The feed's vehicle id.
 * @param label - The fleet label.
 * @param speed - The speed as the feed sends it.
 * @returns The speed in km/h, or null.
 */
function shown(id: string, label: string | undefined, speed?: number | string): number | null {
  const entity = [
    {
      vehicle: {
        trip: { trip_id: "t", route_id: "R-1" },
        position: { latitude: -36.85, longitude: 174.76, speed },
        vehicle: { id, label },
      },
    },
  ];
  return toLiveVehicles({ entity }, { entity: [] })[0]!.speedKmh;
}

describe("live vehicle speed", () => {
  it("shows a bus's speed as sent", () => {
    expect(shown("31560", "RT1560", 77)).toBe(77);
    expect(shown("14295", "NB4295", "33.9")).toBe(34);
  });

  it("treats a vehicle with no label as a bus", () => {
    expect(shown("14295", undefined, 50)).toBe(50);
  });

  it("converts a train from metres per second", () => {
    expect(shown("59131", "AMP        1131", 27)).toBe(97);
  });

  it("converts a ferry from metres per second", () => {
    expect(shown("512003229", "Clipper IV", 15.8)).toBe(57);
  });

  it("shows nothing when the feed sends no speed", () => {
    expect(shown("14295", "NB4295")).toBeNull();
  });
});
