// tests/lib/feed/backup-replay.test.ts
// The backup replay: saved polls are stored as of when they were read, deleted
// only once stored, and the days they add to are summarised again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  command: vi.fn<(cmd: Record<string, unknown>) => Promise<unknown>>(),
  claim: vi.fn(),
  release: vi.fn(),
  record: vi.fn(),
  offRoute: vi.fn(),
  aggregateDay: vi.fn(),
  settings: new Map<string, string>(),
}));

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  prisma: {
    $runCommandRaw: m.command,
    setting: {
      upsert: vi.fn(({ create }: { create: { id: string; value: string } }) =>
        Promise.resolve(m.settings.set(create.id, create.value)),
      ),
      findMany: vi.fn(() => Promise.resolve([...m.settings].map(([id, value]) => ({ id, value })))),
      deleteMany: vi.fn(({ where }: { where: { id: string; value: string } }) =>
        Promise.resolve(m.settings.get(where.id) === where.value && m.settings.delete(where.id)),
      ),
    },
  },
}));
vi.mock("@/lib/cron/aggregate", () => ({ aggregateDay: m.aggregateDay }));
vi.mock("@/lib/feed/ingest-lease", () => ({
  UNLEASED: "unleased",
  claimIngestLease: m.claim,
  releaseIngestLease: m.release,
}));
vi.mock("@/lib/feed/ingest-run", () => ({ recordIngestRun: m.record }));
vi.mock("@/lib/feed/trip-stop-ends", () => ({
  tripStopEnds: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("@/lib/store/off-route", () => ({ recordOffRouteSightings: m.offRoute }));

import type { replayBackup as Replay, summariseDays as Summarise } from "@/lib/feed/backup-replay";

const SOURCE = { url: "https://backup.test", token: "t".repeat(40) };
/** 11:03 and 11:05 on 18 December 2026 in Auckland. */
const FIRST = "2026-12-17T22:03:00.000Z";
const SECOND = "2026-12-17T22:05:00.000Z";
/** 11:00 two days on, when the server is back. */
const NOW = Date.parse("2026-12-19T22:00:00Z");

/** Saved trip feeds by poll; a poll is deleted by removing its key. */
let saved: Map<string, string>;
/** Saved vehicle feeds by poll. */
let vehicles: Map<string, string>;
/** When set, every request to the collector after the listing answers this. */
let refuse: number | null;

/**
 * A trip feed read at `at`: one arrival a minute before, one prediction ten
 * minutes after, one undated trip-level delay and one cancellation.
 * @param at - The ISO instant.
 * @returns The feed's JSON.
 */
function feedAt(at: string): string {
  const sec = Date.parse(at) / 1000;
  const trip = { trip_id: "1141-07001-39000-2-aaaa1111", route_id: "70-201" };
  return JSON.stringify({
    response: {
      entity: [
        {
          id: "a",
          trip_update: {
            trip: { ...trip, start_date: "20261218", start_time: "10:50:00" },
            timestamp: sec,
            stop_time_update: [
              { stop_id: "past", arrival: { time: sec - 60, delay: 60 } },
              { stop_id: "ahead", arrival: { time: sec + 600, delay: 60 } },
            ],
          },
        },
        {
          id: "b",
          trip_update: {
            trip: { trip_id: "1141-07003-39000-2-cccc3333", route_id: "25B-201" },
            delay: 120,
          },
        },
        {
          id: "c",
          trip_update: {
            trip: {
              trip_id: "1141-07004-43200-2-dddd4444",
              route_id: "WX1-207",
              schedule_relationship: 3,
            },
          },
        },
      ],
    },
  });
}

/**
 * The commands sent that write to one collection.
 * @param name - The collection.
 * @returns The commands, in order.
 */
const writesTo = (name: string): Record<string, unknown>[] =>
  m.command.mock.calls.map(([c]) => c).filter((c) => c.update === name || c.insert === name);

/** Whether a delete hangs instead of answering. */
let stallDelete: boolean;

/** Make every timer fire almost at once, so a time limit is reached without the wait. */
function hurryTimers(): void {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) =>
    real(fn, 150)) as never);
}

let replayBackup: typeof Replay;
let summariseDays: typeof Summarise;
let memo: { begin: (at: Date | null, replayed: boolean) => void; reset: () => void };

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  m.settings.clear();
  m.command.mockReset().mockResolvedValue({ ok: 1, n: 1 });
  m.claim.mockReset().mockResolvedValue("lease");
  m.release.mockReset().mockResolvedValue(undefined);
  m.record.mockReset().mockResolvedValue(undefined);
  m.offRoute.mockReset().mockResolvedValue(0);
  m.aggregateDay.mockReset().mockResolvedValue({ aggregated: 5, failures: {} });
  saved = new Map([
    [FIRST, feedAt(FIRST)],
    [SECOND, feedAt(SECOND)],
  ]);
  vehicles = new Map();
  refuse = null;
  stallDelete = false;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const [, at = "", file] = new URL(url).pathname.slice(1).split("/").map(decodeURIComponent);
    if (!at) {
      const polls = [...saved.keys()].map((k) => ({ at: k, vehicles: vehicles.has(k) }));
      return Promise.resolve(Response.json({ polls, more: false }));
    }
    if (refuse) return Promise.resolve(new Response(null, { status: refuse }));
    if (init.method === "DELETE") {
      if (stallDelete) return new Promise(() => {});
      saved.delete(at);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const body = (file === "trips" ? saved : vehicles).get(at);
    return Promise.resolve(new Response(body ?? null, { status: body === undefined ? 404 : 200 }));
  });
  // Fresh modules each time, since the summary pass remembers when it last ran.
  vi.resetModules();
  ({ replayBackup, summariseDays } = await import("@/lib/feed/backup-replay"));
  memo = (await import("@/lib/feed/poll-memo")).pollMemo;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("replayBackup", () => {
  it("stores each poll as of when it was read, oldest first, then deletes it", async () => {
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 2, failed: 0, more: false });
    expect(saved.size).toBe(0);

    const arrivals = writesTo("ArrivalEvent");
    expect(arrivals).toHaveLength(2);
    [FIRST, SECOND].forEach((at, i) => {
      const updates = arrivals[i]!.updates as { q: { stopId: string }; u: unknown }[];
      // The stop ten minutes ahead was a prediction then, though it is past now.
      expect(updates.map((u) => u.q.stopId)).toEqual(["past"]);
      expect(JSON.stringify(updates[0]!.u)).toContain(`{"$toDate":${Date.parse(at)}}`);
    });
    expect(writesTo("TripDelay")[0]!.documents).toMatchObject([{ timestamp: { $date: FIRST } }]);
    // $min, so a live poll's later sighting does not hide the earlier one.
    expect(writesTo("CancelledTrip")[0]!.updates).toEqual([
      {
        q: { tripId: "1141-07004-43200-2-dddd4444", serviceDate: "2026-12-18" },
        u: { $min: { detectedAt: { $date: FIRST } }, $setOnInsert: { routeId: "WX1-207" } },
        upsert: true,
      },
    ]);
    expect(m.offRoute.mock.calls.map((c) => c[2] as number)).toEqual(
      [FIRST, SECOND].map((at) => Date.parse(at)),
    );
    expect(m.record).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "at/backup", success: true }),
    );
  });

  it("names the vehicle when its feed was saved too", async () => {
    vehicles.set(
      FIRST,
      JSON.stringify({
        entity: [
          {
            vehicle: {
              trip: { trip_id: "1141-07001-39000-2-aaaa1111" },
              vehicle: { id: "1", label: "RT1234" },
            },
          },
        ],
      }),
    );
    await replayBackup(SOURCE);
    const [first, second] = writesTo("ArrivalEvent").map((c) => JSON.stringify(c));
    expect(first).toContain("RT1234");
    expect(second).not.toContain("RT1234");
  });

  it("keeps a poll whose writes fail, and still loads the next", async () => {
    m.command.mockImplementationOnce(() => Promise.reject(new Error("document too large")));
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 1, failed: 1 });
    expect([...saved.keys()]).toEqual([FIRST]);
    expect(m.record).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });

  it("stops at the first poll when the collector goes away", async () => {
    refuse = 500;
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 0, failed: 0, more: true });
    expect(m.command).not.toHaveBeenCalled();
    expect(m.release).toHaveBeenCalledWith("lease");
  });

  it("starts no poll past its time, leaving the rest for the next run", async () => {
    m.command.mockImplementationOnce(() => {
      vi.setSystemTime(NOW + 41_000);
      return Promise.resolve({ ok: 1, n: 1 });
    });
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 1, more: true });
    expect([...saved.keys()]).toEqual([SECOND]);
  });

  it("gives up on a poll that outlasts the run without deleting it", async () => {
    // The database never answers, and the time limit's timer fires almost at once.
    const started = NOW - 39_990;
    m.command.mockImplementation(() => new Promise(() => {}));
    hurryTimers();
    const result = await replayBackup(SOURCE, started);
    expect(result).toMatchObject({ loaded: 0, failed: 0, more: true });
    expect(saved.size).toBe(2);
    expect(m.release).toHaveBeenCalledWith("lease");
  });

  it("lets go of the lease when a delete stalls, and leaves that poll saved", async () => {
    stallDelete = true;
    hurryTimers();
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 0, failed: 0, more: true });
    expect(saved.size).toBe(2);
    expect(m.release).toHaveBeenCalledWith("lease");
  });

  it("hands back a lease that is granted too late to use", async () => {
    const { promise, resolve: grant } = Promise.withResolvers<string>();
    m.claim.mockReturnValue(promise);
    hurryTimers();
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 0, more: true });
    expect(m.command).not.toHaveBeenCalled();
    grant("late-lease");
    await vi.waitFor(() => expect(m.release).toHaveBeenCalledWith("late-lease"));
  });

  it("loads the trips when the vehicle feed beside them is malformed", async () => {
    vehicles.set(FIRST, '{"entity":[null]}');
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 2, failed: 0 });
  });

  it("discards a damaged trip feed, which holds nothing to store", async () => {
    saved = new Map([[FIRST, '{"response":{"ent']]);
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 1, rows: 0, failed: 0 });
    expect(saved.size).toBe(0);
    expect(m.command).not.toHaveBeenCalled();
  });

  it.each([null, "unleased"])("leaves everything saved when the lease answers %s", async (l) => {
    m.claim.mockResolvedValue(l);
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 0, more: true });
    expect(saved.size).toBe(2);
    expect(m.command).not.toHaveBeenCalled();
  });

  it("takes no lease and records nothing when there is nothing saved", async () => {
    saved.clear();
    expect(await replayBackup(SOURCE)).toMatchObject({ loaded: 0, more: false });
    expect(m.claim).not.toHaveBeenCalled();
    expect(m.record).not.toHaveBeenCalled();
  });

  it("clears the live poll's memory of its last writes", async () => {
    const reset = vi.spyOn(memo, "reset");
    await replayBackup(SOURCE);
    expect(reset).toHaveBeenCalled();
    expect(memo).toBe((globalThis as unknown as { atPollMemo: unknown }).atPollMemo);
  });
});

describe("summariseDays", () => {
  /** 00:30 in Auckland on 21 December, still the service day of the 20th. */
  const NIGHT = Date.parse("2026-12-20T11:30:00Z");
  const OLD = "backup-day:2026-12-18";

  it("summarises an earlier day the replay touched, once, in the quiet hours", async () => {
    await replayBackup(SOURCE);
    await summariseDays();
    expect(m.aggregateDay).not.toHaveBeenCalled();
    vi.setSystemTime(NIGHT);
    await summariseDays();
    expect(m.aggregateDay.mock.calls.map((c) => c[1] as string)).toEqual(["2026-12-18"]);
    expect(m.settings.size).toBe(0);
    await summariseDays();
    expect(m.aggregateDay).toHaveBeenCalledTimes(1);
  });

  it("leaves the running day and the last finished one to the nightly job", async () => {
    m.settings.set("backup-day:2026-12-19", "v");
    m.settings.set("backup-day:2026-12-20", "v");
    vi.setSystemTime(NIGHT);
    await summariseDays();
    expect(m.aggregateDay).not.toHaveBeenCalled();
    expect(m.settings.size).toBe(0);
  });

  it("starts no further day once the nightly jobs are due", async () => {
    m.settings.set("backup-day:2026-12-17", "v");
    m.settings.set(OLD, "v");
    vi.setSystemTime(NIGHT);
    m.aggregateDay.mockImplementationOnce(() => {
      vi.setSystemTime(NIGHT + 91 * 60_000);
      return Promise.resolve({ aggregated: 5, failures: {} });
    });
    await summariseDays();
    expect(m.aggregateDay).toHaveBeenCalledTimes(1);
    expect([...m.settings.keys()]).toEqual([OLD]);
  });

  it("keeps a day that gained rows while it was being summarised", async () => {
    m.settings.set(OLD, "v1");
    vi.setSystemTime(NIGHT);
    m.aggregateDay.mockImplementationOnce(() => {
      m.settings.set(OLD, "v2");
      return Promise.resolve({ aggregated: 5, failures: {} });
    });
    await summariseDays();
    expect(m.settings.get(OLD)).toBe("v2");
  });

  it("keeps a failed day and waits half an hour before trying again", async () => {
    m.settings.set(OLD, "v");
    m.aggregateDay.mockResolvedValueOnce({ aggregated: 5, failures: { hourly: "boom" } });
    vi.setSystemTime(NIGHT);
    await summariseDays();
    expect(m.settings.size).toBe(1);
    vi.setSystemTime(NIGHT + 29 * 60_000);
    await summariseDays();
    expect(m.aggregateDay).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NIGHT + 31 * 60_000);
    await summariseDays();
    expect(m.aggregateDay).toHaveBeenCalledTimes(2);
    expect(m.settings.size).toBe(0);
  });
});
