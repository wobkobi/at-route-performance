// tests/lib/feed/freshness.test.ts
// Unit tests for the ingest's feed-age check: reading AT's stamps, turning them
// into ages, and which ages count as stale.
import {
  FEED_STALE_SEC,
  feedAgeSec,
  feedAges,
  feedEpochSec,
  staleFeedAges,
} from "@/lib/feed/freshness";
import { describe, expect, it } from "vitest";

const NOW_MS = Date.parse("2026-12-04T05:00:00.000Z");
const NOW_SEC = NOW_MS / 1000;

describe("feedEpochSec", () => {
  it("reads numbers and numeric strings", () => {
    expect(feedEpochSec(1_780_000_000)).toBe(1_780_000_000);
    expect(feedEpochSec("1780000000")).toBe(1_780_000_000);
  });

  it("treats missing, blank, zero and junk as unknown", () => {
    for (const raw of [undefined, null, "", 0, "0", -5, "abc", Number.NaN]) {
      expect(feedEpochSec(raw)).toBeNull();
    }
  });
});

describe("feedAgeSec", () => {
  it("is whole seconds behind now", () => {
    expect(feedAgeSec(NOW_SEC - 90, NOW_MS)).toBe(90);
  });

  it("clamps a stamp ahead of the clock to zero", () => {
    expect(feedAgeSec(NOW_SEC + 3, NOW_MS)).toBe(0);
  });

  it("is null for an unknown stamp", () => {
    expect(feedAgeSec(null, NOW_MS)).toBeNull();
  });
});

describe("feedAges and staleFeedAges", () => {
  it("names only the ages past the limit", () => {
    const ages = feedAges(
      {
        tripHeaderAt: NOW_SEC - 30,
        vehicleHeaderAt: NOW_SEC - FEED_STALE_SEC - 1,
        vehicleNewestAt: NOW_SEC - 4 * 3600,
      },
      NOW_MS,
    );
    expect(ages).toEqual({
      tripHeaderAgeSec: 30,
      vehicleHeaderAgeSec: FEED_STALE_SEC + 1,
      vehicleNewestAgeSec: 4 * 3600,
    });
    expect(staleFeedAges(ages)).toEqual(["vehicleHeaderAgeSec", "vehicleNewestAgeSec"]);
  });

  it("holds an age at exactly the limit as fresh", () => {
    const ages = feedAges(
      { tripHeaderAt: NOW_SEC - FEED_STALE_SEC, vehicleHeaderAt: null, vehicleNewestAt: null },
      NOW_MS,
    );
    expect(staleFeedAges(ages)).toEqual([]);
  });

  it("never counts an unknown age as stale", () => {
    const ages = feedAges(
      { tripHeaderAt: null, vehicleHeaderAt: null, vehicleNewestAt: null },
      NOW_MS,
    );
    expect(ages).toEqual({
      tripHeaderAgeSec: null,
      vehicleHeaderAgeSec: null,
      vehicleNewestAgeSec: null,
    });
    expect(staleFeedAges(ages)).toEqual([]);
  });

  it("takes a custom limit", () => {
    const ages = feedAges(
      { tripHeaderAt: NOW_SEC - 61, vehicleHeaderAt: null, vehicleNewestAt: null },
      NOW_MS,
    );
    expect(staleFeedAges(ages, 60)).toEqual(["tripHeaderAgeSec"]);
  });
});
