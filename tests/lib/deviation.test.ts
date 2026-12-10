// tests/lib/deviation.test.ts
// Unit tests for ghost classification and the real-reading filters in deviation.ts.
import {
  type ArrivalWrite,
  arrivalWriteStages,
  GHOST_GAP_SEC,
  isGhostDeviation,
  isLastStopArrival,
  isOriginDeparture,
  isPrediction,
  NO_DELAY_SOURCE,
  ownedLevelBests,
  ownedLevelBestsExpr,
  realDeviationExprFor,
  realDeviationMatchFor,
  runAnchor,
  type RunBest,
  runDeviationLevel,
  runLevelExpr,
  runLevelFromBests,
  runOwner,
  runOwnerStages,
  scoredDeviation,
  scoreLastStopStage,
  type TripObservation,
  UNCLASSIFIED_LIMIT_SEC,
  unclassifiedRunLevelStages,
} from "@/lib/deviation";
import { nzServiceDayRange, serviceDayClockInstant } from "@/lib/time/service-day";
import { describe, expect, it } from "vitest";

/**
 * Build observations, one per place.
 * @param devs - Signed deviations, one per distinct place.
 * @returns Observations with generated place ids.
 */
function run(...devs: number[]): TripObservation[] {
  return devs.map((deviationSec, i) => ({ stationId: `s${i}`, deviationSec }));
}

describe("runDeviationLevel", () => {
  it("takes the median deviation across the run's places", () => {
    expect(runDeviationLevel(run(60, 120, 180))).toBe(120);
  });

  it("keeps each place's reading nearest its own schedule", () => {
    // A stop carrying both the real arrival and a ghost re-report contributes
    // only the real one, so the ghost cannot drag the level.
    const observations: TripObservation[] = [
      { stationId: "a", deviationSec: 120 },
      { stationId: "a", deviationSec: 3900 },
      { stationId: "b", deviationSec: 180 },
      { stationId: "c", deviationSec: 150 },
    ];
    expect(runDeviationLevel(observations)).toBe(150);
  });

  it("resists ghosts outnumbering real readings at a place", () => {
    const observations: TripObservation[] = [
      { stationId: "a", deviationSec: 3600 },
      { stationId: "a", deviationSec: 3700 },
      { stationId: "a", deviationSec: 60 },
      { stationId: "b", deviationSec: 90 },
      { stationId: "c", deviationSec: 120 },
    ];
    expect(runDeviationLevel(observations)).toBe(90);
  });

  it("returns null with nothing to go on", () => {
    expect(runDeviationLevel([])).toBeNull();
  });
});

describe("runLevelFromBests", () => {
  // Route 161, 1088-16103-36300-2-59d36ede on 3 Dec 2026: the same bus's next
  // cycle overwrote 7 of 12 stops, so the ghost side is the majority.
  const ROUTE_161 = [-6, 3338, -24, 3220, -90, 3271, -103, 3239, -139, 3201, 3476, 3481];

  it("takes the side nearest the schedule when a ghost cycle holds most stops", () => {
    const level = runLevelFromBests(ROUTE_161) as number;
    expect(level).toBe(-90);
    expect(ROUTE_161.filter((d) => !isGhostDeviation(d, level))).toEqual([
      -6, -24, -90, -103, -139,
    ]);
  });

  it("keeps the run when a single ghost sits a cycle early", () => {
    expect(runLevelFromBests([-3645, 20, 60, 90, 120, 156])).toBe(90);
  });

  it("is the plain upper median when nothing splits", () => {
    expect(runLevelFromBests([0, 300, 600, 900, 1200, 1500])).toBe(900);
    expect(runLevelFromBests([4100, 4200, 4260, 4320])).toBe(4260);
    expect(runLevelFromBests([55, 60, 62, 65, 70, 2765, 2766])).toBe(65);
  });

  it("splits only past the ghost gap, which is exclusive", () => {
    expect(runLevelFromBests([0, 10, GHOST_GAP_SEC + 10, GHOST_GAP_SEC + 20])).toBe(
      GHOST_GAP_SEC + 10,
    );
    expect(runLevelFromBests([0, 10, GHOST_GAP_SEC + 11, GHOST_GAP_SEC + 20])).toBe(10);
  });

  it("bounds the anchor's side on both sides of a three-way split", () => {
    expect(runLevelFromBests([-6000, -5900, 30, 40, 50, 6000, 6100, 6200, 6300])).toBe(40);
  });

  it("breaks a tie for nearest the schedule towards the lower reading", () => {
    expect(runLevelFromBests([-1400, -1450, 1400, 1450])).toBe(-1400);
  });

  it("returns null with nothing to go on", () => {
    expect(runLevelFromBests([])).toBeNull();
  });
});

describe("isGhostDeviation", () => {
  it("keeps a genuinely catastrophic delay - the run is late throughout", () => {
    // 70 minutes late at every stop: a magnitude cap would have deleted this,
    // which is exactly the evidence the site exists to show.
    const level = runDeviationLevel(run(4100, 4200, 4260, 4320)) as number;
    expect(level).not.toBeNull();
    for (const d of [4100, 4200, 4260, 4320]) {
      expect(isGhostDeviation(d, level)).toBe(false);
    }
  });

  it("flags a re-report sitting a vehicle cycle off the run", () => {
    const level = runDeviationLevel(run(60, 120, 180, 3900)) as number;
    expect(isGhostDeviation(3900, level)).toBe(true);
    expect(isGhostDeviation(120, level)).toBe(false);
  });

  it("treats an accumulating delay as real, not ghostly", () => {
    const devs = [0, 300, 600, 900, 1200, 1500];
    const level = runDeviationLevel(run(...devs)) as number;
    for (const d of devs) expect(isGhostDeviation(d, level)).toBe(false);
  });

  it("is exclusive at the gap boundary", () => {
    expect(isGhostDeviation(GHOST_GAP_SEC, 0)).toBe(false);
    expect(isGhostDeviation(GHOST_GAP_SEC + 1, 0)).toBe(true);
    expect(isGhostDeviation(-GHOST_GAP_SEC - 1, 0)).toBe(true);
  });
});

describe("real-reading filters", () => {
  it("keeps the magnitude guard on an unclassified window", () => {
    expect(realDeviationMatchFor(false)).toEqual({
      ghost: { $ne: true },
      source: { $ne: NO_DELAY_SOURCE },
      departure: { $ne: true },
      deviationSec: { $gte: -UNCLASSIFIED_LIMIT_SEC, $lte: UNCLASSIFIED_LIMIT_SEC },
    });
    expect(realDeviationExprFor(false)).toEqual({
      $and: [
        { $ne: ["$ghost", true] },
        { $ne: ["$source", NO_DELAY_SOURCE] },
        { $ne: ["$departure", true] },
        { $gte: ["$deviationSec", -UNCLASSIFIED_LIMIT_SEC] },
        { $lte: ["$deviationSec", UNCLASSIFIED_LIMIT_SEC] },
      ],
    });
  });

  it("drops the guard once the ghost pass has classified the window", () => {
    expect(realDeviationMatchFor(true)).toEqual({
      ghost: { $ne: true },
      source: { $ne: NO_DELAY_SOURCE },
      departure: { $ne: true },
    });
    expect(realDeviationExprFor(true)).toEqual({
      $and: [
        { $ne: ["$ghost", true] },
        { $ne: ["$source", NO_DELAY_SOURCE] },
        { $ne: ["$departure", true] },
      ],
    });
  });

  it("keeps first-stop departures only when asked", () => {
    expect(realDeviationMatchFor(true, { departures: true })).toEqual({
      ghost: { $ne: true },
      source: { $ne: NO_DELAY_SOURCE },
    });
  });
});

describe("isOriginDeparture", () => {
  const ends = { firstStopId: "a", lastStopId: "z" };
  const loop = { firstStopId: "a", lastStopId: "a" };
  const T = Date.UTC(2026, 11, 5, 20, 0, 0);

  it("marks a reading at the first stop and no other", () => {
    expect(isOriginDeparture("a", T + 5 * 60_000, ends, T, null)).toBe(true);
    expect(isOriginDeparture("b", T, ends, T, null)).toBe(false);
    expect(isOriginDeparture("a", T, undefined, T, null)).toBe(false);
  });

  it("on a loop, marks only the visit due at the trip's start", () => {
    expect(isOriginDeparture("a", T + 30_000, loop, T, null)).toBe(true);
    expect(isOriginDeparture("a", T + 45 * 60_000, loop, T, null)).toBe(false);
    expect(isOriginDeparture("a", T, loop, null, null)).toBe(false);
  });

  describe("with the later call's time", () => {
    const day = nzServiceDayRange("2026-12-07").start;
    const dayMs = day.getTime();
    /**
     * The instant of a GTFS time on the test's service day.
     * @param sec - GTFS seconds.
     * @returns Epoch ms.
     */
    const at = (sec: number): number => serviceDayClockInstant(day, sec).getTime();
    const start = at(7 * 3600);
    // A 984-style trip: leaves "a" at 07:00, comes back past it at 07:40, ends at "z".
    const back = { firstStopId: "a", lastStopId: "z", firstStopLaterSec: 7 * 3600 + 40 * 60 };

    it("marks the call at the start and not the one back past the first stop", () => {
      expect(isOriginDeparture("a", start, back, start, dayMs)).toBe(true);
      expect(isOriginDeparture("a", start + 5 * 60_000, back, start, dayMs)).toBe(true);
      expect(isOriginDeparture("a", at(7 * 3600 + 40 * 60), back, start, dayMs)).toBe(false);
      // Past the 07:20 midpoint, even a late departure counts as the later call.
      expect(isOriginDeparture("a", at(7 * 3600 + 21 * 60), back, start, dayMs)).toBe(false);
    });

    it("on a loop, marks the start and not the end", () => {
      const loopTimed = {
        ...loop,
        lastStopSec: 7 * 3600 + 45 * 60,
        firstStopLaterSec: 7 * 3600 + 45 * 60,
      };
      expect(isOriginDeparture("a", start + 2 * 60_000, loopTimed, start, dayMs)).toBe(true);
      expect(isOriginDeparture("a", at(7 * 3600 + 45 * 60), loopTimed, start, dayMs)).toBe(false);
    });

    it("places a post-midnight call on the run's own service day", () => {
      const late = { firstStopId: "a", lastStopId: "z", firstStopLaterSec: 24 * 3600 + 20 * 60 };
      const lateStart = at(23 * 3600 + 50 * 60);
      expect(isOriginDeparture("a", lateStart, late, lateStart, dayMs)).toBe(true);
      expect(isOriginDeparture("a", at(24 * 3600 + 20 * 60), late, lateStart, dayMs)).toBe(false);
    });

    it("falls back to the stop id when the trip start or service day is unknown", () => {
      const later = at(7 * 3600 + 40 * 60);
      expect(isOriginDeparture("a", later, back, null, dayMs)).toBe(true);
      expect(isOriginDeparture("a", later, back, start, null)).toBe(true);
    });
  });
});

describe("last-stop arrivals", () => {
  const ends = { firstStopId: "a", lastStopId: "z" };
  const loop = { firstStopId: "a", lastStopId: "a" };
  const T = Date.UTC(2026, 11, 6, 20, 0, 0);

  it("marks a reading at the last stop and no other", () => {
    expect(isLastStopArrival("z", T + 40 * 60_000, ends, T, null)).toBe(true);
    expect(isLastStopArrival("a", T, ends, T, null)).toBe(false);
    expect(isLastStopArrival("z", T, undefined, T, null)).toBe(false);
  });

  it("on a loop, marks only the visit at the end, not the departure", () => {
    expect(isLastStopArrival("a", T + 45 * 60_000, loop, T, null)).toBe(true);
    expect(isLastStopArrival("a", T + 30_000, loop, T, null)).toBe(false);
    expect(isLastStopArrival("a", T + 45 * 60_000, loop, null, null)).toBe(false);
  });

  describe("with the earlier call's time", () => {
    const day = nzServiceDayRange("2026-12-07").start;
    const dayMs = day.getTime();
    /**
     * The instant of a GTFS time on the test's service day.
     * @param sec - GTFS seconds.
     * @returns Epoch ms.
     */
    const at = (sec: number): number => serviceDayClockInstant(day, sec).getTime();
    // A 128-style trip: calls at Helensville at 07:40, loops out to Parakai, ends there at 07:56.
    const helensville = {
      firstStopId: "orewa",
      lastStopId: "helensville",
      lastStopSec: 7 * 3600 + 56 * 60,
      lastStopEarlierSec: 7 * 3600 + 40 * 60,
    };

    it("marks the final call and not the one partway through", () => {
      const start = at(7 * 3600);
      expect(
        isLastStopArrival("helensville", at(7 * 3600 + 56 * 60), helensville, start, dayMs),
      ).toBe(true);
      expect(
        isLastStopArrival("helensville", at(7 * 3600 + 40 * 60), helensville, start, dayMs),
      ).toBe(false);
      // The 07:48 midpoint splits them: an early final arrival still counts.
      expect(
        isLastStopArrival("helensville", at(7 * 3600 + 49 * 60), helensville, start, dayMs),
      ).toBe(true);
    });

    it("on a loop, marks the end even with the trip start unknown", () => {
      const loopTimed = { ...loop, lastStopSec: 7 * 3600 + 45 * 60, lastStopEarlierSec: 7 * 3600 };
      expect(isLastStopArrival("a", at(7 * 3600 + 45 * 60), loopTimed, null, dayMs)).toBe(true);
      expect(isLastStopArrival("a", at(7 * 3600), loopTimed, null, dayMs)).toBe(false);
    });

    it("falls back to the stop id when the service day or final time is unknown", () => {
      const midway = at(7 * 3600 + 40 * 60);
      expect(isLastStopArrival("helensville", midway, helensville, null, null)).toBe(true);
      const noFinal = { ...helensville, lastStopSec: undefined };
      expect(isLastStopArrival("helensville", midway, noFinal, null, dayMs)).toBe(true);
    });
  });

  it("scores an early arrival there as on time and a late one as stored", () => {
    // Route 384 into Drury Station on 7 Dec 2026, about 8 min early.
    expect(scoredDeviation(-498, true)).toBe(0);
    expect(scoredDeviation(420, true)).toBe(420);
    expect(scoredDeviation(-498, false)).toBe(-498);
    expect(scoredDeviation(-498, undefined)).toBe(-498);
    // Over 3 hours early is a misfiled reading; it stays raw for the guard to drop.
    expect(scoredDeviation(-4 * 60 * 60, true)).toBe(-4 * 60 * 60);
  });

  it("scores the same in a pipeline as in memory", () => {
    const cond = (scoreLastStopStage().$set as { deviationSec: { $cond: unknown[] } }).deviationSec
      .$cond;
    expect(cond).toEqual([
      {
        $and: [
          { $eq: ["$lastStop", true] },
          { $lt: ["$deviationSec", 0] },
          { $gte: ["$deviationSec", -3 * 60 * 60] },
        ],
      },
      0,
      "$deviationSec",
    ]);
  });
});

describe("arrivalWriteStages", () => {
  /**
   * One incoming reading, with the fields under test.
   * @param overrides - Fields the case changes.
   * @returns The incoming arrival values.
   */
  function write(overrides: Partial<ArrivalWrite> = {}): ArrivalWrite {
    return {
      routeId: "152-203",
      actualAtMs: Date.parse("2026-09-14T09:46:00.000Z"),
      deviationSec: 3646,
      vehicleId: "22097",
      source: "AT_GTFSRT",
      serviceDate: "2026-09-14",
      ...overrides,
    };
  }

  it("calls block reuse only for a different, named vehicle a cycle away", () => {
    const [, reuse] = arrivalWriteStages(write());
    expect(reuse).toEqual({
      $set: {
        _reuse: {
          $and: [
            { $not: ["$_stale"] },
            { $ne: [{ $type: "$vehicleId" }, "missing"] },
            { $ne: ["22097", null] },
            { $ne: ["$vehicleId", "22097"] },
            { $gt: [{ $abs: { $subtract: ["$deviationSec", 3646] } }, GHOST_GAP_SEC] },
          ],
        },
      },
    });
  });

  it("refuses a stale write, compares magnitudes only on a reuse, and takes the write otherwise", () => {
    const [, , take] = arrivalWriteStages(write());
    expect(take).toEqual({
      $set: {
        _take: {
          $cond: [
            "$_stale",
            false,
            { $cond: ["$_reuse", { $lt: [3646, { $abs: "$deviationSec" }] }, true] },
          ],
        },
      },
    });
  });

  it("guards every value field on the take and never removes a stored one", () => {
    const [, , , values] = arrivalWriteStages(write());
    expect(values).toEqual({
      $set: {
        routeId: { $cond: ["$_take", "152-203", "$routeId"] },
        actualAt: {
          $cond: ["$_take", { $toDate: Date.parse("2026-09-14T09:46:00.000Z") }, "$actualAt"],
        },
        deviationSec: { $cond: ["$_take", 3646, "$deviationSec"] },
        source: { $cond: ["$_take", "AT_GTFSRT", "$source"] },
        vehicleId: { $cond: ["$_take", "22097", "$vehicleId"] },
        cars: { $cond: ["$_take", "$cars", "$cars"] },
        serviceDate: { $cond: ["$_take", "2026-09-14", "$serviceDate"] },
        blockReuse: { $cond: ["$_reuse", true, "$blockReuse"] },
      },
    });
    // A $$REMOVE branch would erase a vehicle id the locations-feed join had
    // already supplied, which the blanket `$set` never did.
    expect(JSON.stringify(values)).not.toContain("REMOVE");
  });

  it("sets the visit's end flags whatever the take, and leaves them alone otherwise", () => {
    const [, , , marked] = arrivalWriteStages(write({ departure: true, lastStop: true }));
    expect(marked).toMatchObject({ $set: { departure: true, lastStop: true } });
    const [, , , plain] = arrivalWriteStages(write());
    expect(plain?.$set).not.toHaveProperty("lastStop");
  });

  it("falls back to the stored value for every field a poll omits", () => {
    const [, , , values] = arrivalWriteStages({
      routeId: "152-203",
      actualAtMs: 0,
      deviationSec: 60,
    });
    const set = (values as { $set: Record<string, unknown> }).$set;
    expect(set.source).toEqual({ $cond: ["$_take", "$source", "$source"] });
    expect(set.vehicleId).toEqual({ $cond: ["$_take", "$vehicleId", "$vehicleId"] });
    expect(set.serviceDate).toEqual({ $cond: ["$_take", "$serviceDate", "$serviceDate"] });
  });

  it("cannot call reuse when the incoming poll names no vehicle", () => {
    const [, reuse] = arrivalWriteStages(write({ vehicleId: undefined }));
    const and = (reuse as { $set: { _reuse: { $and: unknown[] } } }).$set._reuse.$and;
    // The third clause is `$ne: [vehicle, null]`, which is false for a nameless
    // poll, so the whole conjunction is false and the write is never refused.
    expect(and[2]).toEqual({ $ne: [null, null] });
  });

  it("treats an empty vehicle id, source or date as absent rather than a value", () => {
    const [, reuse, , values] = arrivalWriteStages(
      write({ vehicleId: "", source: "", serviceDate: "" }),
    );
    const and = (reuse as { $set: { _reuse: { $and: unknown[] } } }).$set._reuse.$and;
    // Read as a name, an empty id is a different vehicle, and would refuse an
    // ordinary revision as block reuse.
    expect(and[2]).toEqual({ $ne: [null, null] });
    const set = (values as { $set: Record<string, unknown> }).$set;
    expect(set.vehicleId).toEqual({ $cond: ["$_take", "$vehicleId", "$vehicleId"] });
    expect(set.source).toEqual({ $cond: ["$_take", "$source", "$source"] });
    expect(set.serviceDate).toEqual({ $cond: ["$_take", "$serviceDate", "$serviceDate"] });
  });

  it("leaves no working field on the document", () => {
    expect(arrivalWriteStages(write()).at(-1)).toEqual({ $unset: ["_stale", "_reuse", "_take"] });
  });

  it("never calls a write without a poll stamp stale, and leaves the stored stamp alone", () => {
    const [stale, , , values] = arrivalWriteStages(write());
    expect(stale).toEqual({ $set: { _stale: { $literal: false } } });
    expect((values as { $set: Record<string, unknown> }).$set).not.toHaveProperty("polledAt");
  });

  it("calls a write stale only against an older-than-stored poll stamp, and moves the stamp on a take", () => {
    const polledAtMs = Date.parse("2026-09-14T09:44:00.000Z");
    const [stale, , , values] = arrivalWriteStages(write({ polledAtMs }));
    // A row from before the stamp existed has no `polledAt`, so the type check
    // keeps it from comparing against null and refusing every write.
    expect(stale).toEqual({
      $set: {
        _stale: {
          $and: [
            { $eq: [{ $type: "$polledAt" }, "date"] },
            { $lt: [{ $toDate: polledAtMs }, "$polledAt"] },
          ],
        },
      },
    });
    expect((values as { $set: Record<string, unknown> }).$set.polledAt).toEqual({
      $cond: ["$_take", { $toDate: polledAtMs }, "$polledAt"],
    });
  });
});

describe("unclassifiedRunLevelStages", () => {
  it("adds nothing once the ghost pass has classified the window", () => {
    expect(unclassifiedRunLevelStages(true)).toEqual([]);
  });

  it("keys runs by trip and service day and keeps readings within the gap of the run level", () => {
    const stages = unclassifiedRunLevelStages(false);
    const text = JSON.stringify(stages);
    expect(text).toContain('{"trip":"$_id.trip","day":"$_id.day"}');
    // The shared level expression over the owner's bests, as runLevelFromBests
    // over ownedLevelBests applies in memory.
    for (const s of runOwnerStages("$bests")) expect(stages).toContainEqual(s);
    expect(stages).toContainEqual({
      $set: { level: runLevelExpr(ownedLevelBestsExpr("$bests")) },
    });
    expect(stages.at(-2)).toEqual({
      $match: {
        $expr: {
          $lte: [{ $abs: { $subtract: ["$readings.deviationSec", "$level"] } }, GHOST_GAP_SEC],
        },
      },
    });
    expect(stages.at(-1)).toEqual({ $replaceRoot: { newRoot: "$readings" } });
  });
});

describe("run owner", () => {
  /**
   * One place's best.
   * @param vehicleId - The bus, or null.
   * @param deviationSec - Signed deviation.
   * @returns The best.
   */
  const at = (vehicleId: string | null, deviationSec: number): RunBest => ({
    vehicleId,
    deviationSec,
  });
  // Route 364's 12:05pm on 6 Dec 2026, one best per stop in schedule order: the
  // real bus +1 to +4 min, a second +14 min after it, a third +52 min an hour
  // later. No neighbouring pair is a ghost gap apart.
  const RUN_364 = [
    at("22522", 239),
    at("22522", 245),
    at("22020", 3149),
    at("22522", 234),
    at("22522", 224),
    at("22020", 3203),
    at("22522", 153),
    at("22020", 3141),
    at("22522", 89),
    at("22522", 48),
    at("22522", 60),
    at("22020", 3057),
    at("22570", 894),
    at("22570", 860),
    at("22570", 833),
    at("22020", 2992),
    at("22020", 3443),
  ];

  it("takes the level from the owner's bests, so a chain of other buses cannot drag it", () => {
    // Every best at once chains into one side, with its median 14 min late.
    expect(runLevelFromBests(RUN_364.map((r) => r.deviationSec))).toBe(833);
    expect(runAnchor(RUN_364)).toEqual(at("22522", 48));
    // 22020 holds as many places, but none within the gap of the anchor.
    expect(runOwner(RUN_364)).toBe("22522");
    const level = runLevelFromBests(ownedLevelBests(RUN_364, "22522")) as number;
    expect(level).toBe(224);
    const kept = RUN_364.filter((r) => !isGhostDeviation(r.deviationSec, level));
    expect(new Set(kept.map((r) => r.vehicleId))).toEqual(new Set(["22522", "22570"]));
    // The same without the first-stop departure, as most boards read it.
    expect(runOwner(RUN_364.slice(1))).toBe("22522");
  });

  it("never goes to a bus an hour off, even holding the first stop", () => {
    // Route 162's 11:42am on 6 Dec 2026 without bus 47285's first-stop departure.
    const run = [at("44018", -3571), at("47285", 54), at("47285", 19), at("44018", -3548)];
    expect(runOwner(run)).toBe("47285");
  });

  it("goes to the bus holding most places, so a hand-over at the first stops keeps its level", () => {
    // One bus reads the first two stops, another runs the other five late.
    const run = [
      at("a", 23),
      at("a", 297),
      ...[1560, 1700, 1900, 2100, 2558].map((d) => at("b", d)),
    ];
    expect(runOwner(run)).toBe("b");
    expect(runLevelFromBests(ownedLevelBests(run, runOwner(run)))).toBe(1900);
  });

  it("breaks a tie on places for the anchor's bus, then the lowest id", () => {
    expect(runOwner([at("z", 10), at("y", 20), at("z", 30), at("y", 40)])).toBe("z");
    expect(runOwner([at(null, 5), at("z", 20), at("y", 30)])).toBe("y");
  });

  it("levels a run with no vehicles on every best, as before", () => {
    const bests = [at(null, -3645), at(null, 20), at(null, 60)];
    expect(runOwner(bests)).toBeNull();
    expect(ownedLevelBests(bests, null)).toEqual([-3645, 20, 60]);
    expect(runOwner([])).toBeNull();
  });

  it("anchors on the best nearest the schedule, the earlier side on a tie", () => {
    expect(runAnchor([at("a", 300), at("b", -90), at("c", 120)])?.vehicleId).toBe("b");
    expect(runAnchor([at("a", 90), at("b", -90)])?.vehicleId).toBe("b");
    expect(runAnchor([at("b", 90), at("a", 90)])?.vehicleId).toBe("a");
    expect(runAnchor([])).toBeNull();
  });
});

describe("isPrediction", () => {
  const poll = Date.parse("2026-12-03T07:00:00Z");
  /**
   * An instant in epoch seconds, as the feed times a stop.
   * @param iso - The instant.
   * @returns Its epoch seconds.
   */
  const sec = (iso: string): number => Date.parse(iso) / 1000;

  it("reads a stop timed ahead of the poll as a prediction", () => {
    // A train not yet left: its first stop at the timetabled minute, 20 min out.
    expect(isPrediction(sec("2026-12-03T07:20:00Z"), poll)).toBe(true);
  });

  it("keeps a stop already passed, and allows a minute of clock drift", () => {
    expect(isPrediction(sec("2026-12-03T06:58:30Z"), poll)).toBe(false);
    expect(isPrediction(sec("2026-12-03T07:00:45Z"), poll)).toBe(false);
    expect(isPrediction(sec("2026-12-03T07:01:30Z"), poll)).toBe(true);
  });

  it("reads a passed stop issued hours before its time as a prediction", () => {
    // The placeholder once its minute has passed with the train still standing.
    expect(isPrediction(sec("2026-12-03T06:59:00Z"), poll, sec("2026-12-02T17:40:00Z"))).toBe(true);
  });

  it("keeps a passed stop issued after its time, and allows a minute of drift", () => {
    expect(isPrediction(sec("2026-12-03T06:59:00Z"), poll, sec("2026-12-03T06:59:20Z"))).toBe(
      false,
    );
    expect(isPrediction(sec("2026-12-03T06:59:00Z"), poll, sec("2026-12-03T06:58:30Z"))).toBe(
      false,
    );
  });
});
