// tests/lib/feed/delay-sanity.test.ts
// Unit tests for the early limit on AT's reported delays.
import { EARLY_LIMIT_SEC, plausibleDelay } from "@/lib/feed/delay-sanity";
import { describe, expect, it } from "vitest";

describe("plausibleDelay", () => {
  it("keeps a delay exactly at the early limit", () => {
    expect(plausibleDelay(-EARLY_LIMIT_SEC)).toBe(-EARLY_LIMIT_SEC);
  });

  it("rejects a delay a second past the limit", () => {
    expect(plausibleDelay(-EARLY_LIMIT_SEC - 1)).toBeNull();
  });

  it("rejects an hour early, as measured against the wrong trip version", () => {
    expect(plausibleDelay(-3441)).toBeNull();
  });

  it("keeps ordinary early running", () => {
    expect(plausibleDelay(-12 * 60)).toBe(-12 * 60);
  });

  it("keeps any late delay, however large", () => {
    expect(plausibleDelay(0)).toBe(0);
    expect(plausibleDelay(4829)).toBe(4829);
  });
});
