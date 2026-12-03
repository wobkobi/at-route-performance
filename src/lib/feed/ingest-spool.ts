// src/lib/feed/ingest-spool.ts
// Holding pen for writes the database was not up to take. AT's realtime feed is
// a snapshot of one moment and nothing re-fetches it, so a batch that cannot be
// written now is lost unless it is kept somewhere that is not the database -
// which rules out the database itself. That somewhere is the directory named by
// `SPOOL_DIR`, on a volume that outlives the container.
//
// Replaying a batch is safe by construction: the inserts run `ordered: false`
// with duplicate keys ignored, and the arrival writes are upserts keyed on the
// stop visit. A batch that partly landed before the outage no-ops on replay.

import { isDatabaseUnreachableError } from "@/lib/db";
import type { RecordedRun } from "@/lib/feed/ingest-run";
import { MS_PER_DAY } from "@/lib/time/service-day";
import { gunzipSync, gzipSync } from "fflate";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Batches replayed per run. The scheduler fires every two minutes and a poll
 * already takes 2.6s at the median, so a drain that ran unbounded after a long
 * outage would collide with the next poll rather than catch up sooner.
 */
export const MAX_DRAIN_PER_RUN = 8;

/**
 * A batch older than this is dropped unreplayed. An outage measured in days is
 * a hole in the archive either way, and replaying stale predictions on top of
 * whatever the nightly aggregate has since settled is worse than the gap.
 */
const MAX_AGE_MS = MS_PER_DAY;

/**
 * Most batches the spool keeps, whatever their age. One poll holds at most one
 * batch every two minutes, so a day of outage is about 720 and the age limit
 * alone keeps the directory near that. This is the backstop for a cadence gone
 * wrong (a scheduler firing in a loop), so the volume cannot fill.
 */
export const MAX_SPOOL_BATCHES = 1_000;

/**
 * A `.tmp` file older than this is a put that died between its write and its
 * rename (a container killed mid-write), never to be finished. A live put
 * takes milliseconds, so ten minutes cannot catch one in progress.
 */
const STALE_TMP_MS = 10 * 60_000;

/**
 * A run stamp older than this means a poll went unrecorded, so the spool may hold
 * what that poll could not write. One and a half of the two-minute cadence: a
 * cron firing a little late must not read as a missed poll, and a wider window
 * would leave a held batch waiting longer for its replay.
 */
const MISSED_RUN_MS = 180_000;

/**
 * How long a poll may spend on database calls before it holds what is left and
 * finishes. Under the two-minute cadence on purpose: a poll that ends inside its
 * own slot has released the lease before the next one fires, so a slow database
 * costs a spooled batch rather than a skipped poll. The 40s of slack covers the
 * spool put and the bounded lease release, with room to spare: the scheduler
 * fires each poll half a second into its minute.
 */
export const POLL_BUDGET_MS = 80_000;

/** Returned in place of a result by a call still running when its time ran out. */
export const LATE = Symbol("late");

/** One write held back from a poll, in the shape the replay re-issues it. */
export type SpooledWrite =
  | { kind: "insert"; collection: string; docs: Record<string, unknown>[] }
  | { kind: "arrivals"; docs: unknown[] };

/** What one poll could not write, and whether it has stopped calling the database. */
export interface PollHold {
  /** Writes held back, in the order to replay them. */
  writes: SpooledWrite[];
  /**
   * Set by the first call that finds the database unreachable, or that is still
   * running at the deadline. Once set, the poll stops calling the database: a
   * call against a stopped mongod waits out the driver's 30s server selection
   * and a write retries that five times, and a slow one never throws at all, so
   * a poll that kept trying would run for minutes, past the scheduler's request
   * timeout and into the polls after it, before it reached the spool.
   */
  down: boolean;
  /** Epoch ms after which no further database call starts. */
  deadline: number;
}

/**
 * A fresh hold for a poll.
 * @param startedAt - Epoch ms the poll started.
 * @returns An empty hold whose deadline is {@link POLL_BUDGET_MS} after the start.
 */
export function newPollHold(startedAt: number): PollHold {
  return { writes: [], down: false, deadline: startedAt + POLL_BUDGET_MS };
}

/** What a drain did, for the run's log line. */
export interface DrainResult {
  replayed: number;
  rows: number;
  dropped: number;
  /** True when the database was still down, so the rest was left for next time. */
  stoppedEarly: boolean;
  /** True when the spool may still hold batches, so a later run must drain again. */
  pending: boolean;
}

/** One held batch as a listing returns it. */
interface SpoolEntry {
  /** The key the store reads and deletes the batch by. */
  pathname: string;
  uploadedAt: Date;
}

/** Where held batches live: the four operations the spool needs and nothing else. */
interface SpoolStore {
  put(name: string, body: Buffer): Promise<void>;
  /** Up to `limit` batches; the drain sorts them, so the order here is free. */
  list(limit: number): Promise<SpoolEntry[]>;
  /** The batch's gzipped body, or null when it is gone. */
  read(pathname: string): Promise<Uint8Array | null>;
  del(pathname: string): Promise<void>;
  /**
   * Delete batches modified before `cutoff` (epoch ms), the oldest beyond
   * `keep`, and abandoned `.tmp` files; resolves to the batches deleted.
   */
  prune(cutoff: number, keep: number): Promise<number>;
}

/** Suffix every batch file carries; anything else in the directory is not a batch. */
const BATCH_EXT = ".json.gz";

/** Suffix of a batch still being written; the rename drops it once the write is complete. */
const TMP_EXT = ".tmp";

/**
 * The directory's entries, with a missing directory read as empty: nothing has
 * been held since the volume was created.
 * @param dir - The spool directory.
 * @returns The entry names.
 */
async function listDir(dir: string): Promise<string[]> {
  return readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
}

/**
 * A local directory, one file per batch. Each file is written under a `.tmp`
 * name and renamed into place, so a drain running beside a poll never reads a
 * batch that is half written. The modification time, which the rename keeps,
 * is the batch's `uploadedAt`.
 * @param dir - The directory, created on first write.
 * @returns The store.
 */
function dirStore(dir: string): SpoolStore {
  /**
   * The file a key names. basename keeps every key inside the directory,
   * whatever a caller passes.
   * @param name - The batch key.
   * @returns Its path under the spool directory.
   */
  const file = (name: string): string => path.join(dir, path.basename(name));
  return {
    /**
     * Write a batch, with a random suffix so overlapping polls never share a file.
     * @param name - Timestamped file name ending in {@link BATCH_EXT}.
     * @param body - The gzipped batch.
     */
    async put(name, body) {
      await mkdir(dir, { recursive: true });
      const target = file(
        name.replace(BATCH_EXT, `-${randomBytes(4).toString("hex")}${BATCH_EXT}`),
      );
      await writeFile(`${target}${TMP_EXT}`, body);
      await rename(`${target}${TMP_EXT}`, target);
    },
    /**
     * List the oldest batches by name. A missing directory is an empty spool:
     * nothing has been held since the volume was created.
     * @param limit - Most to return.
     * @returns The batch files, `.tmp` and anything else left out.
     */
    async list(limit) {
      const names = await listDir(dir);
      const batches = names
        .filter((n) => n.endsWith(BATCH_EXT))
        .sort()
        .slice(0, limit);
      return Promise.all(
        batches.map(async (n) => ({ pathname: n, uploadedAt: (await stat(file(n))).mtime })),
      );
    },
    /**
     * Read a batch file.
     * @param pathname - The file name.
     * @returns The gzipped body, or null when it is gone.
     */
    async read(pathname) {
      return readFile(file(pathname)).catch((err: NodeJS.ErrnoException) => {
        // Only a missing file is "gone"; drainSpool deletes a batch it reads as gone,
        // so any other failure (permissions, I/O) must throw and leave it for a retry.
        if (err.code === "ENOENT") return null;
        throw err;
      });
    },
    /**
     * Delete a batch file; one already gone is not an error.
     * @param pathname - The file name.
     */
    async del(pathname) {
      await rm(file(pathname), { force: true });
    },
    /**
     * Prune by count, then by age, then the abandoned temp files. Names sort
     * oldest first (the timestamp leads), so the age pass stats from the front
     * and stops at the first batch still young enough: on a healthy spool that
     * is one stat, or none at all when the directory is empty.
     * @param cutoff - Epoch ms; a batch modified before it is deleted.
     * @param keep - Most batches to keep, newest first.
     * @returns Batches deleted.
     */
    async prune(cutoff, keep) {
      const names = await listDir(dir);
      const batches = names.filter((n) => n.endsWith(BATCH_EXT)).sort();
      const overCap = Math.max(0, batches.length - keep);
      let removed = 0;
      for (const [i, n] of batches.entries()) {
        if (i >= overCap) {
          const info = await stat(file(n)).catch(() => null);
          if (!info || info.mtimeMs >= cutoff) break;
        }
        await rm(file(n), { recursive: true, force: true });
        removed += 1;
      }
      const tmpCutoff = Date.now() - STALE_TMP_MS;
      for (const n of names.filter((x) => x.endsWith(TMP_EXT))) {
        const info = await stat(file(n)).catch(() => null);
        if (info && info.mtimeMs < tmpCutoff) await rm(file(n), { force: true });
      }
      return removed;
    },
  };
}

/**
 * Prune the spool, logging rather than throwing: a prune that fails costs disk
 * space for a while, and must not cost the poll or the drain that called it.
 * @param store - The store to prune.
 * @returns Batches deleted, or 0 when the prune failed.
 */
async function pruneSpool(store: SpoolStore): Promise<number> {
  try {
    return await store.prune(Date.now() - MAX_AGE_MS, MAX_SPOOL_BATCHES);
  } catch (err) {
    console.error("[SPOOL] Could not prune the spool", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/**
 * The configured spool store: the `SPOOL_DIR` directory, set on the container,
 * where the volume outlives the process.
 * @returns The store, or null when `SPOOL_DIR` is unset.
 */
function spoolStore(): SpoolStore | null {
  return process.env.SPOOL_DIR ? dirStore(process.env.SPOOL_DIR) : null;
}

/**
 * Whether a spool store is configured. Without one, every spool call is a
 * no-op: the rows are lost and the run fails loudly, which is the right outcome
 * for a dev machine or a test with no spool directory.
 * @returns True when `SPOOL_DIR` is set.
 */
export function spoolEnabled(): boolean {
  return spoolStore() !== null;
}

/**
 * Hold a poll's writes for a later run. Spooling is best effort: if the disk
 * write fails too, the rows are gone, and saying so in the log is all that is
 * left to do - throwing here would replace one lost poll with a failed run.
 *
 * Each write also prunes what has aged out, so an outage that outlasts
 * {@link MAX_AGE_MS} keeps a rolling day on disk rather than growing until the
 * database returns, and never more than {@link MAX_SPOOL_BATCHES} batches.
 * @param writes - The writes the database refused, in the order to replay them.
 * @returns True when the batch was stored.
 */
export async function spoolWrites(writes: SpooledWrite[]): Promise<boolean> {
  const store = spoolStore();
  if (!store || writes.length === 0) return false;
  try {
    const body = Buffer.from(gzipSync(new TextEncoder().encode(JSON.stringify(writes))));
    // The timestamp leads the name so a listing sorts oldest first. Each store
    // adds a random suffix, and that is not decoration: polls do overlap - one
    // takes 53s at p99 against a 120s cadence - so two of them holding a batch
    // at once must not land on the same name.
    await store.put(`${new Date().toISOString().replace(/[:.]/g, "-")}${BATCH_EXT}`, body);
    const pruned = await pruneSpool(store);
    if (pruned > 0) console.warn("[SPOOL] Pruned expired batches", { pruned });
    return true;
  } catch (err) {
    console.error("[SPOOL] Could not hold the batch", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Note a failed database call, marking the poll down when the failure says the
 * database is unreachable. Any other failure leaves the poll as it was: a bad
 * document or a failed validation says nothing about whether the next call
 * will land.
 * @param hold - The poll's hold.
 * @param err - The thrown value.
 */
export function noteOutage(hold: PollHold, err: unknown): void {
  if (isDatabaseUnreachableError(err)) hold.down = true;
}

/**
 * Give a call at most `ms` to settle. The call is not cancelled when time runs
 * out - Prisma's raw commands take no abort signal - so it carries on in the
 * background, and a rejection it settles with later is swallowed rather than
 * left unhandled.
 * @param run - Starts the call.
 * @param ms - How long to wait for it.
 * @returns The call's result, or {@link LATE} when it was still running.
 */
export async function within<T>(run: () => Promise<T>, ms: number): Promise<T | typeof LATE> {
  const work = run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
  });
  try {
    const out = await Promise.race([work, late]);
    if (out === LATE) work.catch(() => {});
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Make a database call only if the poll has time left, and stop waiting on it
 * at the deadline. Either way out of time marks the poll down, so every later
 * call is skipped too. A call already past the deadline is never started.
 * @param run - Starts the call.
 * @param hold - The poll's hold, marked down when time runs out.
 * @returns The call's result, or {@link LATE} when it ran out of time.
 */
export async function beforeDeadline<T>(
  run: () => Promise<T>,
  hold: PollHold,
): Promise<T | typeof LATE> {
  const left = hold.deadline - Date.now();
  const out = left > 0 ? await within(run, left) : LATE;
  if (out === LATE) hold.down = true;
  return out;
}

/**
 * Run a write, or hold it back for a later run when the database is
 * unreachable or too slow to take it before the poll's deadline. Only those are
 * held: a write that failed on its own merits would fail the same way on replay,
 * so it still fails the run and gets seen. Once the poll is down, the write is
 * held without being tried at all, which is what keeps the poll inside its
 * two-minute slot.
 *
 * A write that missed the deadline may still land afterwards. Replaying it is
 * harmless, since the inserts ignore duplicates and the arrival writes are
 * upserts; the one cost is that a late upsert can put back a prediction a newer
 * write already replaced, until the next poll writes the visit again.
 *
 * Without a spool store nothing is held: the write is tried and its failure
 * thrown, so the rows are lost loudly rather than parked somewhere that does
 * not exist.
 * @param attempt - Issues the write.
 * @param held - The same write in the shape the replay re-issues it.
 * @param hold - The poll's hold, which collects the write when it is held.
 * @returns Rows written, or 0 when the write was held.
 */
export async function writeOrHold(
  attempt: () => Promise<number>,
  held: SpooledWrite,
  hold: PollHold,
): Promise<number> {
  if (!spoolEnabled()) return attempt();
  if (!hold.down) {
    try {
      const out = await beforeDeadline(attempt, hold);
      if (out !== LATE) return out;
    } catch (err) {
      noteOutage(hold, err);
      if (!hold.down) throw err;
    }
  }
  hold.writes.push(held);
  return 0;
}

/** Returned by {@link readBatch} for a batch whose bytes are not a batch. */
const CORRUPT = Symbol("corrupt");

/**
 * Read a spooled batch back. A read that fails (permissions, I/O) throws, so
 * the drain stops and leaves the batch for a retry; bytes that were read but
 * do not decompress or parse into a list of writes are {@link CORRUPT}, since
 * reading them again will not change them.
 * @param store - The store holding it.
 * @param pathname - The batch's key in that store.
 * @returns The writes it holds, null when it is gone, or CORRUPT.
 */
async function readBatch(
  store: SpoolStore,
  pathname: string,
): Promise<SpooledWrite[] | null | typeof CORRUPT> {
  const body = await store.read(pathname);
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(gunzipSync(body)));
    return Array.isArray(parsed) ? (parsed as SpooledWrite[]) : CORRUPT;
  } catch {
    return CORRUPT;
  }
}

/**
 * Replay what the database missed, oldest first, then delete what landed. Stops
 * at the first batch that fails: a database still down will refuse the next one
 * too, and the point of the spool is that nothing is dropped for trying again
 * too eagerly. A batch that cannot be decompressed or parsed is deleted rather
 * than retried forever - it is already unreadable, so it is not data any more,
 * and left in place it would block every batch behind it.
 *
 * Expired batches are pruned before the listing, so after a long outage the
 * {@link MAX_DRAIN_PER_RUN} slots go on batches still worth replaying rather
 * than on deleting a day's worth of stale ones eight at a time.
 * @param replay - Re-issues one batch's writes; throws if the database refuses.
 * @returns What was replayed, dropped, and whether more is waiting.
 */
export async function drainSpool(
  replay: (writes: SpooledWrite[]) => Promise<number>,
): Promise<DrainResult> {
  const out: DrainResult = {
    replayed: 0,
    rows: 0,
    dropped: 0,
    stoppedEarly: false,
    pending: false,
  };
  const store = spoolStore();
  if (!store) return out;

  out.dropped += await pruneSpool(store);

  let batches;
  try {
    batches = await store.list(MAX_DRAIN_PER_RUN);
  } catch (err) {
    console.error("[SPOOL] Could not list the spool", {
      error: err instanceof Error ? err.message : String(err),
    });
    // Nothing was read, so nothing can be ruled out: ask again next run rather
    // than wait for the next gap in the run stamps to prompt it.
    out.pending = true;
    return out;
  }

  const cutoff = Date.now() - MAX_AGE_MS;
  for (const batch of [...batches].sort((a, b) => a.pathname.localeCompare(b.pathname))) {
    if (batch.uploadedAt.getTime() < cutoff) {
      await store.del(batch.pathname).catch(() => undefined);
      out.dropped += 1;
      continue;
    }
    try {
      const writes = await readBatch(store, batch.pathname);
      if (writes === CORRUPT) {
        console.warn("[SPOOL] Discarded an unreadable batch", { pathname: batch.pathname });
        await store.del(batch.pathname).catch(() => undefined);
        out.dropped += 1;
        continue;
      }
      if (writes) out.rows += await replay(writes);
      await store.del(batch.pathname);
      if (writes) out.replayed += 1;
      else out.dropped += 1;
    } catch (err) {
      console.error("[SPOOL] Replay stopped", {
        pathname: batch.pathname,
        error: err instanceof Error ? err.message : String(err),
      });
      out.stoppedEarly = true;
      break;
    }
  }
  // A refused write leaves batches behind for certain, and a full page of
  // listings means there may be more behind it than the cap read.
  out.pending = out.stoppedEarly || batches.length === MAX_DRAIN_PER_RUN;
  return out;
}

/**
 * Whether the spool is worth listing on this poll.
 *
 * The spool is empty except after a database outage, so rather than read the
 * directory on every run, the question is answered from the run stamps. A poll
 * that could not reach the database could not record itself either, so a gap in
 * the stamps is the only evidence left that one ran and held its writes back. A
 * run that did record itself says outright whether it left batches behind.
 * @param last - The newest recorded run, or null when none is logged.
 * @param now - Instant to measure the gap from; read from the clock when omitted.
 * @returns True when a drain should run.
 */
export function spoolMayHold(last: RecordedRun | null, now?: number): boolean {
  if (!spoolEnabled()) return false;
  // No stamp at all is a fresh deployment or a wiped log, where being wrong once
  // costs a single listing and the other way costs a held batch.
  if (!last) return true;
  if (last.spoolPending) return true;
  return (now ?? Date.now()) - last.completedAt.getTime() > MISSED_RUN_MS;
}
