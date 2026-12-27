// tests/lib/data/busy-standing.test.ts
// Ranking a day under way: the projection follows the count's own time, not the clock.
import { getBusyStanding } from "@/lib/data/busy-standing";
import { nzServiceDayRange } from "@/lib/time/service-day";
import type { DayTotal } from "@/lib/vehicle/busy-rank";
import type { CountedDay } from "@/lib/vehicle/concurrency";
import { describe, expect, it, vi } from "vitest";

const { getDayBusyness } = vi.hoisted(() => ({ getDayBusyness: vi.fn() }));
vi.mock("@/lib/data/vehicle-rank", () => ({ getDayBusyness }));

const FILTER = { mode: null, schools: "exclude" } as const;
const TODAY = "2027-02-03";
const START = nzServiceDayRange(TODAY).start.getTime();
const HOUR = 3_600_000;

/**
 * A day whose vehicles come out evenly over its first ten hours.
 * @param vehicles - The day's vehicles so far.
 * @param asOf - When they were counted, epoch ms.
 * @returns The day.
 */
function day(vehicles: number, asOf: number): CountedDay {
  const seen = Array.from({ length: 96 }, (_, i) => Math.min(1000, (i + 1) * 25));
  return { vehicles, trips: 0, peak: null, hours: [], modes: [], routes: [], seen, asOf };
}

/**
 * Rank today at 2pm, ten hours in.
 * @param busy - Today's count.
 * @param totals - The finished days.
 * @returns The ranking.
 */
function rankAtTwo(busy: CountedDay, totals: DayTotal[]): ReturnType<typeof getBusyStanding> {
  getDayBusyness.mockResolvedValue(day(1000, 0));
  const reads = { busy: Promise.resolve(busy), totals: Promise.resolve(totals) };
  return getBusyStanding(TODAY, FILTER, reads, new Date(START + 10 * HOUR), 120);
}

describe("getBusyStanding", () => {
  const totals = ["28", "29", "30", "31"]
    .map((d) => `2027-01-${d}`)
    .concat("2027-02-01", "2027-02-02")
    .map((date) => ({ date, vehicles: 1000 }));

  it("projects a stale count from when it was taken", async () => {
    // 480 by 8am, when 40% is usually out, read again at 2pm, when everything is.
    const standing = await rankAtTwo(day(480, START + 4 * HOUR), totals);
    expect(standing).toMatchObject({ projected: 1200, early: false });
    expect(standing?.ranks[0]?.place).toBe(1);
  });

  it("queues the reference days behind the page's own scans", async () => {
    await rankAtTwo(day(480, START + 4 * HOUR), totals);
    expect(getDayBusyness).toHaveBeenCalledWith("2027-02-02", FILTER, 120, "back");
  });

  it("tells too early apart from having no day to judge by", async () => {
    const early = await rankAtTwo(day(50, START + HOUR), totals);
    expect(early).toMatchObject({ projected: null, early: true, tooFew: false, ranks: [] });
    const alone = await rankAtTwo(day(480, START + 9 * HOUR), []);
    expect(alone).toMatchObject({ projected: null, early: false, ranks: [] });
  });

  it("still ranks on a young archive, and says the days are few", async () => {
    const young = await rankAtTwo(day(480, START + 4 * HOUR), totals.slice(3));
    expect(young).toMatchObject({ tooFew: true, projected: 1200 });
    expect(young?.ranks).toEqual([{ place: 1, tied: false, of: 4, group: "days on record" }]);
  });
});
