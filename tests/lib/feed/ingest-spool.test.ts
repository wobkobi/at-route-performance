// tests/lib/feed/ingest-spool.test.ts
// Unit tests for the outage spool: what gets held, what gets replayed, the two
// ways a batch leaves the spool without being replayed (too old, unreadable), the
// pruning that keeps an outage from filling the volume, and
// when the spool is worth listing at all, since the spool is empty except after
// an outage. Each test gets a fresh temp directory as SPOOL_DIR.
import type { RecordedRun } from "@/lib/feed/ingest-run";
import {
  beforeDeadline,
  drainSpool,
  LATE,
  MAX_DRAIN_PER_RUN,
  MAX_SPOOL_BATCHES,
  newPollHold,
  noteOutage,
  POLL_BUDGET_MS,
  spoolEnabled,
  spoolMayHold,
  spoolWrites,
  within,
  writeOrHold,
  type PollHold,
  type SpooledWrite,
} from "@/lib/feed/ingest-spool";
import { gzipSync } from "fflate";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const WRITES: SpooledWrite[] = [
  { kind: "arrivals", docs: [{ tripId: "t1" }, { tripId: "t2" }] },
  { kind: "insert", collection: "TripDelay", docs: [{ tripId: "t1" }] },
];

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "spool-"));
  process.env.SPOOL_DIR = dir;
});

afterEach(async () => {
  delete process.env.SPOOL_DIR;
  await rm(dir, { recursive: true, force: true });
});

/**
 * Place a batch file in the spool directory, gzipped as the spool writes it.
 * @param name - The file name; the drain sorts by it, so it sets replay order.
 * @param body - The batch's writes, or raw text to stand in for a corrupt batch.
 * @param ageMs - How long ago the file was last modified.
 */
async function placeBatch(name: string, body: SpooledWrite[] | string, ageMs = 0): Promise<void> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const file = path.join(dir, name);
  await writeFile(file, gzipSync(new TextEncoder().encode(text)));
  if (ageMs > 0) {
    const at = new Date(Date.now() - ageMs);
    await utimes(file, at, at);
  }
}

/**
 * A one-write batch tagged so a test can tell which batch a replay received.
 * @param tag - Trip id carried by the batch's single arrival.
 * @returns The batch.
 */
function tagged(tag: string): SpooledWrite[] {
  return [{ kind: "arrivals", docs: [{ tripId: tag }] }];
}

describe("without a store configured", () => {
  beforeEach(() => {
    delete process.env.SPOOL_DIR;
  });

  it("is off, and every call is a no-op", async () => {
    expect(spoolEnabled()).toBe(false);
    await expect(spoolWrites(WRITES)).resolves.toBe(false);
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>();
    await expect(drainSpool(replay)).resolves.toEqual({
      replayed: 0,
      rows: 0,
      dropped: 0,
      stoppedEarly: false,
      pending: false,
    });
    expect(replay).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("never asks for a drain, whatever the run stamps say", () => {
    expect(spoolMayHold(null)).toBe(false);
    expect(
      spoolMayHold({ startedAt: new Date(0), completedAt: new Date(0), spoolPending: true }),
    ).toBe(false);
  });
});

describe("spoolWrites", () => {
  it("stores each batch under a name no other poll can take", async () => {
    expect(await spoolWrites(WRITES)).toBe(true);
    expect(await spoolWrites(WRITES)).toBe(true);
    // Two polls in the same millisecond still get a file each: a write to a name
    // already taken would overwrite it, and polls overlap.
    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    expect(new Set(files).size).toBe(2);
    expect(files.every((f) => f.endsWith(".json.gz"))).toBe(true);
  });

  it("creates the directory on first write", async () => {
    const nested = path.join(dir, "missing");
    process.env.SPOOL_DIR = nested;
    expect(await spoolWrites(WRITES)).toBe(true);
    expect(await readdir(nested)).toHaveLength(1);
  });

  it("holds nothing when there is nothing to hold", async () => {
    await expect(spoolWrites([])).resolves.toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  it("reports a failed store rather than throwing", async () => {
    // Throwing here would turn one lost poll into a failed run. A regular file
    // where the directory should be makes the write fail.
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "");
    process.env.SPOOL_DIR = blocker;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(spoolWrites(WRITES)).resolves.toBe(false);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe("writeOrHold", () => {
  /** What the driver throws when mongod is stopped. */
  const UNREACHABLE = new Error("Server selection timeout: No available servers");
  const [ARRIVALS, TRIPS] = WRITES as [SpooledWrite, SpooledWrite];

  /**
   * A hold already marked down, as a poll has once it stops calling the database.
   * @param writes - What it has held so far.
   * @returns The hold.
   */
  function downHold(writes: SpooledWrite[] = []): PollHold {
    return { ...newPollHold(Date.now()), writes, down: true };
  }

  it("passes a landed write through and holds nothing", async () => {
    const hold = newPollHold(Date.now());
    await expect(writeOrHold(() => Promise.resolve(5), ARRIVALS, hold)).resolves.toBe(5);
    expect(hold).toMatchObject({ writes: [], down: false });
  });

  it("holds a write the database was not up to take, and marks the poll down", async () => {
    const hold = newPollHold(Date.now());
    await expect(writeOrHold(() => Promise.reject(UNREACHABLE), ARRIVALS, hold)).resolves.toBe(0);
    expect(hold).toMatchObject({ writes: [ARRIVALS], down: true });
  });

  it("holds a write still running at the deadline, and marks the poll down", async () => {
    // A slow database never throws: the write just hangs, and the scheduler
    // giving up on the request does not stop the handler, so the deadline is the
    // only thing that can get its rows to the spool.
    const hold: PollHold = { writes: [], down: false, deadline: Date.now() + 20 };
    /**
     * A write against a database too slow to answer.
     * @returns A promise that never settles.
     */
    const hangs = (): Promise<number> => new Promise(() => {});
    await expect(writeOrHold(hangs, ARRIVALS, hold)).resolves.toBe(0);
    expect(hold).toMatchObject({ writes: [ARRIVALS], down: true });
  });

  it("never starts a write once the deadline has passed", async () => {
    const hold: PollHold = { writes: [], down: false, deadline: Date.now() - 1 };
    const attempt = vi.fn(() => Promise.resolve(1));
    await expect(writeOrHold(attempt, TRIPS, hold)).resolves.toBe(0);
    expect(attempt).not.toHaveBeenCalled();
    expect(hold).toMatchObject({ writes: [TRIPS], down: true });
  });

  it("holds every later write without trying it once the poll is down", async () => {
    // Each try against a stopped mongod waits out a 30s server selection, so a
    // poll that kept trying would run past its slot before reaching the spool.
    const hold = downHold([ARRIVALS]);
    const attempt = vi.fn(() => Promise.resolve(1));
    await expect(writeOrHold(attempt, TRIPS, hold)).resolves.toBe(0);
    expect(attempt).not.toHaveBeenCalled();
    expect(hold.writes).toEqual([ARRIVALS, TRIPS]);
  });

  it("fails the run on a write that failed on its own merits", async () => {
    const hold = newPollHold(Date.now());
    const bad = new Error("TripDelay insert: 1 entry failed, first (code 121): validation");
    await expect(writeOrHold(() => Promise.reject(bad), TRIPS, hold)).rejects.toBe(bad);
    expect(hold).toMatchObject({ writes: [], down: false });
  });

  it("holds nothing without a store, so the rows are lost loudly", async () => {
    delete process.env.SPOOL_DIR;
    const hold = downHold();
    await expect(writeOrHold(() => Promise.reject(UNREACHABLE), ARRIVALS, hold)).rejects.toBe(
      UNREACHABLE,
    );
    expect(hold.writes).toEqual([]);
  });
});

describe("within", () => {
  it("returns the result of a call that settles in time", async () => {
    await expect(within(() => Promise.resolve(7), 1_000)).resolves.toBe(7);
  });

  it("returns LATE for a call still running when time runs out", async () => {
    await expect(within(() => new Promise(() => {}), 10)).resolves.toBe(LATE);
  });

  it("passes on a rejection that arrives in time", async () => {
    const err = new Error("refused");
    await expect(within(() => Promise.reject(err), 1_000)).rejects.toBe(err);
  });

  it("swallows a rejection that arrives after time ran out", async () => {
    // Left unhandled, the late rejection would crash the process the next poll
    // runs on; vitest fails the test on one, so passing proves it.
    /**
     * A call that fails only after the caller stopped waiting.
     * @returns A promise that rejects after 30ms.
     */
    const late = (): Promise<never> =>
      new Promise((_, reject) => setTimeout(() => reject(new Error("too late")), 30));
    await expect(within(late, 5)).resolves.toBe(LATE);
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe("beforeDeadline", () => {
  it("leaves the poll up when the call settles in time", async () => {
    const hold = newPollHold(Date.now());
    await expect(beforeDeadline(() => Promise.resolve("ok"), hold)).resolves.toBe("ok");
    expect(hold.down).toBe(false);
  });

  it("marks the poll down when the call runs out of time", async () => {
    const hold: PollHold = { writes: [], down: false, deadline: Date.now() + 10 };
    await expect(beforeDeadline(() => new Promise(() => {}), hold)).resolves.toBe(LATE);
    expect(hold.down).toBe(true);
  });

  it("gives every poll the same budget from its own start", () => {
    expect(newPollHold(1_000).deadline).toBe(1_000 + POLL_BUDGET_MS);
    // Inside the two-minute cadence, so the lease is free before the next poll.
    expect(POLL_BUDGET_MS).toBeLessThan(120_000);
  });
});

describe("noteOutage", () => {
  it("marks the poll down only for a database that cannot be reached", () => {
    const hold = newPollHold(Date.now());
    noteOutage(hold, new Error("E11000 duplicate key error collection: setting"));
    expect(hold.down).toBe(false);
    noteOutage(hold, new Error("connect ECONNREFUSED 127.0.0.1:27019"));
    expect(hold.down).toBe(true);
  });
});

describe("drainSpool", () => {
  it("replays oldest first and deletes what landed", async () => {
    // Written newest first, so the order replayed comes from the store's sorted
    // listing rather than the order the files were written.
    await placeBatch("b.json.gz", tagged("b"));
    await placeBatch("a.json.gz", tagged("a"));
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>().mockResolvedValue(3);

    const result = await drainSpool(replay);

    expect(result).toEqual({
      replayed: 2,
      rows: 6,
      dropped: 0,
      stoppedEarly: false,
      pending: false,
    });
    // Sorted by name, which leads with the timestamp, so a goes first.
    expect(replay.mock.calls.map(([w]) => w)).toEqual([tagged("a"), tagged("b")]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("passes the stored writes through unchanged", async () => {
    expect(await spoolWrites(WRITES)).toBe(true);
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>().mockResolvedValue(1);

    await drainSpool(replay);

    expect(replay).toHaveBeenCalledWith(WRITES);
  });

  it("replays only batch files, leaving anything else in the directory alone", async () => {
    await spoolWrites(WRITES);
    await writeFile(path.join(dir, "notes.txt"), "not a batch");
    await writeFile(path.join(dir, "0001.json.gz.tmp"), "half written");
    const replay = vi.fn((w: SpooledWrite[]) => Promise.resolve(w.length));

    const out = await drainSpool(replay);

    expect(replay).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ replayed: 1, rows: 2, dropped: 0, pending: false });
    expect((await readdir(dir)).sort()).toEqual(["0001.json.gz.tmp", "notes.txt"]);
  });

  it("stops at the first refused batch and leaves it in place", async () => {
    // The database being down is why the batch exists; the next one would fail
    // the same way, and a batch deleted after a failed replay is data lost.
    await placeBatch("a.json.gz", tagged("a"));
    await placeBatch("b.json.gz", tagged("b"));
    await placeBatch("c.json.gz", tagged("c"));
    const replay = vi
      .fn<(w: SpooledWrite[]) => Promise<number>>()
      .mockResolvedValueOnce(2)
      .mockRejectedValue(new Error("Can't reach database server at `nas.local:27019`"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await drainSpool(replay).finally(() => error.mockRestore());

    expect(result.replayed).toBe(1);
    expect(result.rows).toBe(2);
    expect(result.stoppedEarly).toBe(true);
    // The two it could not replay are still there, so the next run must ask again
    // rather than wait for a gap in the run stamps to prompt it.
    expect(result.pending).toBe(true);
    expect(replay).toHaveBeenCalledTimes(2);
    // Only the batch that actually landed is gone.
    expect((await readdir(dir)).sort()).toEqual(["b.json.gz", "c.json.gz"]);
  });

  it("drops a batch too old to be worth replaying, without reading it", async () => {
    // A valid batch, so only the file-time check can explain it not replaying.
    const twoDays = 2 * 24 * 60 * 60 * 1000;
    await placeBatch("old.json.gz", tagged("old"), twoDays);
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>();

    const result = await drainSpool(replay);

    expect(result).toEqual({
      replayed: 0,
      rows: 0,
      dropped: 1,
      stoppedEarly: false,
      pending: false,
    });
    expect(replay).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("drops an unreadable batch instead of retrying it forever", async () => {
    await placeBatch("bad.json.gz", "not json");
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>();

    const result = await drainSpool(replay);

    expect(result.dropped).toBe(1);
    expect(result.stoppedEarly).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps a batch it cannot read, rather than taking it as gone", async () => {
    // A directory with a batch name: readFile fails with EISDIR, standing in for
    // a permissions or I/O error. Only a missing file may be dropped.
    await mkdir(path.join(dir, "0001-abcd.json.gz"));
    const replay = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const out = await drainSpool(replay).finally(() => error.mockRestore());

    expect(replay).not.toHaveBeenCalled();
    expect(out).toMatchObject({ dropped: 0, stoppedEarly: true, pending: true });
    expect(await readdir(dir)).toEqual(["0001-abcd.json.gz"]);
  });

  it("drains nothing from a directory that does not exist yet", async () => {
    process.env.SPOOL_DIR = path.join(dir, "missing");
    const out = await drainSpool(vi.fn());
    expect(out).toEqual({
      replayed: 0,
      rows: 0,
      dropped: 0,
      stoppedEarly: false,
      pending: false,
    });
  });

  it("gives up quietly when the spool itself cannot be listed", async () => {
    // A regular file where the directory should be makes readdir fail with
    // ENOTDIR, which unlike a missing directory is not an empty spool.
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "");
    process.env.SPOOL_DIR = blocker;
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(drainSpool(replay).finally(() => error.mockRestore())).resolves.toEqual({
      replayed: 0,
      rows: 0,
      dropped: 0,
      stoppedEarly: false,
      // Nothing was read, so nothing is ruled out.
      pending: true,
    });
    expect(replay).not.toHaveBeenCalled();
  });

  it("reports more waiting when the listing came back full", async () => {
    // The listing is capped, so a full page cannot rule out a batch behind it.
    // Saying so is what stops a drain stalling after a long outage.
    for (let i = 0; i <= MAX_DRAIN_PER_RUN; i++) {
      await placeBatch(`${String(i).padStart(2, "0")}.json.gz`, tagged(String(i)));
    }
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>().mockResolvedValue(1);

    const result = await drainSpool(replay);

    expect(result.replayed).toBe(MAX_DRAIN_PER_RUN);
    expect(result.stoppedEarly).toBe(false);
    expect(result.pending).toBe(true);
    expect(await readdir(dir)).toEqual([`${String(MAX_DRAIN_PER_RUN).padStart(2, "0")}.json.gz`]);
  });
});

describe("spoolMayHold", () => {
  // Every run that asks costs a directory listing, and the spool is empty except
  // after an outage, so the default answer has to be no.
  const NOW = Date.parse("2026-09-25T10:00:00Z");

  /**
   * A run stamp that landed a given time ago.
   * @param agoMs - How long before NOW the run finished.
   * @param spoolPending - Whether it left batches behind.
   * @returns The stamp.
   */
  function stamp(agoMs: number, spoolPending = false): RecordedRun {
    const at = new Date(NOW - agoMs);
    return { startedAt: at, completedAt: at, spoolPending };
  }

  it("says no on a healthy cadence", () => {
    // A poll runs every two minutes, so the previous stamp is always about that
    // old by the time the next one asks.
    expect(spoolMayHold(stamp(120_000), NOW)).toBe(false);
    expect(spoolMayHold(stamp(179_000), NOW)).toBe(false);
  });

  it("says yes once a poll has gone unrecorded", () => {
    // A poll that could not reach the database could not record itself either, so
    // a stamp older than a cycle and a half is the evidence a batch is held.
    expect(spoolMayHold(stamp(181_000), NOW)).toBe(true);
    expect(spoolMayHold(stamp(3_600_000), NOW)).toBe(true);
  });

  it("says yes while the last run reports batches still waiting", () => {
    // A drain is capped per run, so a fresh stamp does not mean an empty spool.
    expect(spoolMayHold(stamp(10_000, true), NOW)).toBe(true);
  });

  it("says yes when nothing has been recorded at all", () => {
    expect(spoolMayHold(null, NOW)).toBe(true);
  });
});

describe("pruning", () => {
  const twoDays = 2 * 24 * 60 * 60 * 1000;

  it("prunes expired batches on each spool write, keeping the new one", async () => {
    await placeBatch("0000-old.json.gz", tagged("old"), twoDays);
    await placeBatch("0001-old.json.gz", tagged("old"), twoDays);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await spoolWrites(WRITES)).toBe(true);

    warn.mockRestore();
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]?.startsWith("0000")).toBe(false);
  });

  it("keeps no more than the cap, dropping the oldest first", { timeout: 30_000 }, async () => {
    // Fresh batches, so only the count can explain the drop. One body, written a
    // hundred files at a time, keeps the setup well inside the timeout on a busy
    // machine; a setup still running past it would write into the next test's dir.
    const body = gzipSync(new TextEncoder().encode(JSON.stringify(tagged("x"))));
    const names = Array.from(
      { length: MAX_SPOOL_BATCHES },
      (_, i) => `0-${String(i).padStart(4, "0")}.json.gz`,
    );
    for (let i = 0; i < names.length; i += 100) {
      await Promise.all(names.slice(i, i + 100).map((n) => writeFile(path.join(dir, n), body)));
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await spoolWrites(WRITES)).toBe(true);

    warn.mockRestore();
    const files = (await readdir(dir)).sort();
    expect(files).toHaveLength(MAX_SPOOL_BATCHES);
    expect(files).not.toContain("0-0000.json.gz");
    expect(files).toContain("0-0001.json.gz");
  });

  it("clears every expired batch before taking its replay slots", async () => {
    // More stale batches than one drain's slots, ahead of two worth replaying:
    // pruned one slot at a time, the fresh ones would wait two more polls.
    for (let i = 0; i < MAX_DRAIN_PER_RUN + 2; i++) {
      await placeBatch(`0-${String(i).padStart(2, "0")}.json.gz`, tagged("stale"), twoDays);
    }
    await placeBatch("1-a.json.gz", tagged("a"));
    await placeBatch("1-b.json.gz", tagged("b"));
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>().mockResolvedValue(1);

    const result = await drainSpool(replay);

    expect(result).toEqual({
      replayed: 2,
      rows: 2,
      dropped: MAX_DRAIN_PER_RUN + 2,
      stoppedEarly: false,
      pending: false,
    });
    expect(replay.mock.calls.map(([w]) => w)).toEqual([tagged("a"), tagged("b")]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("discards a batch that will not decompress and replays the one behind it", async () => {
    await writeFile(path.join(dir, "0-bad.json.gz"), "not gzip at all");
    await placeBatch("1-good.json.gz", tagged("good"));
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>().mockResolvedValue(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await drainSpool(replay).finally(() => warn.mockRestore());

    expect(result).toMatchObject({ replayed: 1, dropped: 1, stoppedEarly: false });
    expect(replay).toHaveBeenCalledWith(tagged("good"));
    expect(await readdir(dir)).toEqual([]);
  });

  it("discards a batch that parses to something other than a list of writes", async () => {
    await placeBatch("0-object.json.gz", '{"kind":"arrivals"}');
    const replay = vi.fn<(w: SpooledWrite[]) => Promise<number>>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await drainSpool(replay).finally(() => warn.mockRestore());

    expect(result).toMatchObject({ replayed: 0, dropped: 1, stoppedEarly: false });
    expect(replay).not.toHaveBeenCalled();
  });

  it("removes a temp file abandoned mid-write, but not one still being written", async () => {
    const stale = path.join(dir, "0-dead.json.gz.tmp");
    await writeFile(stale, "half written");
    const at = new Date(Date.now() - 60 * 60_000);
    await utimes(stale, at, at);
    await writeFile(path.join(dir, "1-live.json.gz.tmp"), "being written");

    await drainSpool(vi.fn());

    expect(await readdir(dir)).toEqual(["1-live.json.gz.tmp"]);
  });
});
