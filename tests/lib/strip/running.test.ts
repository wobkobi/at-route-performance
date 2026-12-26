import { buildStrip } from "@/lib/strip/route-strip";
import { runningDirections, type TripEnds } from "@/lib/strip/running";
import type { StopSplitRow } from "@/lib/strip/stop-split";
import type { RouteVariant } from "@/types/api";
import { describe, expect, it } from "vitest";

// S-C in miniature: Pukekohe and Manukau runs that join at Puhinui for Newmarket, and back.
/**
 * A variant named for its shape: `-out` runs direction 0, `-back` direction 1.
 * @param shapeId - Shape id.
 * @param stopIds - Its stops in order.
 * @returns The variant.
 */
const v = (shapeId: string, stopIds: string[]): RouteVariant => ({
  headsign: shapeId,
  directionId: shapeId.endsWith("out") ? 0 : 1,
  tripCount: 10,
  stopIds,
  shapeId,
});
const directions = {
  0: { variants: [v("puk-out", ["puk", "puh", "new"]), v("man-out", ["man", "puh", "new"])] },
  1: { variants: [v("puk-back", ["new", "puh", "puk"]), v("man-back", ["new", "puh", "man"])] },
};
const strip = buildStrip({ directions, names: new Map(), coords: new Map() });
/**
 * Three arrivals at a stop.
 * @param stop - Stop id.
 * @param dir - Direction id.
 * @param shape - Shape id.
 * @returns The row.
 */
const row = (stop: string, dir: number | null, shape: string | null): StopSplitRow => ({
  stop_id: stop,
  direction_id: dir,
  shape_id: shape,
  headsign: null,
  events: 3,
  dev_sum: 30,
  on_time: 3,
});
/**
 * The shapes left to draw for a day.
 * @param rows - The day's arrivals.
 * @param due - The day's timetabled trips.
 * @returns Shape ids, direction 0 first.
 */
const run = (rows: StopSplitRow[], due: TripEnds[] | null): string[] =>
  Object.values(
    runningDirections({
      directions,
      strip,
      rows,
      directionIdAliases: new Map(),
      rawToCanon: new Map([["new-2", "new"]]),
      due,
    }),
  ).flatMap((d) => d.variants.map((x) => x.shapeId ?? ""));
const all = ["puk-out", "man-out", "puk-back", "man-back"];

describe("runningDirections", () => {
  it("drops a version with no arrivals and none due, both ways", () => {
    expect(run([row("puh", 0, "puk-out")], [])).toEqual(["puk-out", "puk-back"]);
  });

  it("keeps a version still due today, matched through its platforms", () => {
    expect(run([row("puh", 0, "puk-out")], [["man", "new-2"]])).toEqual(all);
  });

  it("keeps everything before any arrival, or with no timetable to go by", () => {
    expect(run([], [])).toEqual(all);
    expect(run([row("puh", 0, "puk-out")], null)).toEqual(all);
  });

  it("keeps everything when a run with no direction called at a dropped version's stop", () => {
    expect(run([row("puh", 0, "man-out"), row("puk", null, null)], [])).toEqual(all);
  });
});
