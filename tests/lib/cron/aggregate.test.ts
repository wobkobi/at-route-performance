// tests/lib/cron/aggregate.test.ts
// Unit tests for the pure parts of the nightly rollup: the pipeline shape, the
// upsert entries (daily and hourly), the catch-up rule and the completeness read.
import {
  CATCH_UP_LOOKBACK_DAYS,
  CATCH_UP_MAX_DAYS,
  catchUpCandidates,
  catchUpDates,
  dailySummaryPipeline,
  dayRollupComplete,
  daySummarised,
  HOURLY_SUMMARY_INDEXES,
  hourlySummaryPipeline,
  hourlyUpsertOps,
  summaryUpsertOps,
  type DailyStats,
} from "@/lib/cron/aggregate";
import {
  NO_DELAY_SOURCE,
  realDeviationExprFor,
  scoreLastStopStage,
  UNCLASSIFIED_LIMIT_SEC,
} from "@/lib/deviation";
import { NZ_TZ, nzServiceDayRange } from "@/lib/time/service-day";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst, hourlyFirst, tallyFirst, vehicleFirst } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  hourlyFirst: vi.fn(),
  tallyFirst: vi.fn(),
  vehicleFirst: vi.fn(),
}));

// The module imports the Prisma client and the ghost pass; the pure parts never
// touch them, and daySummarised and dayRollupComplete need only these point reads.
vi.mock("@/lib/db", () => ({
  prisma: {
    dailyRouteSummary: { findFirst },
    hourlyRouteSummary: { findFirst: hourlyFirst },
    dailyTripTally: { findFirst: tallyFirst },
    dailyVehicleSet: { findFirst: vehicleFirst },
  },
}));

const range = nzServiceDayRange("2026-09-11");

describe("dailySummaryPipeline", () => {
  it("matches the day half-open and drops no-delay rows", () => {
    const [match, scored, group] = dailySummaryPipeline(range, true);
    expect(match).toEqual({
      $match: {
        scheduledAt: {
          $gte: { $date: "2026-09-10T16:00:00.000Z" },
          $lt: { $date: "2026-09-11T16:00:00.000Z" },
        },
        source: { $ne: NO_DELAY_SOURCE },
      },
    });
    // Last-stop arrivals score before the group, so every share and average sees them.
    expect(scored).toEqual(scoreLastStopStage());
    expect((group as { $group: { events?: unknown } }).$group.events).toBeUndefined();
  });

  it("folds the day's closure filter into the reading match, in both rollups", () => {
    const closed = { $or: [{ stopId: { $nin: ["a"] } }, { $nor: [{ stopId: { $in: ["a"] } }] }] };
    const [daily] = dailySummaryPipeline(range, true, closed) as [{ $match: object }];
    const [hourly] = hourlySummaryPipeline(range, true, closed) as [{ $match: object }];
    expect(daily.$match).toMatchObject(closed);
    expect(hourly).toEqual(daily);
  });

  it("guards every divisor and carries no percentile stage", () => {
    const text = JSON.stringify(dailySummaryPipeline(range, true));
    expect(text).toContain('"$max":[1,"$_plausible"]');
    expect(text).not.toContain("$percentile");
    expect(text).not.toContain("_delays");
  });

  it("drops the magnitude guard once the day is classified", () => {
    // Leave out the last-stop scoring stage, which carries the same bound.
    const scoring = JSON.stringify(scoreLastStopStage());
    /**
     * The day's pipeline as text, without the scoring stage.
     * @param classified - Whether the nightly pass has classified the day.
     * @returns The remaining stages, stringified.
     */
    const guards = (classified: boolean): string =>
      JSON.stringify(
        dailySummaryPipeline(range, classified).filter((s) => JSON.stringify(s) !== scoring),
      );
    const classified = guards(true);
    const unclassified = guards(false);
    expect(classified).not.toContain(String(UNCLASSIFIED_LIMIT_SEC));
    expect(unclassified).toContain(String(UNCLASSIFIED_LIMIT_SEC));
  });

  it("counts and rates only the real readings", () => {
    const pipeline = dailySummaryPipeline(range, true);
    const group = (pipeline[2] as { $group: Record<string, unknown> }).$group;
    // The stored arrivals are the rates' own denominator, so the event-weighted
    // merge across days and with cancellation penalties weighs what was rated.
    const project = pipeline.at(-1) as { $project: Record<string, unknown> };
    expect(project.$project.events).toBe("$_plausible");
    // Each counter carries the same guard the delay averages already use.
    const plausible = JSON.stringify(realDeviationExprFor(true));
    expect(JSON.stringify(group.on_time_strict)).toContain(plausible);
    expect(JSON.stringify(group.on_time_ferry)).toContain(plausible);
    expect(JSON.stringify(group.early_strict)).toContain(plausible);
    expect(JSON.stringify(group.early_ferry)).toContain(plausible);
    expect(JSON.stringify(group.late_count)).toContain(plausible);
  });

  it("divides every rate by the real-reading count, not by the total", () => {
    const rates = (dailySummaryPipeline(range, true)[6] as { $addFields: Record<string, unknown> })
      .$addFields;
    for (const key of ["on_time_pct", "early_pct", "late_pct"]) {
      const text = JSON.stringify(rates[key]);
      expect(text).toContain('"$max":[1,"$_plausible"]');
      expect(text).not.toContain('"$events"');
    }
  });
});

describe("summaryUpsertOps", () => {
  it("keys each entry on (routeId, date) and upserts the day's stats", () => {
    const stats: DailyStats[] = [
      {
        _id: "NX1-201",
        events: 120,
        avg_delay_sec: 42.5,
        avg_abs_delay_sec: 60.1,
        on_time_pct: 81.2,
        early_pct: 3.1,
        late_pct: 15.7,
      },
    ];
    const at = new Date("2026-09-11T14:30:00.000Z");
    expect(summaryUpsertOps(stats, range.start, 300, at)).toEqual([
      {
        q: { routeId: "NX1-201", date: { $date: "2026-09-10T16:00:00.000Z" } },
        u: {
          $set: {
            routeId: "NX1-201",
            date: { $date: "2026-09-10T16:00:00.000Z" },
            events: 120,
            avgDelaySec: 42.5,
            avgAbsDelaySec: 60.1,
            onTimePct: 81.2,
            earlyPct: 3.1,
            latePct: 15.7,
            thresholdSec: 300,
            aggregatedAt: { $date: "2026-09-11T14:30:00.000Z" },
          },
        },
        upsert: true,
      },
    ]);
  });
});

describe("hourlySummaryPipeline", () => {
  it("matches the day as the daily pipeline does and groups by route and Auckland hour", () => {
    const [match, scored, group] = hourlySummaryPipeline(range, true);
    expect(match).toEqual(dailySummaryPipeline(range, true)[0]);
    expect(scored).toEqual(scoreLastStopStage());
    expect((group as { $group: { _id: unknown } }).$group._id).toEqual({
      routeId: "$routeId",
      hour: { $hour: { date: "$scheduledAt", timezone: NZ_TZ } },
    });
  });

  it("stores counts picked by mode, not rates", () => {
    const stages = hourlySummaryPipeline(range, true);
    const project = (stages.at(-1) as { $project: Record<string, unknown> }).$project;
    expect(Object.keys(project).sort()).toEqual(
      ["_id", "early", "events", "late", "on_time", "plausible", "sum_abs", "sum_delay"].sort(),
    );
    expect(JSON.stringify(stages)).not.toContain("$divide");
  });
});

describe("hourlyUpsertOps", () => {
  it("keys each entry on (routeId, date, hour)", () => {
    const [op] = hourlyUpsertOps(
      [
        {
          _id: { routeId: "NX1-201", hour: 7 },
          events: 50,
          plausible: 48,
          sum_delay: 960,
          sum_abs: 1200,
          on_time: 40,
          early: 2,
          late: 6,
        },
      ],
      range.start,
      300,
    );
    expect(op).toEqual({
      q: { routeId: "NX1-201", date: { $date: "2026-09-10T16:00:00.000Z" }, hour: 7 },
      u: {
        $set: {
          routeId: "NX1-201",
          date: { $date: "2026-09-10T16:00:00.000Z" },
          hour: 7,
          events: 50,
          plausible: 48,
          sumDelaySec: 960,
          sumAbsDelaySec: 1200,
          onTime: 40,
          early: 2,
          late: 6,
          thresholdSec: 300,
        },
      },
      upsert: true,
    });
  });

  it("names its indexes the way Prisma names the model's", () => {
    const names = (HOURLY_SUMMARY_INDEXES.indexes as { name: string }[]).map((i) => i.name);
    expect(names).toEqual([
      "HourlyRouteSummary_routeId_date_hour_key",
      "HourlyRouteSummary_date_idx",
    ]);
  });
});

describe("catchUpDates", () => {
  it("always covers yesterday and nothing else when the earlier days are summarised", () => {
    expect(
      catchUpDates(
        "2026-09-12",
        () => true,
        () => true,
      ),
    ).toEqual(["2026-09-12"]);
  });

  it("adds an earlier day that has events but no summary, oldest first", () => {
    const missing = new Set(["2026-09-10", "2026-09-11"]);
    expect(
      catchUpDates(
        "2026-09-12",
        (d) => !missing.has(d),
        () => true,
      ),
    ).toEqual(["2026-09-10", "2026-09-11", "2026-09-12"]);
  });

  it("skips an incomplete day with no events, such as one the purge emptied", () => {
    const open = new Set(["2026-09-10", "2026-09-11"]);
    expect(
      catchUpDates(
        "2026-09-12",
        (d) => !open.has(d),
        (d) => d !== "2026-09-10",
      ),
    ).toEqual(["2026-09-11", "2026-09-12"]);
  });

  it("looks back exactly the configured number of days", () => {
    const seen: string[] = [];
    catchUpDates(
      "2026-09-12",
      (d) => {
        seen.push(d);
        return true;
      },
      () => true,
    );
    expect(seen).toHaveLength(CATCH_UP_LOOKBACK_DAYS);
    expect(seen[0]).toBe("2026-08-13");
    expect(seen.at(-1)).toBe("2026-09-11");
  });

  it("takes at most the configured number of earlier days, oldest first", () => {
    const dates = catchUpDates(
      "2026-12-02",
      () => false,
      () => true,
    );
    expect(dates).toHaveLength(CATCH_UP_MAX_DAYS + 1);
    expect(dates).toEqual(["2026-11-02", "2026-11-03", "2026-11-04", "2026-12-02"]);
  });

  it("steps by service date across a DST switch", () => {
    // 28 Sep 2026 is the day after NZDT starts; the earlier dates are still
    // one calendar day apart each.
    expect(
      catchUpDates(
        "2026-09-28",
        () => false,
        () => true,
        2,
      ),
    ).toEqual(["2026-09-26", "2026-09-27", "2026-09-28"]);
  });
});

describe("catchUpCandidates", () => {
  it("lists the lookback days before yesterday, oldest first", () => {
    expect(catchUpCandidates("2026-09-12", 3)).toEqual(["2026-09-09", "2026-09-10", "2026-09-11"]);
  });
});

describe("dayRollupComplete", () => {
  beforeEach(() => {
    for (const fn of [findFirst, hourlyFirst, tallyFirst, vehicleFirst]) {
      fn.mockReset();
      fn.mockResolvedValue({ id: "x" });
    }
  });

  it("is complete when the summary, the hourly rows and both day markers are in place", async () => {
    await expect(dayRollupComplete("2026-09-11")).resolves.toBe(true);
    const day = nzServiceDayRange("2026-09-11");
    const where = { date: { gte: day.start, lt: day.end } };
    expect(findFirst).toHaveBeenCalledWith({ where, select: { id: true } });
    expect(hourlyFirst).toHaveBeenCalledWith({ where, select: { id: true } });
    expect(tallyFirst).toHaveBeenCalledWith({
      where: { ...where, routeId: "*" },
      select: { id: true },
    });
    expect(vehicleFirst).toHaveBeenCalledWith({
      where: { ...where, routeId: "*" },
      select: { id: true },
    });
  });

  it("is incomplete when any one pass left its rows or marker missing", async () => {
    for (const fn of [findFirst, hourlyFirst, tallyFirst, vehicleFirst]) {
      fn.mockResolvedValueOnce(null);
      await expect(dayRollupComplete("2026-09-11")).resolves.toBe(false);
    }
  });
});

describe("daySummarised", () => {
  beforeEach(() => {
    findFirst.mockReset();
  });

  it("matches the stored stamp by service-day range, not by equality", async () => {
    findFirst.mockResolvedValue({ id: "sum1" });
    const day = nzServiceDayRange("2026-09-11");
    await expect(daySummarised("2026-09-11")).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: { date: { gte: day.start, lt: day.end } },
      select: { id: true },
    });
  });

  it("finds a summary stamped at the old boundary hour from the new window", () => {
    // Arithmetic in both directions, so this case holds before and after the
    // flip. Under 5am, 2026-09-11's window is [10 Sep 17:00Z, 11 Sep 17:00Z) and
    // holds that day's 17:00Z stamp; under 4am it is [10 Sep 16:00Z, 11 Sep
    // 16:00Z) and still holds the same stamp, and no neighbouring day's.
    const { start, end } = nzServiceDayRange("2026-09-11");
    const stamped = new Date("2026-09-10T17:00:00Z");
    expect(stamped >= start).toBe(true);
    expect(stamped < end).toBe(true);
    expect(new Date("2026-09-11T17:00:00Z") < end).toBe(false);
  });

  it("reports a day with no summary row as false", async () => {
    findFirst.mockResolvedValue(null);
    await expect(daySummarised("2026-09-11")).resolves.toBe(false);
  });
});
