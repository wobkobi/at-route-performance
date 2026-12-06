// tests/lib/run-level-expr.int.test.ts
// Proves MongoDB evaluates runLevelExpr to the same level runLevelFromBests
// picks in memory, split runs included. Runs a collectionless `$documents`
// pipeline, so it reads and writes no collection. Needs DATABASE_URL:
// `npm run test:int`.
import { prisma } from "@/lib/db";
import {
  GHOST_GAP_SEC,
  runLevelExpr,
  runLevelFromBests,
  unclassifiedRunLevelStages,
} from "@/lib/deviation";
import { afterAll, describe, expect, it } from "vitest";

/** Per-stop best readings, named for the failure message. */
const CASES: { name: string; bests: number[] }[] = [
  {
    name: "route 161 ghost majority",
    bests: [-6, 3338, -24, 3220, -90, 3271, -103, 3239, -139, 3201, 3476, 3481],
  },
  { name: "single early ghost", bests: [-3645, 20, 60, 90, 120, 156] },
  { name: "accumulating delay", bests: [0, 300, 600, 900, 1200, 1500] },
  { name: "uniformly late", bests: [4100, 4200, 4260, 4320] },
  { name: "uniformly early", bests: [-120, -110, -100] },
  { name: "just inside the gap", bests: [0, 10, GHOST_GAP_SEC + 10, GHOST_GAP_SEC + 20] },
  { name: "just past the gap", bests: [0, 10, GHOST_GAP_SEC + 11, GHOST_GAP_SEC + 20] },
  { name: "three-way split", bests: [-6000, -5900, 30, 40, 50, 6000, 6100, 6200, 6300] },
  { name: "tie for nearest", bests: [-1400, -1450, 1400, 1450] },
  { name: "single reading", bests: [42] },
];

describe("runLevelExpr on MongoDB", () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("picks the level runLevelFromBests picks", async () => {
    const res = (await prisma.$runCommandRaw({
      aggregate: 1,
      pipeline: [
        { $documents: CASES.map((c) => ({ name: c.name, bests: c.bests })) },
        { $project: { _id: 0, name: 1, level: runLevelExpr("$bests") } },
      ],
      cursor: {},
    })) as unknown as { cursor: { firstBatch: { name: string; level: number }[] } };

    const got = new Map(res.cursor.firstBatch.map((r) => [r.name, r.level]));
    for (const c of CASES) {
      expect(got.get(c.name), c.name).toBe(runLevelFromBests(c.bests));
    }
  });

  it("levels a run from its owner's bests, as the trip page does", async () => {
    const t = Date.UTC(2026, 11, 5, 23, 5);
    /**
     * One stop visit of a run, as ArrivalEvent stores it.
     * @param tripId - The run.
     * @param stopId - The stop.
     * @param vehicleId - The bus, or null.
     * @param schedMin - Scheduled, minutes after the run's start.
     * @param dev - Signed deviation, seconds.
     * @returns The row.
     */
    const row = (
      tripId: string,
      stopId: string,
      vehicleId: string | null,
      schedMin: number,
      dev: number,
    ): Record<string, unknown> => ({
      tripId,
      stopId,
      routeId: "R",
      serviceDate: "2026-12-06",
      vehicleId,
      deviationSec: dev,
      scheduledAt: { $date: new Date(t + schedMin * 60_000).toISOString() },
      actualAt: { $date: new Date(t + schedMin * 60_000 + dev * 1000).toISOString() },
    });
    const docs = [
      // Route 364's 12:05pm on 6 Dec 2026: the owner, a later bus, and a
      // bus an hour off whose readings chain to the owner's through it.
      row("364", "a", "22522", 0, 239),
      row("364", "b", "22522", 3, 245),
      row("364", "c", "22020", 3, 3149),
      row("364", "d", "22522", 7, 224),
      row("364", "e", "22522", 10, 153),
      row("364", "f", "22522", 13, 89),
      row("364", "g", "22522", 17, 60),
      row("364", "h", "22570", 25, 894),
      row("364", "i", "22570", 28, 860),
      row("364", "j", "22020", 31, 2992),
      // The same run with its departure dropped, as most boards read it.
      row("364nd", "b", "22522", 3, 245),
      row("364nd", "c", "22020", 3, 3149),
      row("364nd", "d", "22522", 7, 224),
      row("364nd", "g", "22522", 17, 60),
      row("364nd", "h", "22570", 25, 894),
      row("364nd", "j", "22020", 31, 2992),
      // A vehicle id that flips mid-run and back: one journey, all kept.
      row("flip", "a", "14303", 0, 844),
      row("flip", "b", "14020", 17, 1102),
      row("flip", "c", "14303", 30, 440),
      // Route 162's 11:42am with the real bus's departure dropped before the rule:
      // a bus an hour early comes first and must not own the run.
      row("162", "a", "44018", 4, -3571),
      row("162", "b", "47285", 5, 54),
      row("162", "c", "47285", 7, 19),
      row("162", "d", "44018", 9, -3548),
      row("162", "e", "47285", 10, -20),
      // No vehicles at all: the plain rule.
      row("plain", "a", null, 0, 20),
      row("plain", "b", null, 5, -3645),
      row("plain", "c", null, 9, 60),
    ];
    const res = (await prisma.$runCommandRaw({
      aggregate: 1,
      pipeline: [
        { $documents: docs },
        ...unclassifiedRunLevelStages(false),
        { $project: { _id: 0, tripId: 1, stopId: 1 } },
      ],
      cursor: {},
    } as never)) as unknown as { cursor: { firstBatch: { tripId: string; stopId: string }[] } };
    const kept = res.cursor.firstBatch.map((r) => `${r.tripId}:${r.stopId}`).sort();
    expect(kept).toEqual(
      [
        "162:b",
        "162:c",
        "162:e",
        "364nd:b",
        "364nd:d",
        "364nd:g",
        "364nd:h",
        "364:a",
        "364:b",
        "364:d",
        "364:e",
        "364:f",
        "364:g",
        "364:h",
        "364:i",
        "plain:a",
        "plain:c",
        "flip:a",
        "flip:b",
        "flip:c",
      ].sort(),
    );
  });
});
