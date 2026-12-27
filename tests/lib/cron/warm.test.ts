// tests/lib/cron/warm.test.ts
// Unit tests for the nightly warm's page list and worker pool.
import { DAY_PAGES, forEachLimited, pageWarmPaths, PERIOD_PATHS, WARM_DAYS } from "@/lib/cron/warm";
import { describe, expect, it } from "vitest";

describe("pageWarmPaths", () => {
  it("starts with the home page's week and month views", () => {
    expect(pageWarmPaths("2027-01-05").slice(0, 2)).toEqual(["/?window=week", "/?window=month"]);
  });

  it("covers every day page on each of the last WARM_DAYS days, newest first", () => {
    const paths = pageWarmPaths("2027-01-05").slice(PERIOD_PATHS.length);
    expect(paths).toHaveLength(WARM_DAYS * DAY_PAGES.length);
    expect(paths[0]).toBe("/?day=2027-01-05");
    expect(paths.at(-1)).toBe("/compare?day=2026-12-30");
    expect(paths).toContain("/shame/stop?day=2027-01-02");
    // Every page with a day stepper belongs here, and nothing without one.
    expect(paths).toContain("/vehicles?day=2027-01-02");
    expect(paths).toContain("/operators?day=2027-01-02");
    expect(paths).toContain("/busy?day=2027-01-02");
    expect(paths.some((p) => p.startsWith("/days?") || p.startsWith("/live?"))).toBe(false);
  });

  it("stops at the archive's first day", () => {
    const paths = pageWarmPaths("2026-12-25");
    expect(paths).toHaveLength(PERIOD_PATHS.length + 2 * DAY_PAGES.length);
    expect(paths.some((p) => p.endsWith("2026-12-23"))).toBe(false);
    expect(paths).toContain("/routes?day=2026-12-24");
  });
});

describe("forEachLimited", () => {
  it("runs every item once and never exceeds the limit", async () => {
    const seen: number[] = [];
    let inFlight = 0;
    let peak = 0;
    await forEachLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 8 - n));
      seen.push(n);
      inFlight -= 1;
    });
    expect(seen.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(3);
  });

  it("copes with no items and a limit above the item count", async () => {
    const seen: string[] = [];
    /**
     * Record an item.
     * @param s - The item.
     * @returns A settled promise.
     */
    const record = (s: string): Promise<void> => {
      seen.push(s);
      return Promise.resolve();
    };
    await forEachLimited([], 4, record);
    await forEachLimited(["a"], 4, record);
    expect(seen).toEqual(["a"]);
  });
});
