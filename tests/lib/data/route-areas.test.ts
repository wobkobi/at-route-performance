// tests/lib/data/route-areas.test.ts
// Which service dates the Routes page's area and zone filters are drawn from.
import { geographyDates } from "@/lib/data/route-areas";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/data/raw", () => ({
  aggregateRows: vi.fn(),
  dateWindow: vi.fn(),
  findRows: vi.fn(),
}));
vi.mock("@/lib/data/cache", () => ({ cachedForDay: vi.fn() }));

describe("geographyDates", () => {
  it("reads today alone on the archive's first day", () => {
    expect(geographyDates("2026-12-03")).toEqual(["2026-12-03"]);
  });

  it("adds the running day while fewer than seven completed days exist", () => {
    expect(geographyDates("2026-12-05")).toEqual(["2026-12-05", "2026-12-04", "2026-12-03"]);
    expect(geographyDates("2026-12-09")).toHaveLength(7);
    expect(geographyDates("2026-12-09")[0]).toBe("2026-12-09");
  });

  it("reads the seven completed days ending yesterday once they exist", () => {
    expect(geographyDates("2026-12-10")).toEqual([
      "2026-12-09",
      "2026-12-08",
      "2026-12-07",
      "2026-12-06",
      "2026-12-05",
      "2026-12-04",
      "2026-12-03",
    ]);
  });
});
