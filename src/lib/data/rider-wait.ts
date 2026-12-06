// src/lib/data/rider-wait.ts
// The rider-wait penalty of each service day's cancellations (lib/rider-wait.ts),
// read for the routes that had one: their runs give the gap to the next trip and
// the usual stop count. Cached under the day, so a week or month reuses each day.
import { cachedForDay, dayEntryRevalidate, windowEnd } from "@/lib/data/cache";
import { getNetworkCancelledTrips } from "@/lib/data/cancelled";
import { aggregateRows, dateWindow, toIso } from "@/lib/data/raw";
import { platformCanonMap, queryRouteClosures, stationStopIds } from "@/lib/data/route-closures";
import { routeIdsForSlug } from "@/lib/data/routes";
import { realDeviationMatchFor } from "@/lib/deviation";
import {
  addPenalties,
  penaltiesInHours,
  riderWaitPenalties,
  type DayFlag,
  type DayRun,
  type FlaggedTripPenalty,
  type Penalty,
  type TripPenalty,
} from "@/lib/rider-wait";
import { routeSlug } from "@/lib/route/slug";
import { closesStops } from "@/lib/strip/marks";
import {
  nzServiceDayRange,
  nzServiceDayString,
  serviceDatesInRange,
  serviceDayClockInstant,
  type DateRange,
} from "@/lib/time/service-day";
import type { HourRange } from "@/lib/time/time-of-day";
import { tripIdStartSeconds } from "@/lib/trip/id";

/** One service day's penalties. */
export interface DayRiderWait {
  /** Route slug to what its cancellations add. */
  routes: Record<string, Penalty>;
  /** Trip id to what the flagged trip adds. */
  trips: Record<string, FlaggedTripPenalty>;
}

/** A run as the day's aggregation returns it. */
interface RunRaw {
  _id: string;
  routeId: string;
  start: { $date: string } | string;
  stops: number;
  stopIds: string[];
  direction: number | null;
}

/** A closure that shut stops, with its stops widened to their stations' platforms. */
interface ShutStops {
  directionId: number | null;
  from: number;
  to: number | null;
  stops: Set<string>;
}

/**
 * The closures that shut stops on each route over a day (see {@link closesStops}), the same
 * ones rule 26 leaves readings out for.
 * @param slugs - Route slugs.
 * @param range - The day.
 * @returns Route slug to its closures; routes with none are left out.
 */
async function shutStopsBySlug(
  slugs: readonly string[],
  range: DateRange,
): Promise<Map<string, ShutStops[]>> {
  const read = await Promise.all(
    slugs.map(async (slug) => {
      const rows = await queryRouteClosures(await routeIdsForSlug(slug), range);
      return [slug, rows.filter(closesStops)] as const;
    }),
  );
  const rawToCanon = await platformCanonMap(read.flatMap(([, cs]) => cs.flatMap((c) => c.stopIds)));
  const out = new Map<string, ShutStops[]>();
  for (const [slug, cs] of read) {
    if (cs.length === 0) continue;
    out.set(
      slug,
      cs.map((c) => ({
        directionId: c.directionId,
        from: c.from,
        to: c.to,
        stops: stationStopIds(c.stopIds, rawToCanon),
      })),
    );
  }
  return out;
}

/**
 * The stops shut when a trip was due: every closure open at its scheduled start that covers
 * its direction. A one-way closure is not applied to a trip whose direction is unknown.
 * @param closures - The route's closures.
 * @param start - The trip's scheduled start, epoch ms, or null when unknown.
 * @param direction - The trip's direction, or null when unknown.
 * @returns The shut stops, or undefined when none.
 */
function shutAt(
  closures: readonly ShutStops[] | undefined,
  start: number | null,
  direction: number | null,
): Set<string> | undefined {
  if (!closures || start === null) return undefined;
  const out = new Set<string>();
  for (const c of closures) {
    if (c.from > start || (c.to !== null && c.to <= start)) continue;
    if (c.directionId != null && c.directionId !== direction) continue;
    for (const s of c.stops) out.add(s);
  }
  return out.size > 0 ? out : undefined;
}

/**
 * One service day's penalties. Only the routes with a flagged trip are scanned,
 * on the `(routeId, scheduledAt)` index. The TTL is part of the key (see
 * {@link dayEntryRevalidate}).
 * @param date - Service date (`YYYY-MM-DD`).
 * @param revalidate - TTL in seconds while the day can still change.
 * @returns The day's penalties.
 */
function riderWaitOfDay(date: string, revalidate: number): Promise<DayRiderWait> {
  const range = nzServiceDayRange(date);
  return cachedForDay(
    async (classified) => {
      // Nested on purpose: here the day's cancellations skip their cache read, one
      // small query per miss of this entry. Read outside, they would cost a Data
      // Cache read for every day of every window on each request, hits included.
      const cancelled = await getNetworkCancelledTrips(range);
      // A cancellation is charged only once its scheduled departure has passed.
      // The arrivals it is weighed against stop at the same instant
      // (scheduledAtWindow clips an open day to now), so counting a trip
      // cancelled for 6pm at 10am this morning put late visits in the numerator
      // while this evening's arrivals were correctly absent from the
      // denominator. The live figure was dragged down early and recovered
      // through the day, beyond any real change in the service.
      //
      // A flag with no scheduled start is kept: there is nothing to compare, and
      // dropping it would lose a real cancellation rather than defer it.
      const chargeableBefore = windowEnd(range).getTime();
      const flagged = cancelled.filter(
        (c) =>
          c.stage !== "ran" &&
          (c.scheduled_start == null || Date.parse(c.scheduled_start) < chargeableBefore),
      );
      if (flagged.length === 0) return { routes: {}, trips: {} };
      const slugs = [...new Set(flagged.map((c) => c.slug))];
      const routeIds = (await Promise.all(slugs.map(routeIdsForSlug))).flat();
      const res = await aggregateRows<RunRaw>("ArrivalEvent", [
        {
          $match: {
            routeId: { $in: routeIds },
            scheduledAt: dateWindow(range),
            // Departures too: a run that left its first stop served it.
            ...realDeviationMatchFor(classified, { departures: true }),
          },
        },
        {
          $group: {
            _id: "$tripId",
            routeId: { $first: "$routeId" },
            start: { $min: "$scheduledAt" },
            stopSet: { $addToSet: "$stopId" },
          },
        },
        { $lookup: { from: "tripMeta", localField: "_id", foreignField: "_id", as: "meta" } },
        {
          $project: {
            routeId: 1,
            start: 1,
            stops: { $size: "$stopSet" },
            stopIds: "$stopSet",
            direction: { $ifNull: [{ $first: "$meta.directionId" }, null] },
          },
        },
      ]);
      // A run starts when its trip id says it does, as a flag's start is read
      // (see describeFlags). Its first reading can be stops in, and a run that
      // left before the flagged one but was first read after its start would
      // otherwise pass for the next trip.
      const runs: DayRun[] = res.map((r) => {
        const sec = tripIdStartSeconds(r._id);
        return {
          tripId: r._id,
          route: routeSlug(r.routeId),
          direction: r.direction,
          start:
            sec === null
              ? Date.parse(toIso(r.start))
              : serviceDayClockInstant(range.start, sec).getTime(),
          stops: r.stops,
          stopIds: r.stopIds,
        };
      });
      const shut = await shutStopsBySlug(slugs, range);
      const flags: DayFlag[] = flagged.map((c) => {
        const start = c.scheduled_start ? Date.parse(c.scheduled_start) : null;
        return {
          tripId: c.trip_id,
          route: c.slug,
          direction: c.direction_id,
          start,
          stage: c.stage,
          closedStops: shutAt(shut.get(c.slug), start, c.direction_id),
        };
      });
      // An open day defers a flag whose next trip may not have been read yet.
      const now = Date.now();
      return riderWaitPenalties(runs, flags, now < range.end.getTime() ? now : undefined);
    },
    ["rider-wait-v4", date, String(revalidate)],
    date,
    revalidate,
  );
}

/**
 * What cancellations add to each route's figures over a window, summed across
 * its service days. Days that have not started are skipped.
 * @param range - The window.
 * @returns Route slug to its penalty.
 */
export function getRouteRiderWait(range: DateRange): Promise<Record<string, Penalty>> {
  return getRiderWaitOfDates(serviceDatesInRange(range), null);
}

/**
 * What cancellations add to each route's figures over a set of service days,
 * optionally only those of trips due to start in a part of the day. Days that
 * have not started are skipped.
 * @param dates - Service dates (`YYYY-MM-DD`).
 * @param hours - The part of the day, or null for all of it.
 * @returns Route slug to its penalty.
 */
export async function getRiderWaitOfDates(
  dates: readonly string[],
  hours: HourRange | null,
): Promise<Record<string, Penalty>> {
  const now = new Date();
  const today = nzServiceDayString(now);
  const started = dates.filter((d) => nzServiceDayRange(d).start <= now);
  const days = await Promise.all(
    started.map((d) => riderWaitOfDay(d, dayEntryRevalidate(d, today))),
  );
  const out: Record<string, Penalty> = {};
  for (const day of days) {
    const routes = hours ? penaltiesInHours(day.trips, hours) : day.routes;
    for (const [slug, p] of Object.entries(routes)) {
      out[slug] = out[slug] ? addPenalties(out[slug], p) : p;
    }
  }
  return out;
}

/**
 * What each flagged trip adds on one service day, for the route trip board.
 * @param range - The service-day window.
 * @returns Trip id to its penalty.
 */
export async function getTripRiderWait(range: DateRange): Promise<Record<string, TripPenalty>> {
  const [date] = serviceDatesInRange(range);
  return date ? (await riderWaitOfDay(date, dayEntryRevalidate(date))).trips : {};
}
