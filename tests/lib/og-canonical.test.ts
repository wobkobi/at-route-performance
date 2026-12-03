// tests/lib/og-canonical.test.ts
// The share card renders only at its canonical URL; every other spelling is
// sent there.
import { cardPath, nonCanonicalCardRedirect, parseRouteCard } from "@/lib/og";
import { describe, expect, it } from "vitest";

/**
 * A card request's search params.
 * @param path - The `/api/og` path with its query.
 * @returns The params.
 */
function query(path: string): URLSearchParams {
  return new URL(path, "https://example.test").searchParams;
}

describe("nonCanonicalCardRedirect", () => {
  it("renders a URL exactly as cardPath writes it", () => {
    const path = cardPath(parseRouteCard("501", { window: "week", period: "2027-01-04" }));
    expect(nonCanonicalCardRedirect(query(path))).toBeNull();
    expect(nonCanonicalCardRedirect(query("/api/og?card=home&mode=TRAIN"))).toBeNull();
  });

  it("redirects an extra or unknown param", () => {
    expect(nonCanonicalCardRedirect(query("/api/og?card=home&mode=TRAIN&x=1"))).toBe(
      "/api/og?card=home&mode=TRAIN",
    );
  });

  it("redirects reordered params", () => {
    expect(nonCanonicalCardRedirect(query("/api/og?mode=TRAIN&card=home"))).toBe(
      "/api/og?card=home&mode=TRAIN",
    );
  });

  it("redirects an invalid value to the card it falls back to", () => {
    expect(nonCanonicalCardRedirect(query("/api/og?card=home&day=not-a-day"))).toBe(
      "/api/og?card=home",
    );
    expect(nonCanonicalCardRedirect(query("/api/og"))).toBe("/api/og?card=home");
  });

  it("redirects a versioned route id to its slug", () => {
    expect(nonCanonicalCardRedirect(query("/api/og?card=route&id=501-202409"))).toBe(
      "/api/og?card=route&id=501",
    );
  });

  it("does not loop on a value the client encodes differently", () => {
    const path = cardPath({ kind: "stop", id: "a:b c", window: "day", day: null, period: null });
    expect(nonCanonicalCardRedirect(query(path.replaceAll("%3A", ":")))).toBeNull();
  });
});
