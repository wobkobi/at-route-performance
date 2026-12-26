// tests/lib/map/road-hits.test.ts
// The routes a tap on the live map names.
import { roadHits, type RoadStretch } from "@/lib/map/road-hits";
import { describe, expect, it } from "vitest";

const reach = { tap: 9, lane: 4, drift: 5 };

/**
 * A level line across the screen.
 * @param slug - The route.
 * @param y - Its height on screen.
 * @param slot - Its lane.
 * @returns The stretch.
 */
function level(slug: string, y: number, slot = 0): RoadStretch {
  return {
    slug,
    slot,
    points: [
      { x: 0, y },
      { x: 200, y },
    ],
  };
}

describe("roadHits", () => {
  it("names every lane of the road from a tap on its far edge", () => {
    const road = [level("A", -8, 2), level("B", 0), level("C", 8, -2)];
    expect(roadHits(road, { x: 100, y: 14 }, reach)).toEqual(["C", "B", "A"]);
  });

  it("counts a route travelling the other way or drawn slightly off", () => {
    const back = { ...level("B", 12), points: [...level("B", 12).points].reverse() };
    expect(roadHits([level("A", 0), back], { x: 100, y: 0 }, reach)).toEqual(["A", "B"]);
  });

  it("leaves out a parallel road and a road crossing out of reach", () => {
    const crossing = {
      slug: "X",
      slot: 0,
      points: [
        { x: 112, y: -50 },
        { x: 112, y: 50 },
      ],
    };
    expect(roadHits([level("A", 0), level("P", 30), crossing], { x: 100, y: 0 }, reach)).toEqual([
      "A",
    ]);
  });

  it("names nothing when the tap reaches no line", () => {
    expect(roadHits([level("A", 0)], { x: 100, y: 12 }, reach)).toEqual([]);
  });
});
