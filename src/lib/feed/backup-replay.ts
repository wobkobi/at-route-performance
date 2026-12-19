// src/lib/feed/backup-replay.ts
// Loads the polls the backup collector saved while this server was down
// (backup/worker.ts) and deletes each one once its rows are stored.
//
// Runs on the minutes between live polls and shares their lease, so the two
// never write together, and it has to be finished before the next live poll is
// due: a live poll that finds the lease held is skipped, and what it would have
// read is lost.
//
// Three things a live poll stores are not recovered: stop closures, the alert on
// a detour, and when a vehicle was last seen. They need alerts or state from the
// moment itself.

import { aggregateDay } from "@/lib/cron/aggregate";
import { isDatabaseUnreachableError, prisma } from "@/lib/db";
import { toTripUpdates, type AtTripUpdates } from "@/lib/feed/at";
import { claimIngestLease, releaseIngestLease, UNLEASED } from "@/lib/feed/ingest-lease";
import { recordIngestRun } from "@/lib/feed/ingest-run";
import { LATE, within } from "@/lib/feed/ingest-spool";
import { pollMemo } from "@/lib/feed/poll-memo";
import {
  buildPollRows,
  markTripEnds,
  toArrivalDocs,
  toCancelledDocs,
  toTripDocs,
} from "@/lib/feed/poll-rows";
import { tripStopEnds } from "@/lib/feed/trip-stop-ends";
import { emptyVehicleSnapshot, toVehicleSnapshot, type VehicleSnapshot } from "@/lib/feed/vehicles";
import { recordOffRouteSightings } from "@/lib/store/off-route";
import { bulkInsert, bulkUpsertArrivals, bulkUpsertCancelled } from "@/lib/store/poll-writes";
import {
  nzLocalHour,
  nzServiceDayRange,
  nzServiceDayString,
  shiftDays,
} from "@/lib/time/service-day";
import { isObj } from "@/lib/utils";

/** No saved poll is started after this long. */
const START_BUDGET_MS = 40_000;

/**
 * When a poll still loading is given up on, leaving it saved for the next run.
 * The job fires on the minute, so this releases the lease with a few seconds
 * to spare before the next live poll.
 */
const RUN_BUDGET_MS = 52_000;

/** How long the lease release may take. */
const RELEASE_WAIT_MS = 5_000;

/** How long the backup collector gets to answer one request. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The gap between two summary passes that did any work. A saved poll that keeps
 * failing marks its day again on every run, and without this the day would be
 * summarised every two minutes until the poll expired.
 */
const SUMMARY_GAP_MS = 30 * 60_000;

/**
 * Auckland hours a summary may start in. It reads a whole day of arrivals, which
 * by day is slow enough to hold up the live polls, and from 02:00 the nightly
 * jobs need the memory.
 */
const QUIET_HOURS: readonly number[] = [0, 1];

/** The id, before its date, of the `setting` row that marks a day as needing its summary redone. */
const DAY_PREFIX = "backup-day:";

/** Where the backup collector is, and the token it wants. */
export interface BackupSource {
  url: string;
  token: string;
}

/** A saved poll as the collector lists it. */
interface SavedPoll {
  /** When the feeds were read, as an ISO instant. */
  at: string;
  vehicles: boolean;
}

/** What one replay run did. */
export interface ReplayResult {
  /** Saved polls stored and deleted. */
  loaded: number;
  /** Rows written for them. */
  rows: number;
  /** Saved polls that failed and stay saved. */
  failed: number;
  /** Whether saved polls are still waiting. */
  more: boolean;
  /** Why the run did nothing, when something stopped it. */
  skipped?: string;
}

/** The collector could not be reached or refused, so no other saved poll will load either. */
class BackupUnavailableError extends Error {}

/**
 * The backup collector's address and token.
 * @returns Both, or null when this server has no backup set up.
 */
export function backupSource(): BackupSource | null {
  const url = process.env.BACKUP_URL?.replace(/\/+$/, "");
  const token = process.env.BACKUP_TOKEN;
  return url && token ? { url, token } : null;
}

/**
 * Make one request to the backup collector.
 * @param source - The collector.
 * @param path - The path, from its leading slash.
 * @param method - The HTTP method.
 * @returns The body as text, or null for a 404.
 * @throws {BackupUnavailableError} On any other failure.
 */
async function request(
  source: BackupSource,
  path: string,
  method: "GET" | "DELETE" = "GET",
): Promise<string | null> {
  try {
    const res = await fetch(`${source.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${source.token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return await res.text();
  } catch (err) {
    throw new BackupUnavailableError(
      `Backup collector: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Parse JSON that may be damaged.
 * @param text - The text.
 * @returns The value, or null when it does not parse.
 */
function parseJson(text: string | null): unknown {
  try {
    return text === null ? null : (JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * Read the list of saved polls.
 * @param source - The collector.
 * @returns The polls, oldest first, and whether the list was cut short.
 */
async function listSaved(source: BackupSource): Promise<{ polls: SavedPoll[]; more: boolean }> {
  const body = parseJson(await request(source, "/polls"));
  if (!isObj(body) || !Array.isArray(body.polls)) {
    throw new BackupUnavailableError("Backup collector: unreadable list");
  }
  const polls = (body.polls as SavedPoll[]).filter((p) => !Number.isNaN(Date.parse(p.at)));
  return { polls, more: body.more === true };
}

/**
 * Note that a service day is about to gain rows, so its summary is redone once
 * everything is loaded. Each note gets a fresh value, which is how
 * {@link summariseDays} tells a day that gained rows again while it was working.
 * @param days - The service dates.
 */
async function noteDays(days: Iterable<string>): Promise<void> {
  const value = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  for (const day of new Set(days)) {
    const id = `${DAY_PREFIX}${day}`;
    await prisma.setting.upsert({ where: { id }, update: { value }, create: { id, value } });
  }
}

/**
 * Store one saved poll's rows as they would have been stored live, dated to when
 * the feeds were read. Safe to repeat: a reading older than the one a row
 * already holds is ignored (see arrivalWriteStages).
 * @param feed - The trip updates.
 * @param vehicles - The vehicles read alongside them.
 * @param readAt - When the feeds were read.
 * @returns Rows written.
 */
async function storePoll(
  feed: AtTripUpdates,
  vehicles: VehicleSnapshot,
  readAt: Date,
): Promise<number> {
  const { stopRows, tripRows, cancelledRows } = buildPollRows(feed, vehicles, readAt);
  markTripEnds(stopRows, await tripStopEnds(stopRows.map((r) => r.tripId)));
  // Noted before the rows go in, so a crash part way cannot leave a day changed
  // with nothing to say so.
  await noteDays([
    nzServiceDayString(readAt),
    ...stopRows.flatMap((r) => (r.serviceDate ? [r.serviceDate] : [])),
    ...cancelledRows.map((r) => r.serviceDate),
  ]);
  const rows =
    (await bulkUpsertArrivals(toArrivalDocs(stopRows, readAt))) +
    (await bulkInsert("TripDelay", toTripDocs(tripRows))) +
    (await bulkUpsertCancelled(toCancelledDocs(cancelledRows, readAt)));
  // Best-effort, as in a live poll: the arrivals are the point.
  await recordOffRouteSightings(vehicles.readings, feed, readAt.getTime()).catch((err: unknown) => {
    console.warn("[BACKUP] Off-route check failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return rows;
}

/**
 * Read a saved vehicle feed, taking one that is missing or malformed as naming
 * no vehicles, so it cannot keep the trip updates saved with it from loading.
 * @param raw - The parsed feed, or null when there is none.
 * @returns The vehicles.
 */
function readVehicles(raw: unknown): VehicleSnapshot {
  if (!isObj(raw)) return emptyVehicleSnapshot();
  try {
    return toVehicleSnapshot(raw);
  } catch (err) {
    console.warn("[BACKUP] Vehicle feed unreadable; rows go unnamed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return emptyVehicleSnapshot();
  }
}

/**
 * Claim the live poll's lease, giving up when the run's time is up. A claim that
 * lands after that is handed straight back, or it would shut the live poll out
 * until it expired.
 * @param left - Milliseconds to wait.
 * @returns The lease token, or null when there is none to be had in time.
 */
async function claimInTime(left: number): Promise<string | null> {
  const claim = claimIngestLease();
  const lease = await within(() => claim, left);
  if (lease !== LATE) return lease;
  claim.then((token) => (token ? releaseIngestLease(token) : undefined)).catch(() => {});
  return UNLEASED;
}

/**
 * Fetch one saved poll and store it. A damaged trip feed holds nothing to store,
 * so it counts as done; a damaged or missing vehicle feed leaves the rows without
 * a vehicle.
 * @param source - The collector.
 * @param poll - The saved poll.
 * @returns Rows written.
 */
async function loadPoll(source: BackupSource, poll: SavedPoll): Promise<number> {
  const path = `/polls/${encodeURIComponent(poll.at)}`;
  const [trips, vehicles] = await Promise.all([
    request(source, `${path}/trips`).then(parseJson),
    poll.vehicles ? request(source, `${path}/vehicles`).then(parseJson) : null,
  ]);
  if (!isObj(trips)) {
    console.warn("[BACKUP] Unreadable poll discarded", { at: poll.at });
    return 0;
  }
  return storePoll(toTripUpdates(trips), readVehicles(vehicles), new Date(poll.at));
}

/**
 * Load saved polls, oldest first, until none are left or the time is up. A poll
 * is deleted only after all its rows are stored. One that fails on its own is
 * left saved and passed over, so it cannot hold up the rest; a database or
 * collector that has gone away stops the run.
 * @param source - The collector.
 * @param startedAt - When the run started, epoch ms.
 * @returns What the run did.
 */
export async function replayBackup(
  source: BackupSource,
  startedAt: number = Date.now(),
): Promise<ReplayResult> {
  const result: ReplayResult = { loaded: 0, rows: 0, failed: 0, more: false };
  const { polls, more } = await listSaved(source);
  if (polls.length === 0) return { ...result, more };

  const lease = await claimInTime(startedAt + START_BUDGET_MS - Date.now());
  if (lease === null) return { ...result, more: true, skipped: "A poll is still running." };
  if (lease === UNLEASED) {
    return { ...result, more: true, skipped: "The database could not be reached." };
  }

  let error: string | undefined;
  try {
    for (const poll of polls) {
      if (Date.now() - startedAt > START_BUDGET_MS) break;
      try {
        const deadline = startedAt + RUN_BUDGET_MS;
        const rows = await within(() => loadPoll(source, poll), deadline - Date.now());
        // Deleting late is harmless, and so is loading a poll twice, so neither
        // may hold the lease past the deadline.
        const deleted =
          rows === LATE
            ? LATE
            : await within(
                () => request(source, `/polls/${encodeURIComponent(poll.at)}`, "DELETE"),
                deadline - Date.now(),
              );
        if (rows === LATE || deleted === LATE) {
          error = `${poll.at}: ran out of time`;
          break;
        }
        result.loaded++;
        result.rows += rows;
      } catch (err) {
        error = `${poll.at}: ${err instanceof Error ? err.message : String(err)}`;
        console.error("[BACKUP] Poll not loaded", { error });
        if (err instanceof BackupUnavailableError || isDatabaseUnreachableError(err)) break;
        result.failed++;
      }
    }
  } finally {
    // The rows may hold this run's older readings now, so the live poll must not
    // skip a write on the strength of what it last sent.
    pollMemo.reset();
    await within(() => releaseIngestLease(lease), RELEASE_WAIT_MS).catch(() => {});
  }

  // Polls that failed on their own do not count as waiting: the days they would
  // add to are summarised without them.
  result.more = more || result.loaded + result.failed < polls.length;
  console.log("[BACKUP] Replay", { ...result, duration_ms: Date.now() - startedAt });
  await recordIngestRun({
    endpoint: "at/backup",
    startedAt: new Date(startedAt),
    success: error === undefined,
    count: result.rows,
    error,
    detail: { loaded: result.loaded, failed: result.failed, more: result.more },
  });
  return result;
}

/** Whether a summary pass is running on this server, and when the next may start. */
const summaries = { running: false, notBefore: 0 };

/**
 * Redo the summary of every earlier day the replay added to. The nightly job may
 * have counted those days as done before their rows arrived, and would not look
 * at them again. The running day and the one before it need nothing, since the
 * nightly job always summarises the last finished day. The rest wait for
 * {@link QUIET_HOURS}.
 */
export async function summariseDays(): Promise<void> {
  if (summaries.running || Date.now() < summaries.notBefore) return;
  summaries.running = true;
  const startedAt = new Date();
  try {
    const noted = await prisma.setting.findMany({
      where: { id: { startsWith: DAY_PREFIX } },
      orderBy: { id: "asc" },
    });
    for (const { id, value } of noted) {
      const date = id.slice(DAY_PREFIX.length);
      if (date < shiftDays(nzServiceDayString(), -1)) {
        if (!QUIET_HOURS.includes(nzLocalHour(new Date()))) break;
        summaries.notBefore = Date.now() + SUMMARY_GAP_MS;
        const { aggregated, failures } = await aggregateDay(nzServiceDayRange(date), date);
        const failed = Object.entries(failures).map(([pass, msg]) => `${pass}: ${msg}`);
        if (failed.length > 0) throw new Error(`${date}: ${failed.join("; ")}`);
        console.log("[BACKUP] Day summarised again", { date, aggregated });
      }
      // Matched on the value too: a note renewed meanwhile means the day gained
      // rows this summary did not see.
      await prisma.setting.deleteMany({ where: { id, value } });
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("[BACKUP] Summary failed", { error });
    await recordIngestRun({ endpoint: "at/backup", startedAt, success: false, error });
  } finally {
    summaries.running = false;
  }
}
