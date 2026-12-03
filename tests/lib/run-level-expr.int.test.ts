// tests/lib/run-level-expr.int.test.ts
// Proves MongoDB evaluates runLevelExpr to the same level runLevelFromBests
// picks in memory, split runs included. Runs a collectionless `$documents`
// pipeline, so it reads and writes no collection. Needs DATABASE_URL:
// `npm run test:int`.
import { prisma } from "@/lib/db";
import { GHOST_GAP_SEC, runLevelExpr, runLevelFromBests } from "@/lib/deviation";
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
});
