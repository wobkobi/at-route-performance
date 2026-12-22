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
    expect(geographyDates("2026-12-24")).toEqual(["2026-12-24"]);
  });

  it("adds the running day while fewer than seven completed days exist", () => {
    expect(geographyDates("2026-12-26")).toEqual(["2026-12-26", "2026-12-25", "2026-12-24"]);
    expect(geographyDates("2026-12-30")).toHaveLength(7);
    expect(geographyDates("2026-12-30")[0]).toBe("2026-12-30");
  });

  it("reads the seven completed days ending yesterday once they exist", () => {
    expect(geographyDates("2026-12-31")).toEqual([
      "2026-12-30",
      "2026-12-29",
      "2026-12-28",
      "2026-12-27",
      "2026-12-26",
      "2026-12-25",
      "2026-12-24",
    ]);
  });
});
