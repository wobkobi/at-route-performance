// tests/app/api/ingest/at/route.test.ts
// Pins every write one realtime poll sends for a fixed feed, so the code that
// turns a feed into rows can be shared with the backup replay without changing
// what a live poll stores.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runCommandRaw, ends, share } = vi.hoisted(() => ({
  runCommandRaw: vi.fn(),
  ends: vi.fn(),
  share: vi.fn(),
}));

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  prisma: { $runCommandRaw: runCommandRaw },
}));
vi.mock("@/lib/feed/ingest-lease", () => ({
  UNLEASED: "unleased",
  claimIngestLease: vi.fn().mockResolvedValue("token"),
  releaseIngestLease: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/feed/ingest-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feed/ingest-run")>()),
  lastRecordedRun: vi.fn().mockResolvedValue(null),
  recordIngestRun: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/feed/trip-stop-ends", () => ({ tripStopEnds: ends }));
vi.mock("@/lib/store/fleet", () => ({ recordFleet: vi.fn().mockResolvedValue(0) }));
vi.mock("@/lib/store/live-share", () => ({ shareLiveVehicles: share }));
vi.mock("@/lib/store/off-route", () => ({
  recordOffRouteSightings: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/store/stop-closures", () => ({
  recordStopClosures: vi.fn().mockResolvedValue(0),
}));

import { POST } from "@/app/api/ingest/at/route";

const SECRET = "s".repeat(40);
/** 11:00 on 11 December 2026 in Auckland. */
const NOW = Date.parse("2026-12-10T22:00:00Z");
const SEC = NOW / 1000;

const TRIPS = {
  response: {
    header: { timestamp: SEC },
    entity: [
      {
        id: "late-bus",
        trip_update: {
          trip: {
            trip_id: "1141-07001-39000-2-aaaa1111",
            route_id: "70-201",
            start_date: "20261211",
            start_time: "10:50:00",
          },
          timestamp: SEC - 20,
          // One update sent as an object, not an array.
          stop_time_update: { stop_id: "100-a", arrival: { time: SEC - 60, delay: 240 } },
        },
      },
      {
        id: "ends-and-prediction",
        trip_update: {
          trip: {
            trip_id: "1141-07002-36000-2-bbbb2222",
            route_id: "70-201",
            start_date: "20261211",
            start_time: "10:00:00",
          },
          timestamp: SEC - 10,
          vehicle: { id: "own-vehicle" },
          stop_time_update: [
            { stop_id: "first", departure: { time: SEC - 3600, delay: 0 } },
            { stop_id: "last", arrival: { time: SEC - 30, delay: -90 } },
            { stop_id: "ahead", arrival: { time: SEC + 600, delay: 0 } },
            { stop_id: "", arrival: { time: SEC - 30, delay: 0 } },
            { stop_id: "no-delay", arrival: { time: SEC - 30 } },
          ],
        },
      },
      {
        id: "trip-level",
        trip_update: {
          trip: { trip_id: "1141-07003-39000-2-cccc3333", route_id: "25B-201" },
          timestamp: SEC - 5,
          delay: 120,
        },
      },
      {
        id: "trip-level-undated",
        trip_update: {
          trip: { trip_id: "1141-07005-39000-2-eeee5555", route_id: "25B-201" },
          delay: 60,
        },
      },
      {
        id: "cancelled",
        trip_update: {
          trip: {
            trip_id: "1141-07004-43200-2-dddd4444",
            route_id: "WX1-207",
            start_date: "20261211",
            start_time: "12:00:00",
            schedule_relationship: 3,
          },
        },
      },
    ],
  },
};

const VEHICLES = {
  response: {
    header: { timestamp: SEC },
    entity: [
      {
        vehicle: {
          trip: { trip_id: "1141-07001-39000-2-aaaa1111", route_id: "70-201" },
          position: { latitude: -36.85, longitude: 174.76 },
          vehicle: { id: "12345", label: "RT1234", license_plate: "ABC123" },
          timestamp: SEC - 15,
        },
      },
    ],
  },
};

/**
 * Run one poll at {@link NOW}.
 * @param query - Query string, with its leading "?".
 * @returns The response body.
 */
async function poll(query = ""): Promise<Record<string, unknown>> {
  const res = await POST(
    new Request(`http://x/api/ingest/at${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("POST /api/ingest/at", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.stubEnv("AT_API_KEY", "key");
    vi.stubEnv("SPOOL_DIR", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
    runCommandRaw.mockReset().mockResolvedValue({ ok: 1, n: 1 });
    ends
      .mockReset()
      .mockResolvedValue(
        new Map([["1141-07002-36000-2-bbbb2222", { firstStopId: "first", lastStopId: "last" }]]),
      );
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve(Response.json(url.includes("vehicle") ? VEHICLES : TRIPS)),
      ),
    );
    return () => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    };
  });

  it("sends the same writes for the same feed", async () => {
    await poll();
    // The AT call count is bookkeeping, not part of what a poll stores.
    const writes = runCommandRaw.mock.calls
      .map(([c]: unknown[]) => c as object)
      .filter((c) => !("findAndModify" in c));
    expect(writes).toMatchSnapshot();
  });

  it("shares its vehicles, with their delays, for the live map", async () => {
    share.mockReset().mockResolvedValue(undefined);
    await poll();
    expect(share).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledWith({
      at: NOW,
      list: [expect.objectContaining({ vehicleId: "12345", routeId: "70-201", delaySec: 240 })],
    });
  });

  it("stores the poll even when the live map's copy cannot be written", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    share.mockReset().mockRejectedValue(new Error("write failed"));
    expect((await poll()).tried).toBeGreaterThan(0);
  });

  it("counts what it read when asked to debug", async () => {
    expect((await poll("?debug=1&loose=1")).debug).toMatchSnapshot();
  });
});
