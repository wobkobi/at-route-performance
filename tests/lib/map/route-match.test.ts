// tests/lib/map/route-match.test.ts
import { matchRouteOptions, type RouteOption } from "@/lib/map/route-match";
import { describe, expect, it } from "vitest";

const OPTIONS: RouteOption[] = [
  { slug: "S007A", label: "Albany to Rosmini College" },
  { slug: "27H", label: "Britomart to Waikowhai" },
  { slug: "70", label: "Britomart to Botany" },
  { slug: "7", label: "Pt Chevalier to St Heliers" },
  { slug: "WEST", label: "Swanson to Britomart" },
];

/**
 * The slugs matched for some text.
 * @param q - The typed text.
 * @param limit - The most matches, or the default.
 * @returns The slugs, best first.
 */
const slugs = (q: string, limit?: number): string[] =>
  matchRouteOptions(OPTIONS, q, limit).map((o) => o.slug);

describe("matchRouteOptions", () => {
  it("puts the exact number first, then numbers starting with it, and skips numbers that only contain it", () => {
    expect(slugs("7")).toEqual(["7", "70"]);
  });

  it("matches end points anywhere, after any number match", () => {
    expect(slugs("brit")).toEqual(["27H", "70", "WEST"]);
  });

  it("ignores case and spaces", () => {
    expect(slugs(" west ")).toEqual(["WEST"]);
    expect(slugs("s007a")).toEqual(["S007A"]);
  });

  it("offers nothing for empty text and keeps to the limit", () => {
    expect(slugs("  ")).toEqual([]);
    expect(slugs("brit", 2)).toEqual(["27H", "70"]);
  });
});
