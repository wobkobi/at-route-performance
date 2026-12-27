import { roadPopupLayout } from "@/lib/map/road-popup";
import { describe, expect, it } from "vitest";

describe("roadPopupLayout", () => {
  it("keeps a list the map has the height for in one full column", () => {
    expect(roadPopupLayout(15, 1100, 700)).toEqual({ rows: 15, columns: 1, compact: false });
  });

  it("adds columns, not height, for a longer list", () => {
    expect(roadPopupLayout(50, 1100, 700)).toEqual({ rows: 25, columns: 2, compact: false });
  });

  it("cuts the rows short when full columns are wider than a phone", () => {
    expect(roadPopupLayout(34, 356, 438)).toEqual({ rows: 17, columns: 2, compact: true });
  });

  it("holds every route even when no layout fits the map", () => {
    const { rows, columns } = roadPopupLayout(200, 343, 440);
    expect(rows * columns).toBeGreaterThanOrEqual(200);
    expect(columns).toBe(2);
  });
});
