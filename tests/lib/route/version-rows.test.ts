// tests/lib/route/version-rows.test.ts
// The ranking-row merge that folds a route's feed versions into one row.
import { foldVersionRows } from "@/lib/route/version-rows";
import type { RouteRow } from "@/types/api";
import { describe, expect, it } from "vitest";

/**
 * A ranking row with the averaged fields defaulted, so a test states only what it
 * checks.
 * @param routeId - Full route id.
 * @param events - Event count (the merge's weight).
 * @param over - Field overrides.
 * @returns The row.
 */
function row(routeId: string, events: number, over: Partial<RouteRow> = {}): RouteRow {
  return {
    routeId,
    shortName: routeId.replace(/-\d+$/, ""),
    longName: `${routeId} route`,
    mode: "BUS",
    events,
    avg_delay_sec: 0,
    avg_abs_delay_sec: 0,
    on_time_pct: 0,
    ...over,
  };
}

describe("foldVersionRows", () => {
  it("passes single rows through untouched, in order", () => {
    const a = row("70-201", 300, { avg_delay_sec: 60 });
    const b = row("NX1-201", 500);
    const folded = foldVersionRows([a, b]);
    expect(folded).toHaveLength(2);
    expect(folded[0]).toBe(a);
    expect(folded[1]).toBe(b);
  });

  it("merges the feed versions of one route under the newest id", () => {
    const folded = foldVersionRows([
      row("501-217", 100, { avg_delay_sec: 10, on_time_pct: 80 }),
      row("501-218", 300, { avg_delay_sec: 30, on_time_pct: 60 }),
    ]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.routeId).toBe("501-218");
    expect(folded[0]?.events).toBe(400);
    expect(folded[0]?.avg_delay_sec).toBe(25);
    expect(folded[0]?.on_time_pct).toBe(65);
  });

  it("names the merged row after the newest version", () => {
    const folded = foldVersionRows([
      row("70-202", 100, { longName: "newest", colour: "0A5" }),
      row("70-201", 100),
    ]);
    expect(folded[0]?.routeId).toBe("70-202");
    expect(folded[0]?.longName).toBe("newest");
    expect(folded[0]?.colour).toBe("0A5");
  });

  it("keeps a retired CRL line apart from its successor", () => {
    const folded = foldVersionRows([row("STH-201", 100), row("S-C-201", 100)]);
    expect(folded.map((r) => r.routeId)).toEqual(["STH-201", "S-C-201"]);
  });

  it("weights only the rows that carry a value, and keeps null when none do", () => {
    const folded = foldVersionRows([
      row("70-201", 300, { avg_delay_sec: null, on_time_pct: null }),
      row("70-202", 100, { avg_delay_sec: 20, on_time_pct: null }),
    ]);
    expect(folded[0]?.avg_delay_sec).toBe(20);
    expect(folded[0]?.on_time_pct).toBeNull();
  });

  it("rounds to one decimal and leaves an absent optional field absent", () => {
    const folded = foldVersionRows([
      row("70-201", 200, { avg_delay_sec: 10 }),
      row("70-202", 100, { avg_delay_sec: 20 }),
    ]);
    expect(folded[0]?.avg_delay_sec).toBe(13.3);
    expect(folded[0]).not.toHaveProperty("early_pct");
    expect(folded[0]).not.toHaveProperty("late_pct");
  });

  it("carries the optional percentages when the rows have them", () => {
    const folded = foldVersionRows([
      row("70-201", 100, { early_pct: 10, late_pct: 30 }),
      row("70-202", 100, { early_pct: 20, late_pct: 10 }),
    ]);
    expect(folded[0]?.early_pct).toBe(15);
    expect(folded[0]?.late_pct).toBe(20);
  });

  it("sums the missed stops inside events across versions", () => {
    const folded = foldVersionRows([
      row("70-201", 100, { missed_stops: 12 }),
      row("70-202", 100, { missed_stops: 5 }),
    ]);
    expect(folded[0]?.events).toBe(200);
    expect(folded[0]?.missed_stops).toBe(17);
  });
});
