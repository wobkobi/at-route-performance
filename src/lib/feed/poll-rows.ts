// src/lib/feed/poll-rows.ts
// Turns one read of AT's trip-update and vehicle feeds into the rows a poll
// stores. The poll's time is an argument and the clock is never read here, so a
// feed saved by the backup collector gives the rows it would have given live.

import {
  isLastStopArrival,
  isOriginDeparture,
  isPrediction,
  NO_DELAY_SOURCE,
} from "@/lib/deviation";
import type { AtTripUpdates } from "@/lib/feed/at";
import { plausibleDelay } from "@/lib/feed/delay-sanity";
import type { TripStopEnds } from "@/lib/feed/trip-stop-ends";
import type { VehicleSnapshot } from "@/lib/feed/vehicles";
import type { ArrivalUpsert } from "@/lib/store/poll-writes";
import { cancelledServiceDate, runServiceDate } from "@/lib/time/run-day";
import { nzServiceDayRange, serviceDayClockInstant } from "@/lib/time/service-day";
import { tripIdStartSeconds } from "@/lib/trip/id";
import type { Prisma } from "@prisma/client";

export type StopRow = Prisma.ArrivalEventCreateManyInput;
export type TripRow = Prisma.TripDelayCreateManyInput;

/** A trip the feed flagged cancelled, dated to its own service day. */
export interface CancelledRow {
  tripId: string;
  routeId: string;
  serviceDate: string;
  startTime?: string;
}

/** One route's share of the debug counters, to tell a route's missing arrivals apart by cause. */
export interface RouteDebugStats {
  /** Stop time updates the route's trips carried. */
  withSTU: number;
  /** Of those, how many had an arrival or departure time. */
  withTime: number;
  /** Of those, how many also had a delay; the rest are dropped unless `loose=1`. */
  withDelay: number;
}

/** What a pass over one feed counted. */
export interface PollStats {
  seen: number;
  withTU: number;
  withSTU: number;
  withTime: number;
  withDelay: number;
  withTripDelay: number;
  /** Stop time updates skipped as timed after the poll (see isPrediction). */
  predicted: number;
  /** Stop time updates skipped for an empty or non-string trip, route or stop id. */
  badIds: number;
  /** Delays, stop or trip level, dropped as too early to be real (see plausibleDelay). */
  implausible: number;
}

/** The rows one feed read gives, before its trips' first and last stops are marked. */
export interface PollRows {
  stopRows: StopRow[];
  tripRows: TripRow[];
  cancelledRows: CancelledRow[];
  stats: PollStats;
  /** The stop counters per route_id, or null unless asked for. */
  byRoute: Record<string, RouteDebugStats> | null;
}

/** Switches for {@link buildPollRows}; both off in an ordinary poll. */
export interface PollRowOptions {
  /** Store a stop whose delay is missing as a zero delay. */
  loose?: boolean;
  /** Count each route separately as well. */
  perRoute?: boolean;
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
export function toStuArray<T>(v: T | T[] | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Read one feed into rows: stop-level arrivals, a trip-level delay for a trip
 * that gave no stop row, and the cancellations.
 * @param feed - The trip updates.
 * @param vehicles - The vehicle feed read alongside them, which names each running vehicle.
 * @param pollAt - When the feed was read. It tells an arrival from a prediction
 *   and dates a cancellation, whose trip carries no stop times to take a day from.
 * @param options - The debug switches.
 * @returns The rows and what was counted on the way.
 */
export function buildPollRows(
  feed: AtTripUpdates,
  vehicles: VehicleSnapshot,
  pollAt: Date,
  options: PollRowOptions = {},
): PollRows {
  const loose = options.loose === true;
  const byRoute: Record<string, RouteDebugStats> | null = options.perRoute ? {} : null;
  const stats: PollStats = {
    seen: 0,
    withTU: 0,
    withSTU: 0,
    withTime: 0,
    withDelay: 0,
    withTripDelay: 0,
    predicted: 0,
    badIds: 0,
    implausible: 0,
  };
  const stopRows: StopRow[] = [];
  const tripRows: TripRow[] = [];
  const cancelledRows: CancelledRow[] = [];

  for (const e of feed.entity ?? []) {
    stats.seen++;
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
    stats.withTU++;

    // A) Stop-level rows (handle single-object or array STU).
    const stuList = toStuArray(tu.stop_time_update);
    const rowsBefore = stopRows.length;
    const predictedBefore = stats.predicted;
    // Tag every stop row with the running vehicle (the trip_update's own vehicle
    // if present, else the locations-feed join) so the trip boards can name it.
    const vehicleId =
      (typeof tu.vehicle?.id === "string" ? tu.vehicle.id : undefined) ??
      vehicles.byTrip.get(tu.trip.trip_id);
    const cars = vehicles.carsByTrip.get(tu.trip.trip_id);

    const routeStats = byRoute
      ? (byRoute[String(tu.trip.route_id)] ??= { withSTU: 0, withTime: 0, withDelay: 0 })
      : null;
    for (const stu of stuList) {
      stats.withSTU++;
      if (routeStats) routeStats.withSTU++;
      const a = stu.arrival ?? stu.departure;
      if (!a?.time) continue;
      // A stop not yet reached is a prediction, not an arrival: kept out so a
      // train's pre-departure placeholder never stands as an on-time reading.
      const issued = typeof tu.timestamp === "number" ? tu.timestamp : undefined;
      if (isPrediction(a.time, pollAt.getTime(), issued)) {
        stats.predicted++;
        continue;
      }
      stats.withTime++;
      if (routeStats) routeStats.withTime++;

      // A delay too early to be real (AT measured it against another version
      // of the trip) is treated as no delay at all.
      const fed = typeof a.delay === "number" ? a.delay : null;
      if (fed !== null) {
        stats.withDelay++;
        if (routeStats) routeStats.withDelay++;
      }
      const usable = fed === null ? null : plausibleDelay(fed);
      if (fed !== null && usable === null) stats.implausible++;
      const hasDelay = usable !== null;
      if (!hasDelay && !loose) continue;
      if (!isId(tu.trip.trip_id) || !isId(tu.trip.route_id) || !isId(stu.stop_id)) {
        stats.badIds++;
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
    if (stopRows.length === rowsBefore && stats.predicted === predictedBefore) {
      const fedTripDelay = (tu as { delay?: unknown }).delay;
      const tDelay = typeof fedTripDelay === "number" ? plausibleDelay(fedTripDelay) : null;
      if (typeof fedTripDelay === "number" && tDelay === null) stats.implausible++;
      if (tDelay !== null && isId(tu.trip.trip_id) && isId(tu.trip.route_id)) {
        stats.withTripDelay++;
        const ts =
          typeof tu.timestamp === "number" ? tu.timestamp : Math.floor(pollAt.getTime() / 1000);
        const veh = (tu as { vehicle?: { id?: unknown } }).vehicle;
        const vehId =
          (veh && typeof veh.id === "string" ? veh.id : undefined) ??
          vehicles.byTrip.get(tu.trip.trip_id);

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

  return { stopRows, tripRows, cancelledRows, stats, byRoute };
}

/**
 * Mark each trip's departure from its first stop, which every share leaves out
 * (see realDeviationMatchFor), and its arrival at its last stop, where an early
 * arrival scores as on time (see scoreLastStopStage).
 * @param stopRows - The poll's stop rows, marked in place.
 * @param ends - Trip id > its first and last stops; a trip without an entry is left unmarked.
 */
export function markTripEnds(stopRows: StopRow[], ends: ReadonlyMap<string, TripStopEnds>): void {
  for (const r of stopRows) {
    const sec = tripIdStartSeconds(r.tripId);
    const dayStart = r.serviceDate ? nzServiceDayRange(r.serviceDate).start : null;
    const dayStartMs = dayStart?.getTime() ?? null;
    const startMs =
      sec === null || !dayStart ? null : serviceDayClockInstant(dayStart, sec).getTime();
    const scheduledMs = new Date(r.scheduledAt).getTime();
    const tripEnds = ends.get(r.tripId);
    if (isOriginDeparture(r.stopId, scheduledMs, tripEnds, startMs, dayStartMs)) {
      r.departure = true;
    }
    if (isLastStopArrival(r.stopId, scheduledMs, tripEnds, startMs, dayStartMs)) {
      r.lastStop = true;
    }
  }
}

/**
 * The stop rows as the arrival upsert takes them: the key fields stay extended
 * JSON for the query, and the values become the ArrivalWrite the update pipeline
 * reads.
 * @param stopRows - The poll's stop rows.
 * @param pollAt - When the feed was read, stamped on every write so an older
 *   reading replayed later cannot overwrite a newer one (see arrivalWriteStages).
 * @returns One upsert per stop visit.
 */
export function toArrivalDocs(stopRows: readonly StopRow[], pollAt: Date): ArrivalUpsert[] {
  return stopRows.map((r) => ({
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
}

/**
 * The trip-level rows as extended-JSON documents.
 * @param tripRows - The poll's trip-level rows.
 * @returns One TripDelay document per row.
 */
export function toTripDocs(tripRows: readonly TripRow[]): Record<string, unknown>[] {
  return tripRows.map((r) => ({
    tripId: r.tripId,
    routeId: r.routeId,
    ...(r.vehicleId ? { vehicleId: r.vehicleId } : {}),
    timestamp: { $date: new Date(r.timestamp).toISOString() },
    delaySec: r.delaySec,
    ...(r.source ? { source: r.source } : {}),
  }));
}

/**
 * The cancellations as extended-JSON documents.
 * @param cancelledRows - The poll's cancellations.
 * @param detectedAt - When they were seen.
 * @returns One CancelledTrip document per row.
 */
export function toCancelledDocs(
  cancelledRows: readonly CancelledRow[],
  detectedAt: Date,
): (Record<string, unknown> & {
  tripId: string;
  serviceDate: string;
  detectedAt: { $date: string };
})[] {
  return cancelledRows.map((r) => ({
    tripId: r.tripId,
    routeId: r.routeId,
    serviceDate: r.serviceDate,
    ...(r.startTime ? { startTime: r.startTime } : {}),
    detectedAt: { $date: detectedAt.toISOString() },
  }));
}
