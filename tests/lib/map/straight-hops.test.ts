// tests/lib/map/straight-hops.test.ts
// Which hops of a variant with no road path still draw as straight lines.
import { uncoveredStretches } from "@/lib/map/straight-hops";
import { describe, expect, it } from "vitest";

describe("uncoveredStretches", () => {
  it("draws nothing where real paths between them join every pair of stops", () => {
    const drawn = [
      ["A", "B", "C"],
      ["C", "D", "E"],
    ];
    expect(uncoveredStretches(["A", "C", "D", "E"], drawn)).toEqual([]);
  });

  it("keeps only the stretches no path reaches", () => {
    expect(
      uncoveredStretches(
        ["A", "B", "X", "Y", "C", "D"],
        [
          ["A", "B"],
          ["C", "D"],
        ],
      ),
    ).toEqual([["B", "X", "Y", "C"]]);
  });

  it("keeps the whole order when nothing is drawn", () => {
    expect(uncoveredStretches(["A", "B", "C"], [])).toEqual([["A", "B", "C"]]);
  });
});
