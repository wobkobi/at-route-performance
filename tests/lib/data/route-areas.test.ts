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
    expect(geographyDates("2026-12-10")).toEqual(["2026-12-10"]);
  });

  it("adds the running day while fewer than seven completed days exist", () => {
    expect(geographyDates("2026-12-12")).toEqual(["2026-12-12", "2026-12-11", "2026-12-10"]);
    expect(geographyDates("2026-12-16")).toHaveLength(7);
    expect(geographyDates("2026-12-16")[0]).toBe("2026-12-16");
  });

  it("reads the seven completed days ending yesterday once they exist", () => {
    expect(geographyDates("2026-12-17")).toEqual([
      "2026-12-16",
      "2026-12-15",
      "2026-12-14",
      "2026-12-13",
      "2026-12-12",
      "2026-12-11",
      "2026-12-10",
    ]);
  });
});
