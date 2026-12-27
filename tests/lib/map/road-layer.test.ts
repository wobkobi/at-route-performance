import { linePopupHtml, pathPoints } from "@/lib/map/road-layer";
import { stopMapColour } from "@/lib/route/colour";
import type { NetworkLine } from "@/types/api";
import { describe, expect, it } from "vitest";

/**
 * A route's line with nothing drawn.
 * @param slug - The route's slug.
 * @param name - The route's name.
 * @returns The line.
 */
const line = (slug: string, name: string | null = null): NetworkLine => ({
  slug,
  name,
  mode: "BUS",
  colour: "#123456",
  runs: [],
});

describe("linePopupHtml", () => {
  const full = { rows: 2, columns: 1, compact: false };

  it("links every route and counts its vehicles", () => {
    const html = linePopupHtml(
      [line("NX1", "Northern Express"), line("83")],
      [{ slug: "NX1" }, { slug: "NX1" }, { slug: "70" }],
      full,
    );
    expect(html).toContain("2 routes here");
    expect(html).toContain("/route/NX1");
    expect(html).toContain("Northern Express &middot; 2 on a trip");
    expect(html).toContain("&middot; none on a trip");
  });

  it("leaves the counts off when no vehicles are shown", () => {
    expect(linePopupHtml([line("83")], null, full)).not.toContain("on a trip");
  });
});

describe("pathPoints", () => {
  it("pairs a flat path and drops a dangling number", () => {
    expect(pathPoints([1, 2, 3, 4, 5])).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });
});

describe("stopMapColour", () => {
  it("keeps a route's own colour", () => {
    expect(stopMapColour("DA291C")).toBe("#DA291C");
    expect(stopMapColour(null, "NX1")).toBe("#143F90");
  });

  it("gives every other route one grey", () => {
    expect(stopMapColour(null, "83")).toBe(stopMapColour("", "861"));
  });
});
