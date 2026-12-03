// tests/lib/route/view-filter.test.ts
// The route diagram's recent-stop filter: when it may apply, and that it trims
// stops without ever dropping a whole variant.
import { recentStopFilterApplies, variantStations } from "@/lib/route/view";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { shiftDays } from "@/lib/time/service-day";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/data", () => ({ getRecentStopIds: vi.fn(), routeIdsForSlug: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));

describe("recentStopFilterApplies", () => {
  it("waits for a full week of history after the archive starts", () => {
    expect(recentStopFilterApplies(DATA_START_DAY)).toBe(false);
    expect(recentStopFilterApplies(shiftDays(DATA_START_DAY, 6))).toBe(false);
    expect(recentStopFilterApplies(shiftDays(DATA_START_DAY, 7))).toBe(true);
    expect(recentStopFilterApplies("2027-06-01")).toBe(true);
  });
});

describe("variantStations", () => {
  // Two platforms of one station collapse onto it.
  const canon = new Map([
    ["a1", "A"],
    ["a2", "A"],
  ]);

  it("collapses platforms and keeps every station without a filter", () => {
    expect(variantStations(["a1", "a2", "B", "C"], canon, null)).toEqual(["A", "B", "C"]);
  });

  it("drops stations nothing served recently", () => {
    expect(variantStations(["a1", "B", "C", "D"], canon, new Set(["A", "C", "D"]))).toEqual([
      "A",
      "C",
      "D",
    ]);
  });

  it("keeps a whole variant the filter would cut below two stations", () => {
    // Only one station served: a direction whose trips have not run yet.
    expect(variantStations(["a1", "B", "C"], canon, new Set(["B"]))).toEqual(["A", "B", "C"]);
    expect(variantStations(["X", "Y"], canon, new Set(["A"]))).toEqual(["X", "Y"]);
  });
});
