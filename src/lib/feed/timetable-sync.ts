// src/lib/feed/timetable-sync.ts
// Stores AT's published timetable, so pages read departures from the database instead of
// spending an AT call each. AT's GTFS zip needs no key and does not count towards the
// weekly allowance.
import { prisma, runWriteCommand, throwOnWriteErrors } from "@/lib/db";
import { AtCallHeldError } from "@/lib/feed/at-calls";
import { fetchAll } from "@/lib/feed/at-static";
import { getSetting, setSetting } from "@/lib/feed/gtfs-settings";
import {
  readCalls,
  readTimetable,
  type ServiceDays,
  type Timetable,
  type TimetableTrip,
  type TripCalls,
} from "@/lib/feed/gtfs-timetable";
import { GTFS_ZIP_URL, type TripRecord } from "@/lib/feed/gtfs-trips";
import { bulkUpsert, type UpsertOp } from "@/lib/feed/ingest";
import { nzServiceDayString } from "@/lib/time/service-day";

/** The `setting` row naming the timetable in use. */
export const TIMETABLE_SETTING = "gtfs-timetable";

/** Stands for a blank departure time in `TripTimetable.departs`, which cannot hold a null. */
export const NO_DEPART = -1;

/** Trips built and written at a time, so the whole timetable is never held as documents. */
const WRITE_BATCH = 500;

/**
 * Left-out patterns looked up a night. The nightly sync already makes one call for each of the
 * ~320 left-out routes, and this keeps the two together near its daily cap. A new set of route
 * ids takes a few nights to fill in.
 */
export const LEFT_OUT_LOOKUPS = 100;

/** The timetable in use, as the setting stores it. */
export interface StoredTimetable {
  /** The feed its rows are keyed by. */
  feed: string;
  /** AT's version string. */
  version: string;
  /** First and last service date covered, `YYYY-MM-DD`. */
  start: string;
  end: string;
  /** Routes AT runs that its zip leaves out, mostly school routes. */
  missingRoutes: string[];
}

/** What one sync did. */
export interface TimetableSync {
  /** `stored` when a new timetable was written, `unchanged` or `not-yet` when none was needed. */
  outcome: "stored" | "unchanged" | "not-yet";
  trips: number;
}

/**
 * Read the setting's value. Checked rather than trusted, since a malformed one would leave
 * every stop with an empty timetable.
 * @param raw - The stored JSON, or null when absent.
 * @returns The timetable in use, or null when there is none to read.
 */
export function parseStoredTimetable(raw: string | null): StoredTimetable | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StoredTimetable> | null;
    return typeof v?.feed === "string" &&
      typeof v.version === "string" &&
      typeof v.start === "string" &&
      typeof v.end === "string" &&
      Array.isArray(v.missingRoutes)
      ? (v as StoredTimetable)
      : null;
  } catch {
    return null;
  }
}

/**
 * The timetable in use.
 * @returns It, or null before the first sync.
 */
export async function getStoredTimetable(): Promise<StoredTimetable | null> {
  return parseStoredTimetable(await getSetting(TIMETABLE_SETTING));
}

/**
 * Build the write for one trip.
 * @param feed - The feed the row belongs to.
 * @param trip - The trip's details.
 * @param calls - The trip's calls.
 * @returns The upsert op.
 */
export function tripTimetableOp(feed: string, trip: TimetableTrip, calls: TripCalls): UpsertOp {
  return {
    q: { _id: `${feed}|${trip.id}` },
    u: {
      $set: {
        feed,
        tripId: trip.id,
        routeId: trip.routeId,
        serviceId: trip.serviceId,
        headsign: trip.headsign,
        directionId: trip.directionId,
        stopIds: calls.stopIds,
        departs: calls.departs.map((sec) => sec ?? NO_DEPART),
        pickups: calls.pickups,
        stopHeadsigns: calls.stopHeadsigns,
      },
    },
  };
}

/**
 * Build the write for one service.
 * @param feed - The feed the row belongs to.
 * @param s - The service.
 * @returns The upsert op.
 */
function serviceOp(feed: string, s: ServiceDays): UpsertOp {
  const { id, ...days } = s;
  return { q: { _id: `${feed}|${id}` }, u: { $set: { feed, serviceId: id, ...days } } };
}

/**
 * Create the indexes the reads use, named as Prisma names them so `prisma db push` finds them
 * in place. Done here because a deploy does not run it, and an unindexed read of this table
 * would scan every trip. Creating an index that exists does nothing.
 */
async function ensureIndexes(): Promise<void> {
  await prisma.$runCommandRaw({
    createIndexes: "TripTimetable",
    indexes: [
      {
        key: { feed: 1, stopIds: 1, serviceId: 1 },
        name: "TripTimetable_feed_stopIds_serviceId_idx",
      },
    ],
  });
  await prisma.$runCommandRaw({
    createIndexes: "TimetableService",
    indexes: [{ key: { feed: 1 }, name: "TimetableService_feed_idx" }],
  });
  await prisma.$runCommandRaw({
    createIndexes: "LeftOutPattern",
    indexes: [{ key: { stopIds: 1 }, name: "LeftOutPattern_stopIds_idx" }],
  });
}

/**
 * Write every row of a timetable under its own feed key, beside the one in use.
 * @param t - The timetable.
 * @param zip - The zip it came from, for its calls.
 * @returns Trips written.
 * @throws {Error} When any row fails.
 */
async function writeTimetable(t: Timetable, zip: Uint8Array): Promise<number> {
  // Read before anything is written, so a zip that cannot be read changes nothing.
  const calls = readCalls(zip);
  await ensureIndexes();
  let written = 0;
  let ops: UpsertOp[] = [];
  for (const c of calls.byTrip()) {
    const trip = t.trips.get(c.tripId);
    if (!trip) continue;
    ops.push(tripTimetableOp(t.feed, trip, c));
    if (ops.length === WRITE_BATCH) {
      await bulkUpsert("TripTimetable", ops);
      written += ops.length;
      ops = [];
    }
  }
  if (ops.length > 0) await bulkUpsert("TripTimetable", ops);
  written += ops.length;
  // Switching to an empty timetable would tell every reader that nothing runs.
  if (written === 0) throw new Error("the GTFS zip has no trips with calls");
  await bulkUpsert(
    "TimetableService",
    t.services.map((s) => serviceOp(t.feed, s)),
  );
  return written;
}

/**
 * Delete the rows of every feed but one: the timetable just replaced, and any left by a sync
 * that failed partway.
 * @param feed - The feed to keep.
 */
async function deleteOtherFeeds(feed: string): Promise<void> {
  for (const collection of ["TripTimetable", "TimetableService"]) {
    const reply = await runWriteCommand(() =>
      prisma.$runCommandRaw({
        delete: collection,
        deletes: [{ q: { feed: { $ne: feed } }, limit: 0 }],
      }),
    );
    throwOnWriteErrors(reply, [], `${collection} clean-up`);
  }
}

/**
 * The routes AT lists that a timetable has no trip for.
 * @param zipRoutes - Route ids in the timetable.
 * @returns Route ids the last route sync saw that the timetable leaves out.
 */
async function routesLeftOut(zipRoutes: ReadonlySet<string>): Promise<string[]> {
  // A sync stamps every route AT lists with one instant and keeps the retired ones.
  const newest = await prisma.route.findFirst({
    where: { lastSeenAt: { not: null } },
    orderBy: { lastSeenAt: "desc" },
    select: { lastSeenAt: true },
  });
  if (!newest) return [];
  const listed = await prisma.route.findMany({
    where: { lastSeenAt: newest.lastSeenAt },
    select: { id: true },
  });
  return listed.map((r) => r.id).filter((id) => !zipRoutes.has(id));
}

/**
 * Download AT's timetable and store it when it differs from the one in use. The new rows are
 * written in full before the setting switches to them and the old ones go, so a sync that fails
 * leaves pages on the old timetable. One published ahead of its first day waits for that day,
 * since today's departures are only in the current one.
 * @param now - The current instant (injectable for tests).
 * @returns What was done.
 * @throws {Error} When the download, the read or any write fails.
 */
export async function syncTimetable(now: Date = new Date()): Promise<TimetableSync> {
  const res = await fetch(GTFS_ZIP_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`GTFS zip ${res.status}`);
  const zip = new Uint8Array(await res.arrayBuffer());
  const t = readTimetable(zip);

  const current = await getStoredTimetable();
  // The calendar date, not the service day: at 2am the timetable has to be ready for the day
  // that starts in two hours, while a run by hand at midday must not switch to tomorrow's.
  if (current && current.feed !== t.feed && t.start > nzServiceDayString(now, 0)) {
    return { outcome: "not-yet", trips: 0 };
  }

  const next: StoredTimetable = {
    feed: t.feed,
    version: t.version,
    start: t.start,
    end: t.end,
    missingRoutes: await routesLeftOut(new Set([...t.trips.values()].map((trip) => trip.routeId))),
  };
  const unchanged = current?.feed === t.feed;
  const trips = unchanged ? 0 : await writeTimetable(t, zip);
  // Written even when unchanged: AT can add a school route without a new timetable.
  await setSetting(TIMETABLE_SETTING, JSON.stringify(next));
  await deleteOtherFeeds(t.feed);
  return { outcome: unchanged ? "unchanged" : "stored", trips };
}

/**
 * Store which stops the left-out routes call at, one trip per stopping pattern not yet known, up
 * to {@link LEFT_OUT_LOOKUPS} a run. Patterns of routes AT no longer runs are deleted, but only when
 * every left-out route was read: a route whose call failed has no trips either.
 * @param trips - The trips of the left-out routes, as the nightly sync read them from the API.
 * @param complete - Whether every left-out route was read.
 * @returns Patterns stored, and how many are still to look up.
 */
export async function syncLeftOutPatterns(
  trips: readonly TripRecord[],
  complete: boolean,
): Promise<{ stored: number; left: number }> {
  // No trips at all means the API could not be read, not that every school route has ended.
  if (trips.length === 0) return { stored: 0, left: 0 };
  const patterns = new Map<string, TripRecord>();
  for (const t of trips) {
    const id = `${t.routeId}|${t.directionId ?? ""}|${t.shapeId ?? ""}`;
    if (!patterns.has(id)) patterns.set(id, t);
  }
  const known = new Set(
    (await prisma.leftOutPattern.findMany({ select: { id: true } })).map((p) => p.id),
  );
  const wanted = [...patterns].filter(([id]) => !known.has(id));
  const ops: UpsertOp[] = [];
  for (const [id, trip] of wanted.slice(0, LEFT_OUT_LOOKUPS)) {
    try {
      const calls = await fetchAll<{ stop_id: string }>(
        `/trips/${encodeURIComponent(trip.id)}/stoptimes`,
        undefined,
        "sync",
      );
      if (calls.length === 0) continue;
      const stopIds = [...new Set(calls.map((c) => c.stop_id))];
      ops.push({ q: { _id: id }, u: { $set: { routeId: trip.routeId, stopIds } } });
    } catch (error) {
      // The day's calls are spent: the rest waits for tomorrow night.
      if (error instanceof AtCallHeldError) break;
      console.warn("[TIMETABLE] Left-out pattern lookup failed", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await bulkUpsert("LeftOutPattern", ops);
  if (complete) {
    await prisma.leftOutPattern.deleteMany({
      where: { routeId: { notIn: [...new Set(trips.map((t) => t.routeId))] } },
    });
  }
  return { stored: ops.length, left: wanted.length - ops.length };
}
