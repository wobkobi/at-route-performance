import {
  currentPositions,
  newestSeenAt,
  POSITION_MAX_AGE_SEC,
  POSITIONS_LAG_SEC,
  stalenessNote,
} from "@/lib/map/live-staleness";
import { describe, expect, it } from "vitest";

const NOW_MS = Date.UTC(2026, 11, 3, 5, 0, 0);
const NOW_SEC = NOW_MS / 1000;

describe("currentPositions", () => {
  it("drops positions older than the cutoff and keeps ones at it or newer", () => {
    const vehicles = [
      { id: "fresh", seenAt: NOW_SEC - 30 },
      { id: "edge", seenAt: NOW_SEC - POSITION_MAX_AGE_SEC },
      { id: "old", seenAt: NOW_SEC - POSITION_MAX_AGE_SEC - 1 },
      { id: "untimed", seenAt: null },
    ];
    expect(currentPositions(vehicles, NOW_MS).map((v) => v.id)).toEqual([
      "fresh",
      "edge",
      "untimed",
    ]);
  });

  it("hides a whole list frozen hours ago", () => {
    const frozen = [{ seenAt: NOW_SEC - 8 * 3600 }, { seenAt: NOW_SEC - 8 * 3600 + 20 }];
    expect(currentPositions(frozen, NOW_MS)).toEqual([]);
  });
});

describe("newestSeenAt", () => {
  it("takes the newest timestamp and skips untimed vehicles", () => {
    expect(newestSeenAt([{ seenAt: 5 }, { seenAt: null }, { seenAt: 9 }])).toBe(9);
    expect(newestSeenAt([{ seenAt: null }])).toBeNull();
    expect(newestSeenAt([])).toBeNull();
  });
});

describe("stalenessNote", () => {
  it("says nothing while polls succeed with current positions", () => {
    expect(
      stalenessNote({ failed: false, lastOkAt: NOW_MS, newestAt: NOW_SEC - 60, nowMs: NOW_MS }),
    ).toBeNull();
  });

  it("names when the last good poll was once polls fail", () => {
    const note = stalenessNote({
      failed: true,
      lastOkAt: NOW_MS - 30 * 60_000,
      newestAt: NOW_SEC - 1800,
      nowMs: NOW_MS,
    });
    expect(note).toMatch(/could not be refreshed since \d{1,2}:\d{2}/);
  });

  it("reports a failure before any poll has landed", () => {
    expect(stalenessNote({ failed: true, lastOkAt: null, newestAt: null, nowMs: NOW_MS })).toMatch(
      /could not be loaded/,
    );
  });

  it("flags a good poll whose newest position is past the lag", () => {
    const at = { failed: false, lastOkAt: NOW_MS, nowMs: NOW_MS };
    expect(stalenessNote({ ...at, newestAt: NOW_SEC - POSITIONS_LAG_SEC })).toBeNull();
    expect(stalenessNote({ ...at, newestAt: NOW_SEC - POSITIONS_LAG_SEC - 1 })).toMatch(
      /has not updated since/,
    );
  });

  it("says nothing about an empty feed, which is the night, not a fault", () => {
    expect(
      stalenessNote({ failed: false, lastOkAt: NOW_MS, newestAt: null, nowMs: NOW_MS }),
    ).toBeNull();
  });
});
