// src/app/api/ingest/at/route.ts
// Cron-only POST that pulls AT's GTFS-RT trip updates and writes
// stop-level arrival events, with a trip-level delay fallback when a trip only
// carries an aggregate delay. Every reading is stored as reported - separating a
// real delay from AT's trip_id block reuse needs the whole run, which only the
// nightly pass has (see deviation.ts), and a magnitude cut here would delete the
// worst genuine delays along with the noise. Cancellations are recorded once per
// trip per service day, and the vehicle feed is joined best-effort so a feed
// outage leaves rows unnamed rather than failing. The same vehicle read feeds
// the off-route check (lib/off-route.ts) and the fleet register
// (lib/store/fleet.ts), and the stop closures (lib/stop/closures.ts) are recorded
// last, on every other poll; all three are best-effort.
// Inserts go through ordered:false bulk commands so duplicate polls are skipped
// in one round-trip per batch, making repeated runs idempotent. Arrival and fleet
// writes the previous poll on this instance already made are not sent again
// (lib/feed/poll-memo.ts), since each row written costs CPU on the server and
// the database.

import { apiError } from "@/lib/api-error";
import { requireCronAuth } from "@/lib/cron/auth";
import { INGEST_INTERVAL_SEC } from "@/lib/data";
import {
  DUPLICATE_KEY,
  isDatabaseUnreachableError,
  prisma,
  readFallback,
  runWriteCommand,
  throwOnWriteErrors,
} from "@/lib/db";
import {
  arrivalWriteStages,
  isLastStopArrival,
  isOriginDeparture,
  isPrediction,
  NO_DELAY_SOURCE,
  type ArrivalWrite,
} from "@/lib/deviation";
import { fetchATTripUpdates } from "@/lib/feed/at";
import { plausibleDelay } from "@/lib/feed/delay-sanity";
import {
  FEED_STALE_SEC,
  feedAges,
  feedEpochSec,
  staleFeedAges,
  type FeedAges,
} from "@/lib/feed/freshness";
import { claimIngestLease, releaseIngestLease, UNLEASED } from "@/lib/feed/ingest-lease";
import { lastRecordedRun, recordIngestRun } from "@/lib/feed/ingest-run";
import {
  beforeDeadline,
  drainSpool,
  LATE,
  newPollHold,
  noteOutage,
  spoolMayHold,
  spoolWrites,
  within,
  writeOrHold,
  type SpooledWrite,
} from "@/lib/feed/ingest-spool";
import { pollMemo } from "@/lib/feed/poll-memo";
import { tripStopEnds, type TripStopEnds } from "@/lib/feed/trip-stop-ends";
import { fetchVehicleSnapshot, type VehicleSnapshot } from "@/lib/feed/vehicles";
import { recordFleet } from "@/lib/store/fleet";
import { recordOffRouteSightings } from "@/lib/store/off-route";
import { recordStopClosures } from "@/lib/store/stop-closures";
import { cancelledServiceDate, runServiceDate } from "@/lib/time/run-day";
import { nzServiceDayRange, serviceDayClockInstant } from "@/lib/time/service-day";
import { tripIdStartSeconds } from "@/lib/trip/id";
import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";

type StopRow = Prisma.ArrivalEventCreateManyInput;
type TripRow = Prisma.TripDelayCreateManyInput;

/** Max documents per bulk insert command (well under Mongo's limits). */
const INSERT_BATCH = 1000;

/**
 * A poll already this long skips the closure step rather than run longer. Polls
 * take 2.6s at the median and 12s at p90 (8,617 runs to 22 Sep 2026), so about
 * one in 250 skips, and each closure row carries its own evidence, so the next
 * poll makes a skip up.
 */
const CLOSURE_STEP_CUTOFF_MS = 60_000;

/**
 * The closure step runs on one poll in this many. Its ~90ms of CPU is mostly
 * fixed reads, paid whether or not anything changed, and the closure logic folds
 * evidence in so that a missed poll loses nothing (lib/stop/closures.ts). The
 * poll's two-minute slot picks which polls run it, not a counter in memory, so a
 * restart does not shift or skip the cadence.
 */
const CLOSURE_EVERY_NTH_POLL = 2;

/**
 * How long the lease release may take. It can run after the deadline, so it
 * needs its own bound, and a release that lands late still frees the lease in
 * time for the next poll.
 */
const RELEASE_WAIT_MS = 5_000;

/**
 * The drain's share of the poll's budget. It runs before the feed is even
 * fetched, so a drain allowed the whole budget against a slow database would
 * leave the feed fetches (up to 15s each, with a retry) running past the
 * two-minute slot, and the next poll would find the lease still held.
 */
const DRAIN_BUDGET_MS = 30_000;

/**
 * Insert documents into a collection in batches, skipping duplicate-key rows
 * (ordered: false) in a single round-trip per batch - no per-document fallback
 * and no multi-document transaction. A duplicate key is the expected outcome of
 * a repeated poll; any other per-entry error fails the run, since the command
 * itself resolves even when entries were rejected. Each batch waits out an
 * unreachable database, since these rows are point-in-time too.
 * @param collection - Target collection name.
 * @param docs - Extended-JSON documents (dates as `{ $date }`).
 * @returns Count actually inserted (duplicates excluded).
 */
async function bulkInsert(collection: string, docs: Record<string, unknown>[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    const res = (await runWriteCommand(() =>
      prisma.$runCommandRaw({
        insert: collection,
        documents: docs.slice(i, i + INSERT_BATCH) as never,
        ordered: false,
      }),
    )) as unknown as { n?: number };
    throwOnWriteErrors(res, [DUPLICATE_KEY], `${collection} insert`);
    inserted += res.n ?? 0;
  }
  return inserted;
}

/**
 * Re-issue one spooled batch's writes. Safe to run over a batch that partly
 * landed before the outage: the inserts ignore duplicate keys and the arrival
 * writes are upserts keyed on the stop visit.
 * @param writes - The batch, in the order it was held.
 * @returns Rows written.
 */
async function replaySpooled(writes: SpooledWrite[]): Promise<number> {
  let rows = 0;
  for (const write of writes) {
    rows +=
      write.kind === "arrivals"
        ? await bulkUpsertArrivals(write.docs as ArrivalUpsert[])
        : await bulkInsert(write.collection, write.docs);
  }
  return rows;
}

/** One stop visit as the upsert takes it: the key fields, then the values. */
interface ArrivalUpsert {
  tripId: string;
  stopId: string;
  scheduledAt: { $date: string };
  write: ArrivalWrite;
}

/**
 * Upsert arrival events keyed on the stop visit `(tripId, stopId, scheduledAt)`
 * in batches. GTFS-RT re-polls keep revising a stop's predicted arrival, so the
 * latest write wins per visit and converges on the final observation instead of
 * accumulating one row per revision. The write is a pipeline rather than a
 * blanket `$set`, so a second vehicle claiming the visit a cycle away cannot
 * overwrite the real arrival (see `arrivalWriteStages` in lib/deviation.ts).
 * @param docs - The visits to write, keys in extended JSON.
 * @returns Count of rows written (matched or upserted).
 */
async function bulkUpsertArrivals(docs: ArrivalUpsert[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    // The feed is a snapshot of where the buses are now; nothing re-fetches it,
    // so this write waits out a database that is down rather than dropping it.
    const res = (await runWriteCommand(() =>
      prisma.$runCommandRaw({
        update: "ArrivalEvent",
        updates: docs.slice(i, i + INSERT_BATCH).map((doc) => ({
          q: { tripId: doc.tripId, stopId: doc.stopId, scheduledAt: doc.scheduledAt },
          u: arrivalWriteStages(doc.write),
          upsert: true,
        })),
        ordered: false,
      }),
    )) as unknown as { n?: number };
    // Two overlapping polls can race an upsert of the same visit; the loser's
    // duplicate-key error means the row exists, which is the outcome wanted.
    throwOnWriteErrors(res, [DUPLICATE_KEY], "ArrivalEvent upsert");
    written += res.n ?? 0;
  }
  return written;
}

/** Per-phase CPU for the run log, from {@link cpuTimer}. */
interface CpuTimer {
  /** Close the phase that started at the previous mark (or the timer's start). */
  mark: (phase: string) => void;
  /** Milliseconds per closed phase, plus `total` since the timer started. */
  summary: () => Record<string, number>;
}

/**
 * Whole milliseconds of CPU, user and system together.
 * @param usage - A `process.cpuUsage` reading or difference.
 * @returns The milliseconds.
 */
function cpuMs(usage: NodeJS.CpuUsage): number {
  return Math.round((usage.user + usage.system) / 1000);
}

/**
 * Time CPU per phase of a poll, so the run log shows where the poll spends its
 * CPU. `process.cpuUsage` covers the whole process, Prisma's engine threads
 * included, so a page render running on the same server lands in whichever
 * phase it overlaps; read a single run with care and many runs together.
 * @returns The timer, started now.
 */
function cpuTimer(): CpuTimer {
  const start = process.cpuUsage();
  let last = start;
  const phases: Record<string, number> = {};
  return {
    /**
     * Record the CPU since the previous mark under this phase's name.
     * @param phase - Name the phase takes in the log.
     */
    mark: (phase) => {
      phases[phase] = cpuMs(process.cpuUsage(last));
      last = process.cpuUsage();
    },
    /**
     * The closed phases and the run's total so far.
     * @returns Milliseconds keyed by phase, plus `total`.
     */
    summary: () => ({ ...phases, total: cpuMs(process.cpuUsage(start)) }),
  };
}

/** One route's share of the debug counters, to tell a route's missing arrivals apart by cause. */
interface RouteDebugStats {
  /** Stop time updates the route's trips carried. */
  withSTU: number;
  /** Of those, how many had an arrival or departure time. */
  withTime: number;
  /** Of those, how many also had a delay; the rest are dropped unless `loose=1`. */
  withDelay: number;
}

interface DebugStats {
  seen: number;
  withTU: number;
  withSTU: number;
  withTime: number;
  withDelay: number;
  withTripDelay: number;
  /** Stop time updates skipped as timed after the poll (see isPrediction). */
  predicted: number;
  loose: boolean;
  /** Stop time updates skipped for an empty or non-string trip, route or stop id. */
  badIds?: number;
  /** Delays, stop or trip level, dropped as too early to be real (see plausibleDelay). */
  implausible?: number;
  /**
   * The STU counters split by route_id, so one debug poll shows whether a
   * route's arrivals go missing for want of a time or of a delay (the ferries'
   * open question). Debug only: a full poll's split is a few hundred keys.
   */
  byRoute?: Record<string, RouteDebugStats>;
  /** Sampled trips carrying a non-empty `start_date`. Peek only. */
  withStartDate?: number;
}

/**
 * Whether a GTFS-RT id field is usable as a key: a non-empty string. The feed
 * is JSON from upstream, so a missing or numeric id is possible, and a row
 * keyed on one would never match a stop, trip or route anywhere else.
 * @param v - The raw field.
 * @returns True for a non-empty string.
 */
function isId(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/**
 * Coerce a GTFS-RT `stop_time_update` value to an array.
 * Handles single-object or array inputs and returns a normalised array.
 * @template T
 * @param v - The raw `stop_time_update` value from the feed.
 * @returns An array form of `stop_time_update` (empty if input is nullish).
 */
function toStuArray<T>(v: T | T[] | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Ingest AT GTFS-RT trip updates.
 * Inserts stop-level rows when STU has a timestamp (and delay unless `loose=1`).
 * Falls back to trip-level rows when only `trip_update.delay` exists.
 * Query params:
 * - `debug=1` Include counters (also split per route_id) and a sample row.
 * - `loose=1` Insert zero-delay rows when delay is missing.
 * - `peek=1`  Return feed shape info without inserting.
 * @param request - Incoming HTTP request containing optional query params.
 * @returns JSON summary or peek payload; `{ skipped, reason }` while another poll
 *   runs; 500 when the API key is unset, 503 when the database is unreachable and
 *   502 for any other failure.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const startTime = Date.now();
  const cpu = cpuTimer();

  const denied = requireCronAuth(request);
  if (denied) return denied;

  if (!process.env.AT_API_KEY) {
    return apiError(500, "misconfigured", "Server misconfiguration.");
  }

  const url = new URL(request.url);
  const loose = url.searchParams.get("loose") === "1";
  const wantDebug = url.searchParams.get("debug") === "1";
  const wantPeek = url.searchParams.get("peek") === "1";

  /** Writes this poll could not make, and whether it has stopped calling the database. */
  const hold = newPollHold(startTime);

  // One poll writes at a time; a peek writes nothing, so it never waits on one.
  // A claim still unanswered at the deadline polls unleased, the way a failed
  // one does.
  const claimed = wantPeek ? UNLEASED : await beforeDeadline(() => claimIngestLease(), hold);
  const lease = claimed === LATE ? UNLEASED : claimed;
  if (lease === null) {
    console.log("[INGEST] Skipped: the previous poll is still running");
    return NextResponse.json({ skipped: true, reason: "The previous poll is still running." });
  }

  /** Whether the spool still holds batches when this poll ends, for the next run. */
  let spoolPending = false;

  try {
    // Replay what earlier polls could not write, before adding this poll's own.
    // A drain that fails leaves its batches in place, so nothing is lost by
    // trying while the database is still down.
    //
    // Reading the stamp first is what keeps the poll off the spool: listing costs
    // a spool read every run where a drain is almost never needed, and a stamp
    // read that throws says the database is down, which a replay needs up anyway.
    // It is also the poll's outage probe: an unreachable database here sends every
    // write straight to the hold instead of waiting out each one.
    const lastRun = await beforeDeadline(() => lastRecordedRun("at"), hold)
      .then((run) => (run === LATE ? ("unreadable" as const) : run))
      .catch((err: unknown) => {
        noteOutage(hold, err);
        return readFallback("ingest-last-run", "unreadable" as const)(err);
      });
    const drainDue = lastRun !== "unreadable" && spoolMayHold(lastRun);
    /**
     * Replay one spooled batch inside the drain's share of the poll. A replay
     * still running when that runs out counts as refused, so its batch stays in
     * the spool for the next poll; replaying it twice is harmless. Running out
     * does not mark the poll down: the drain only spent its own share, and the
     * poll's own writes still race the full deadline.
     * @param writes - The batch, in the order it was held.
     * @returns Rows written.
     */
    const replayBeforeDeadline = async (writes: SpooledWrite[]): Promise<number> => {
      const left = startTime + DRAIN_BUDGET_MS - Date.now();
      const rows = left > 0 ? await within(() => replaySpooled(writes), left) : LATE;
      if (rows === LATE) throw new Error("Drain out of time; batch left for the next poll");
      return rows;
    };
    const drained = drainDue
      ? await drainSpool(replayBeforeDeadline).catch((err: unknown) => {
          console.error("[SPOOL] Drain failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      : null;
    if (drained?.pending) spoolPending = true;
    if (drained && (drained.replayed > 0 || drained.dropped > 0)) {
      console.log("[SPOOL] Drained", drained);
    }
    // A drain, even a failed one, may have re-issued older writes over the rows.
    pollMemo.begin(lastRun === "unreadable" ? null : (lastRun?.startedAt ?? null), drainDue);
    cpu.mark("start");

    const feed = await fetchATTripUpdates();
    cpu.mark("feed");

    if (wantPeek) {
      const withTrip = (feed.entity ?? []).filter((e) => e.trip_update).slice(0, 5);
      const tu = withTrip[0]?.trip_update ?? null;
      const stuCount = toStuArray(tu?.stop_time_update as unknown[] | undefined).length;
      const hasTripDelay = typeof (tu as { delay?: unknown })?.delay === "number";
      // The trip descriptor is echoed so the per-run service date can be settled
      // before it is relied on: a run's own `start_date` beats deriving the day
      // from schedule times, and whether AT populates the field is unverified.
      const trips = withTrip.map((e) => ({
        trip_id: e.trip_update?.trip.trip_id ?? null,
        start_date: e.trip_update?.trip.start_date ?? null,
        start_time: e.trip_update?.trip.start_time ?? null,
      }));
      const withStartDate = trips.filter(
        (t) => typeof t.start_date === "string" && t.start_date !== "",
      ).length;
      return NextResponse.json({
        inserted: 0,
        tried: 0,
        tripInserted: 0,
        tripTried: 0,
        debug: {
          seen: feed.entity?.length ?? 0,
          withTU: tu ? 1 : 0,
          withSTU: stuCount,
          withTime: 0,
          withDelay: Number(hasTripDelay),
          withTripDelay: Number(hasTripDelay),
          loose,
          withStartDate,
        },
        trips,
        sample: null,
      });
    }

    // The tripupdates feed has no vehicle, so join the vehicle-locations feed by
    // trip_id to name each running vehicle. Best-effort: an empty map (off-peak,
    // or the feed failing) just leaves rows without a vehicle, never fails ingest.
    const vehicles = await fetchVehicleSnapshot().catch((err: unknown): VehicleSnapshot => {
      // Once per poll: without this line a dead vehicle feed looks like a quiet one.
      console.warn("[INGEST] Vehicle feed read failed; rows go unnamed this poll", {
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        byTrip: new Map(),
        carsByTrip: new Map(),
        readings: [],
        fleet: [],
        headerAt: null,
        newestAt: null,
      };
    });
    const vehicleByTrip = vehicles.byTrip;
    cpu.mark("vehicles");

    // A feed AT has stopped updating still answers 200 with the same snapshot,
    // so a poll against it looks healthy; only the stamps inside show the age.
    const ages = feedAges(
      {
        tripHeaderAt: feedEpochSec(feed.header?.timestamp),
        vehicleHeaderAt: vehicles.headerAt,
        vehicleNewestAt: vehicles.newestAt,
      },
      Date.now(),
    );
    const staleFeeds = staleFeedAges(ages);
    if (staleFeeds.length > 0) {
      console.warn("[INGEST] Feed stale", { ...ages, stale: staleFeeds, limitSec: FEED_STALE_SEC });
    }

    let seen = 0;
    let withTU = 0;
    let withSTU = 0;
    let withTime = 0;
    let withDelay = 0;
    let withTripDelay = 0;
    let predicted = 0;
    let badIds = 0;
    let implausible = 0;
    /** Per-route STU counters, kept only when `debug=1` asked for them. */
    const byRoute: Record<string, RouteDebugStats> | null = wantDebug ? {} : null;

    const stopRows: StopRow[] = [];
    const tripRows: TripRow[] = [];
    const cancelledRows: {
      tripId: string;
      routeId: string;
      serviceDate: string;
      startTime?: string;
    }[] = [];
    // The instant this poll ran, which is what dates a cancellation: a cancelled
    // trip carries no stop times, so there are no rows to take a run start from.
    // It also stamps every arrival write, so a replayed batch older than what a
    // row already holds cannot overwrite it (see arrivalWriteStages).
    const pollAt = new Date();

    for (const e of feed.entity ?? []) {
      seen++;
      const tu = e.trip_update;
      if (!tu) continue;
      // schedule_relationship 3 = CANCELED: no valid stop times, so it never
      // becomes an ArrivalEvent. Record it (idempotent on the trip+day unique
      // key) so the route board can flag the cancellation, then skip the rest.
      // The start time is kept so the board can place it in departure order.
      if (tu.trip.schedule_relationship === 3) {
        if (isId(tu.trip.trip_id) && isId(tu.trip.route_id)) {
          cancelledRows.push({
            tripId: tu.trip.trip_id,
            routeId: tu.trip.route_id,
            serviceDate: cancelledServiceDate({
              tripId: tu.trip.trip_id,
              startTime: tu.trip.start_time ?? null,
              startDate: tu.trip.start_date,
              detectedAt: pollAt,
            }),
            ...(typeof tu.trip.start_time === "string" ? { startTime: tu.trip.start_time } : {}),
          });
        }
        continue;
      }
      withTU++;

      // A) Stop-level rows (handle single-object or array STU).
      const stuList = toStuArray(tu.stop_time_update);
      const rowsBefore = stopRows.length;
      const predictedBefore = predicted;
      // Tag every stop row with the running vehicle (the trip_update's own vehicle
      // if present, else the locations-feed join) so the trip boards can name it.
      const vehicleId =
        (typeof tu.vehicle?.id === "string" ? tu.vehicle.id : undefined) ??
        vehicleByTrip.get(tu.trip.trip_id);
      const cars = vehicles.carsByTrip.get(tu.trip.trip_id);

      const routeStats = byRoute
        ? (byRoute[String(tu.trip.route_id)] ??= { withSTU: 0, withTime: 0, withDelay: 0 })
        : null;
      for (const stu of stuList) {
        withSTU++;
        if (routeStats) routeStats.withSTU++;
        const a = stu.arrival ?? stu.departure;
        if (!a?.time) continue;
        // A stop not yet reached is a prediction, not an arrival: kept out so a
        // train's pre-departure placeholder never stands as an on-time reading.
        const issued = typeof tu.timestamp === "number" ? tu.timestamp : undefined;
        if (isPrediction(a.time, pollAt.getTime(), issued)) {
          predicted++;
          continue;
        }
        withTime++;
        if (routeStats) routeStats.withTime++;

        // A delay too early to be real (AT measured it against another version
        // of the trip) is treated as no delay at all.
        const fed = typeof a.delay === "number" ? a.delay : null;
        if (fed !== null) {
          withDelay++;
          if (routeStats) routeStats.withDelay++;
        }
        const usable = fed === null ? null : plausibleDelay(fed);
        if (fed !== null && usable === null) implausible++;
        const hasDelay = usable !== null;
        if (!hasDelay && !loose) continue;
        if (!isId(tu.trip.trip_id) || !isId(tu.trip.route_id) || !isId(stu.stop_id)) {
          badIds++;
          continue;
        }

        const delay = usable ?? 0;
        const time = a.time;
        const actualAt = new Date(time * 1000);
        const scheduledAt = new Date((time - delay) * 1000);

        stopRows.push({
          routeId: tu.trip.route_id,
          stopId: stu.stop_id,
          tripId: tu.trip.trip_id,
          scheduledAt,
          actualAt,
          deviationSec: delay,
          vehicleId,
          ...(cars != null ? { cars } : {}),
          source: hasDelay ? "AT_GTFSRT" : NO_DELAY_SOURCE,
        });
      }

      // B) Trip-level fallback: fires when the loop above produced no rows for
      // this trip (either no STUs at all, or every STU lacked arrival.time).
      // A trip whose updates were all predictions has not been seen running, so
      // its trip-level delay is a prediction too.
      if (stopRows.length === rowsBefore && predicted === predictedBefore) {
        const fedTripDelay = (tu as { delay?: unknown }).delay;
        const tDelay = typeof fedTripDelay === "number" ? plausibleDelay(fedTripDelay) : null;
        if (typeof fedTripDelay === "number" && tDelay === null) implausible++;
        if (tDelay !== null && isId(tu.trip.trip_id) && isId(tu.trip.route_id)) {
          withTripDelay++;
          const ts =
            typeof tu.timestamp === "number" ? tu.timestamp : Math.floor(Date.now() / 1000);
          const veh = (tu as { vehicle?: { id?: unknown } }).vehicle;
          const vehId =
            (veh && typeof veh.id === "string" ? veh.id : undefined) ??
            vehicleByTrip.get(tu.trip.trip_id);

          tripRows.push({
            tripId: tu.trip.trip_id,
            routeId: tu.trip.route_id,
            vehicleId: vehId,
            timestamp: new Date(ts * 1000),
            delaySec: tDelay,
            source: "AT_GTFSRT_TU",
          });
        }
      }

      // C) Stamp this trip's rows with the run's own service date: AT's
      // `start_date` plus the run's start, put through the 04:00 rule, else the
      // service day of the run's earliest scheduled stop. One day per run, so a
      // run crossing the boundary hour is not split across two days.
      const runRows = stopRows.slice(rowsBefore);
      const firstRow = runRows[0];
      if (firstRow !== undefined) {
        let runStart = new Date(firstRow.scheduledAt);
        for (const r of runRows) {
          const at = new Date(r.scheduledAt);
          if (at < runStart) runStart = at;
        }
        const runDate = runServiceDate(tu.trip, runStart);
        for (const r of runRows) r.serviceDate = runDate;
      }
    }

    // D) Mark each trip's departure from its first stop, which every share
    // leaves out (see realDeviationMatchFor), and its arrival at its last stop,
    // where an early arrival scores as on time (see scoreLastStopStage).
    // Best-effort, like the steps after
    // the writes: a failed or late lookup leaves this poll's rows unmarked, and
    // the next poll's write of the same visit, now marked, differs from the
    // memo's and goes out.
    const ends = hold.down
      ? new Map<string, TripStopEnds>()
      : await beforeDeadline(() => tripStopEnds(stopRows.map((r) => r.tripId)), hold)
          .then((m) => (m === LATE ? new Map<string, TripStopEnds>() : m))
          .catch((err: unknown) => {
            noteOutage(hold, err);
            console.warn("[INGEST] Trip stop ends read failed", {
              error: err instanceof Error ? err.message : String(err),
            });
            return new Map<string, TripStopEnds>();
          });
    for (const r of stopRows) {
      const sec = tripIdStartSeconds(r.tripId);
      const startMs =
        sec === null || !r.serviceDate
          ? null
          : serviceDayClockInstant(nzServiceDayRange(r.serviceDate).start, sec).getTime();
      const scheduledMs = new Date(r.scheduledAt).getTime();
      if (isOriginDeparture(r.stopId, scheduledMs, ends.get(r.tripId), startMs)) {
        r.departure = true;
      }
      if (isLastStopArrival(r.stopId, scheduledMs, ends.get(r.tripId), startMs)) {
        r.lastStop = true;
      }
    }

    // Upsert per stop visit so a revised prediction replaces the earlier row
    // rather than inserting a duplicate alongside it. The key fields stay
    // extended JSON in the query; the value fields become the ArrivalWrite the
    // update pipeline reads.
    const arrivalDocs = stopRows.map((r) => ({
      tripId: r.tripId,
      stopId: r.stopId,
      scheduledAt: { $date: new Date(r.scheduledAt).toISOString() },
      write: {
        routeId: r.routeId,
        actualAtMs: new Date(r.actualAt).getTime(),
        deviationSec: r.deviationSec,
        vehicleId: r.vehicleId ?? undefined,
        cars: r.cars ?? undefined,
        source: r.source ?? undefined,
        serviceDate: r.serviceDate ?? undefined,
        departure: r.departure ?? undefined,
        lastStop: r.lastStop ?? undefined,
        polledAtMs: pollAt.getTime(),
      },
    }));
    // Only visits whose write moved since this instance's last poll go out; the
    // rest would rewrite a row with what it already holds. A held write spools
    // every visit, since the memo cannot vouch for rows a replay will overwrite.
    // The poll stamp is left out of the comparison: it moves every poll, and
    // compared it would send every visit every time.
    const arrivalPick = pollMemo.pickArrivals(
      arrivalDocs,
      (d) => `${d.tripId}|${d.stopId}|${d.scheduledAt.$date}`,
      (d) => JSON.stringify({ ...d.write, polledAtMs: undefined }),
    );
    cpu.mark("rows");
    const heldBefore = hold.writes.length;
    const stopCount = await writeOrHold(
      () => bulkUpsertArrivals(arrivalPick.changed),
      { kind: "arrivals", docs: arrivalDocs },
      hold,
    );
    if (hold.writes.length === heldBefore) arrivalPick.commit();
    else pollMemo.reset();
    const tripDocs = tripRows.map((r) => ({
      tripId: r.tripId,
      routeId: r.routeId,
      ...(r.vehicleId ? { vehicleId: r.vehicleId } : {}),
      timestamp: { $date: new Date(r.timestamp).toISOString() },
      delaySec: r.delaySec,
      ...(r.source ? { source: r.source } : {}),
    }));
    const tripCount = await writeOrHold(
      () => bulkInsert("TripDelay", tripDocs),
      { kind: "insert", collection: "TripDelay", docs: tripDocs },
      hold,
    );

    // Idempotent: the @@unique([tripId, serviceDate]) index drops repeat polls of
    // the same cancellation (ordered: false), so this stays one row per trip per
    // run - including the 04:45 run that used to land on two days, because the
    // date now comes from the run rather than from when the poll happened to fire.
    const cancelledDocs = cancelledRows.map((r) => ({
      tripId: r.tripId,
      routeId: r.routeId,
      serviceDate: r.serviceDate,
      ...(r.startTime ? { startTime: r.startTime } : {}),
      detectedAt: { $date: new Date().toISOString() },
    }));
    const cancelledCount = await writeOrHold(
      () => bulkInsert("CancelledTrip", cancelledDocs),
      { kind: "insert", collection: "CancelledTrip", docs: cancelledDocs },
      hold,
    );
    cpu.mark("writes");

    // The three best-effort steps below are skipped outright once the poll is
    // down, and stop being waited on at the deadline: none of them spools, so
    // all a slow or failing attempt could do is push the spool write past the
    // limit.

    // Off-route readings never fail the poll: the arrival events above are the
    // point of the run, and a missed reading only shortens a detour by one poll.
    const offRouteCount = hold.down
      ? 0
      : await beforeDeadline(() => recordOffRouteSightings(vehicles.readings, feed), hold)
          .then((n) => (n === LATE ? 0 : n))
          .catch((err: unknown) => {
            noteOutage(hold, err);
            console.warn("[INGEST] Off-route check failed", {
              error: err instanceof Error ? err.message : String(err),
            });
            return 0;
          });
    cpu.mark("offRoute");

    // The fleet register is best-effort too: a missed write only leaves a label
    // one poll stale. Unchanged vehicles are rewritten only to keep `lastSeenAt`
    // within FLEET_REFRESH_MS of the truth.
    const fleetAt = new Date();
    const fleetPick = pollMemo.pickFleet(vehicles.fleet, fleetAt);
    const fleetCount = hold.down
      ? 0
      : await beforeDeadline(() => recordFleet(fleetPick.changed, fleetAt), hold)
          .then((n) => {
            // A write that ran out of time may or may not land, so the memo
            // cannot vouch for it.
            if (n === LATE) return 0;
            fleetPick.commit();
            return n;
          })
          .catch((err: unknown) => {
            noteOutage(hold, err);
            console.warn("[INGEST] Fleet register write failed", {
              error: err instanceof Error ? err.message : String(err),
            });
            return 0;
          });
    cpu.mark("fleet");

    const closureDue =
      !hold.down &&
      Math.floor(startTime / (INGEST_INTERVAL_SEC * 1000)) % CLOSURE_EVERY_NTH_POLL === 0 &&
      Date.now() - startTime <= CLOSURE_STEP_CUTOFF_MS;
    const closureCount = !closureDue
      ? 0
      : await beforeDeadline(() => recordStopClosures(feed), hold)
          .then((n) => (n === LATE ? 0 : n))
          .catch((err: unknown) => {
            noteOutage(hold, err);
            console.warn("[INGEST] Stop closure step failed", {
              error: err instanceof Error ? err.message : String(err),
            });
            return 0;
          });
    cpu.mark("closures");

    const stopResult = { count: stopCount };
    const tripResult = { count: tripCount };

    // Held rows go to the spool once, as one batch, so a replay re-issues this
    // poll's writes in the order they were meant to happen.
    const spooled = hold.writes.length > 0 && (await spoolWrites(hold.writes));
    if (spooled) spoolPending = true;
    if (hold.writes.length > 0) {
      console.warn("[SPOOL] Database unreachable or out of time, batch held", {
        writes: hold.writes.length,
        stored: spooled,
        duration_ms: Date.now() - startTime,
      });
    }

    const body = {
      inserted: stopResult.count,
      tried: stopRows.length,
      tripInserted: tripResult.count,
      tripTried: tripRows.length,
      cancelledInserted: cancelledCount,
      cancelledTried: cancelledRows.length,
      offRouteInserted: offRouteCount,
      fleetWritten: fleetCount,
      closuresWritten: closureCount,
      // A poll that held writes still answers 200, so the scheduler reads these
      // to log the outage the status line would hide.
      held: hold.writes.length,
      spooled,
      ...ages,
    } as FeedAges & {
      inserted: number;
      tried: number;
      tripInserted: number;
      tripTried: number;
      cancelledInserted: number;
      cancelledTried: number;
      offRouteInserted: number;
      fleetWritten: number;
      closuresWritten: number;
      held: number;
      spooled: boolean;
      debug?: DebugStats;
      sample?: StopRow | TripRow | null;
    };

    if (wantDebug) {
      body.debug = {
        seen,
        withTU,
        withSTU,
        withTime,
        withDelay,
        withTripDelay,
        predicted,
        loose,
        badIds,
        implausible,
        ...(byRoute ? { byRoute } : {}),
      };
      body.sample = stopRows[0] ?? tripRows[0] ?? null;
    }

    const duration = Date.now() - startTime;
    /** Visits left alone because the row already held this poll's write. */
    const unchanged = arrivalDocs.length - arrivalPick.changed.length;

    // LOG for monitoring
    console.log("[INGEST]", {
      timestamp: new Date().toISOString(),
      inserted: stopResult.count,
      tried: stopRows.length,
      unchanged,
      tripInserted: tripResult.count,
      tripTried: tripRows.length,
      ...ages,
      offRouteInserted: offRouteCount,
      fleetWritten: fleetCount,
      closuresWritten: closureCount,
      duration_ms: duration,
      cpu_ms: cpu.summary(),
      uptime_s: Math.round(process.uptime()),
      source: "cron",
    });

    // A poll that found the database down cannot record itself, and trying only
    // waits out another server selection. Leaving no row is what tells the next
    // poll to drain: the gap in the run stamps is the signal spoolMayHold reads.
    // The same goes for a poll out of time, which held its writes too.
    if (!hold.down) {
      const stamped = await beforeDeadline(
        () =>
          recordIngestRun({
            endpoint: "at",
            startedAt: new Date(startTime),
            success: true,
            count: stopResult.count + tripResult.count,
            // The per-phase CPU split goes to the log only; the row keeps the total
            // and what the memo saved, so a day of polls can be read back.
            detail: { spoolPending, unchanged, cpuMs: cpu.summary().total },
          }),
        hold,
      );
      // A stamp that may never land must not vouch for the memo.
      if (stamped !== LATE) pollMemo.recorded(new Date(startTime));
    }

    return NextResponse.json(body);
  } catch (err) {
    // Whatever the failed poll wrote is unknown, so the next one writes every row.
    pollMemo.reset();
    const duration = Date.now() - startTime;
    const msg = err instanceof Error ? err.message : "Unknown error";
    noteOutage(hold, err);

    console.error("[INGEST] Failed", {
      timestamp: new Date().toISOString(),
      error: msg,
      duration_ms: duration,
      cpu_ms: cpu.summary(),
    });

    if (!hold.down) {
      await beforeDeadline(
        () =>
          recordIngestRun({
            endpoint: "at",
            startedAt: new Date(startTime),
            success: false,
            error: msg,
            detail: { spoolPending },
          }),
        hold,
      );
    }

    // The message stays in the log and the IngestRun row; the body says only which side failed.
    return isDatabaseUnreachableError(err)
      ? apiError(503, "database_unreachable", "The database could not be reached.")
      : apiError(502, "upstream_failed", "The poll failed.");
  } finally {
    // Best effort: an unreleased lease expires on its own, so a failed release
    // costs at most one skipped poll and must not mask the poll's own outcome.
    // Bounded on its own, since it can run after the deadline has passed.
    await within(() => releaseIngestLease(lease), RELEASE_WAIT_MS).catch(() => {});
  }
}
