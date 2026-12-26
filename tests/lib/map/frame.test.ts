// tests/lib/map/frame.test.ts
// The live map's opening frame: the city core, not every outlying vehicle.
import { coreBounds, tripFrameExtras } from "@/lib/map/frame";
import { describe, expect, it } from "vitest";

describe("coreBounds", () => {
  it("drops a far-flung point once there are enough to call it an outlier", () => {
    const city = Array.from(
      { length: 99 },
      (_, i) => [-36.85 - i * 0.001, 174.76 + i * 0.001] as const,
    );
    const wellsford = [-36.29, 174.52] as const;
    const box = coreBounds([...city, wellsford])!;
    expect(box[1][0]).toBeLessThan(-36.8);
    expect(box[0][1]).toBeGreaterThan(174.7);
  });

  it("keeps every point when there are only a few", () => {
    expect(
      coreBounds([
        [-36.85, 174.76],
        [-36.29, 174.52],
      ]),
    ).toEqual([
      [-36.85, 174.52],
      [-36.29, 174.76],
    ]);
  });

  it("returns null with nothing to frame", () => {
    expect(coreBounds([])).toBeNull();
  });
});

describe("tripFrameExtras", () => {
  // Westmere to Francis Street, the stretch a 105 left on 26 December 2026.
  const line = [
    [-36.8535, 174.7205],
    [-36.861, 174.7285],
  ] as const;

  it("takes in every off-route reading", () => {
    const readings = [
      { lat: -36.8602, lon: 174.7127 },
      { lat: -36.8642, lon: 174.7098 },
    ];
    expect(tripFrameExtras(readings, null, [line])).toEqual([
      [-36.8602, 174.7127],
      [-36.8642, 174.7098],
    ]);
  });

  it("takes in a vehicle that has left its route", () => {
    const bus = { lat: -36.8642, lon: 174.7098 };
    expect(tripFrameExtras([], bus, [line])).toEqual([[-36.8642, 174.7098]]);
  });

  it("leaves out a vehicle far from the route, such as one at a depot", () => {
    expect(tripFrameExtras([], { lat: -36.99, lon: 174.88 }, [line])).toEqual([]);
  });

  it("leaves out the vehicle when there is no line to measure it against", () => {
    expect(tripFrameExtras([], { lat: -36.86, lon: 174.71 }, [])).toEqual([]);
  });
});
