// tests/lib/delay-colour.test.ts
// Unit tests for the stop colours: every band's faintest mark still clears 3:1 on white.
import { delayColour } from "@/lib/delay-colour";
import { describe, expect, it } from "vitest";

/**
 * WCAG relative luminance of an `rgb(r, g, b)` string.
 * @param rgb - The colour.
 * @returns Its luminance, 0-1.
 */
function luminance(rgb: string): number {
  const [r, g, b] = rgb
    .match(/\d+/g)!
    .map(Number)
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/**
 * Contrast of a colour against white.
 * @param rgb - The colour.
 * @returns The WCAG contrast ratio.
 */
function onWhite(rgb: string): number {
  return 1.05 / (luminance(rgb) + 0.05);
}

describe("delayColour", () => {
  it("keeps the faintest mark of each band at 3:1 or better on white", () => {
    // Strength floors at a deviation of zero, so the least-off stop of each band is the faintest.
    for (const sec of [0, 301, -61, -301]) {
      expect(onWhite(delayColour(sec, "BUS"))).toBeGreaterThanOrEqual(3);
    }
  });

  it("draws no data in muted, not the border grey", () => {
    expect(delayColour(null, "BUS")).toBe("rgb(64, 83, 100)");
    expect(onWhite(delayColour(null, "BUS"))).toBeGreaterThanOrEqual(3);
  });

  it("still deepens a stop the further off it ran", () => {
    expect(luminance(delayColour(1200, "BUS"))).toBeLessThan(luminance(delayColour(300, "BUS")));
  });
});
