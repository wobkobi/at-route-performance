// The nearby stops drawn around a stop on its own page.
import { MAX_NEARBY, type StopPoint, figuresOf, nearestStops } from "@/lib/stop/surroundings";
import { describe, expect, it } from "vitest";

const HERE = [-37, 174.9] as const;

/**
 * A stop a number of metres north of {@link HERE}.
 * @param id - The stop's id, also its name.
 * @param metres - How far north.
 * @param parts - Fields to add or replace.
 * @returns The stop.
 */
function north(id: string, metres: number, parts: Partial<StopPoint> = {}): StopPoint {
  return { id, name: id, lat: HERE[0] + metres / 111_320, lon: HERE[1], ...parts };
}

describe("nearestStops", () => {
  it("lists stops nearest first, without the page's own or far ones", () => {
    const stops = [north("far", 700), north("b", 300), north("own", 0), north("a", 90)];
    expect(nearestStops(stops, HERE, new Set(["own"])).map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("stops at the limit", () => {
    const stops = Array.from({ length: 40 }, (_, i) => north(`s${i}`, i * 10));
    expect(nearestStops(stops, HERE, new Set())).toHaveLength(MAX_NEARBY);
  });

  it("merges another station's platforms into one stop", () => {
    const stops = [
      north("p1", 100, { parentStation: "X", name: "Puhinui 1", platformCode: "1" }),
      north("p2", 120, { parentStation: "X", name: "Puhinui 2", platformCode: "2" }),
    ];
    expect(nearestStops(stops, HERE, new Set())).toMatchObject([
      { id: "station:X", stopIds: ["p1", "p2"] },
    ]);
  });

  it("leaves out the other platforms of the page's own station", () => {
    const stops = [
      north("p1", 0, { parentStation: "X" }),
      north("p2", 20, { parentStation: "X" }),
      north("other", 50),
    ];
    expect(nearestStops(stops, HERE, new Set(["p1"])).map((s) => s.id)).toEqual(["other"]);
  });
});

describe("figuresOf", () => {
  const tallies = [
    { stopId: "p1", events: 3, delaySum: 300, absSum: 300, onTime: 3 },
    { stopId: "p2", events: 1, delaySum: -100, absSum: 100, onTime: 0 },
    { stopId: "x", events: 9, delaySum: 9000, absSum: 9000, onTime: 0 },
  ];

  it("weighs a station's platforms by their arrivals", () => {
    expect(figuresOf(tallies, ["p1", "p2"])).toEqual({
      events: 4,
      avg_delay_sec: 50,
      avg_abs_delay_sec: 100,
      on_time_pct: 75,
    });
  });

  it("gives null where nothing was recorded", () => {
    expect(figuresOf(tallies, ["none"])).toBeNull();
  });
});
