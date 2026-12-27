// src/lib/vehicle/concurrency.ts
// How busy one service day was: the vehicles and trips that ran, and how many
// vehicles were on a trip at once, minute by minute, folded into an hourly peak
// and the day's own peak.

import { MODES, type Mode } from "@/lib/mode";
import { routeSlug } from "@/lib/route/slug";

/** One trip one vehicle carried, timed in minutes from the service day's start. */
export interface TripSpan {
  /** Vehicle id. */
  v: string;
  /** Trip id. */
  t: string;
  /** Route id. */
  r: string;
  /** Minute of the first recorded stop. */
  s: number;
  /** Minute of the last recorded stop. */
  e: number;
}

/** The most vehicles out at once, and the first minute that many were. */
export interface Peak {
  count: number;
  /** Minutes from the service day's start. */
  minute: number;
}

/**
 * Whether a mode's trips can be timed. AT often records a ferry trip at only one stop, which
 * leaves no way to tell how long the ferry was out, so ferries never count as out at once.
 * @param mode - The mode, or undefined for an unknown route.
 * @returns True when first to last stop spans the trip.
 */
function isTimed(mode: Mode | undefined): boolean {
  return mode !== undefined && mode !== "FERRY";
}

/** One mode's day. */
export interface ModeBusyness {
  mode: Mode;
  vehicles: number;
  trips: number;
  /** Null for ferries, whose trips cannot be timed. */
  peak: Peak | null;
}

/** One route's day, its feed versions folded together. */
export interface RouteBusyness {
  slug: string;
  /** One of the route's ids, to look its name up by. */
  routeId: string;
  mode: Mode;
  vehicles: number;
  trips: number;
}

/** Minutes between the points of {@link DayBusyness.seen}. */
export const SEEN_STEP_MIN = 15;

/** One service day's activity. */
export interface DayBusyness {
  vehicles: number;
  trips: number;
  /** Buses and trains only; null when neither ran. */
  peak: Peak | null;
  /** The most buses and trains out at once in each hour from the day's start; 23 to 25 entries. */
  hours: number[];
  /**
   * Distinct vehicles that had started a trip by the end of each {@link SEEN_STEP_MIN} minutes,
   * for judging how much of a day is usually out by a given time.
   */
  seen: number[];
  /** The modes that ran, in display order. */
  modes: ModeBusyness[];
  /** The routes that used the most vehicles, most first. */
  routes: RouteBusyness[];
}

/** A day's activity with the moment it was counted, which a cached count can be well behind. */
export interface CountedDay extends DayBusyness {
  /** When the count was taken, epoch ms. */
  asOf: number;
}

/**
 * Vehicles on a trip in each minute of the day. A vehicle's trips are marked on its own
 * timeline first, so two trips that overlap or share a minute count it once. A span
 * includes its last minute, so a trip recorded at one stop still counts for that minute.
 * @param spans - The day's trips.
 * @param dayMinutes - The service day's length in minutes.
 * @returns A count per minute.
 */
function vehiclesPerMinute(spans: readonly TripSpan[], dayMinutes: number): Uint16Array {
  const byVehicle = new Map<string, TripSpan[]>();
  for (const span of spans) {
    const list = byVehicle.get(span.v);
    if (list) list.push(span);
    else byVehicle.set(span.v, [span]);
  }
  const counts = new Uint16Array(dayMinutes);
  for (const trips of byVehicle.values()) {
    // The first minute this vehicle has not been counted in yet.
    let from = 0;
    for (const { s, e } of trips.toSorted((a, b) => a.s - b.s)) {
      // A late run can finish after the day closes; only the part inside it counts.
      const last = Math.min(e, dayMinutes - 1);
      for (let m = Math.max(s, from); m <= last; m++) counts[m] = (counts[m] ?? 0) + 1;
      from = Math.max(from, last + 1);
    }
  }
  return counts;
}

/**
 * The highest count and the first minute it was reached.
 * @param counts - A count per minute.
 * @returns The peak, or null when nothing was out.
 */
function peakOf(counts: Uint16Array): Peak | null {
  let peak: Peak | null = null;
  counts.forEach((count, minute) => {
    if (count > (peak?.count ?? 0)) peak = { count, minute };
  });
  return peak;
}

/**
 * How many different values a field takes.
 * @param spans - The trips.
 * @param field - The vehicle or trip id.
 * @returns The distinct count.
 */
function distinct(spans: readonly TripSpan[], field: "v" | "t"): number {
  return new Set(spans.map((s) => s[field])).size;
}

/**
 * How many vehicles had started their first trip by the end of each step of the day.
 * @param spans - The trips.
 * @param dayMinutes - The service day's length in minutes.
 * @returns A running count, ending on every vehicle.
 */
function vehiclesSeen(spans: readonly TripSpan[], dayMinutes: number): number[] {
  const first = new Map<string, number>();
  for (const { v, s } of spans) first.set(v, Math.min(first.get(v) ?? s, s));
  const seen = new Array<number>(Math.ceil(dayMinutes / SEEN_STEP_MIN)).fill(0);
  for (const s of first.values()) {
    // A run that starts after the day closes still belongs to it, so it joins the last step.
    const step = Math.min(Math.floor(s / SEEN_STEP_MIN), seen.length - 1);
    seen[step] = (seen[step] ?? 0) + 1;
  }
  let total = 0;
  return seen.map((n) => (total += n));
}

/**
 * Fold one service day's trips into its activity. A trip on a route missing from the mode
 * map is left out, as the vehicles board leaves it out. A trip handed from one vehicle to
 * another counts once as a trip and once for each vehicle.
 * @param spans - One row per vehicle and trip.
 * @param modeOf - Route id > mode.
 * @param dayMinutes - The service day's length in minutes, which daylight saving changes.
 * @param routeLimit - The most routes to keep.
 * @returns The day's activity.
 */
export function summariseDay(
  spans: readonly TripSpan[],
  modeOf: ReadonlyMap<string, Mode>,
  dayMinutes: number,
  routeLimit = 10,
): DayBusyness {
  const known = spans.filter((s) => modeOf.has(s.r));
  const perMinute = vehiclesPerMinute(
    known.filter((s) => isTimed(modeOf.get(s.r))),
    dayMinutes,
  );

  const modes = MODES.flatMap((mode): ModeBusyness[] => {
    const own = known.filter((s) => modeOf.get(s.r) === mode);
    if (own.length === 0) return [];
    return [
      {
        mode,
        vehicles: distinct(own, "v"),
        trips: distinct(own, "t"),
        peak: isTimed(mode) ? peakOf(vehiclesPerMinute(own, dayMinutes)) : null,
      },
    ];
  });

  const bySlug = new Map<string, TripSpan[]>();
  for (const span of known) {
    const slug = routeSlug(span.r);
    const list = bySlug.get(slug);
    if (list) list.push(span);
    else bySlug.set(slug, [span]);
  }
  const routes = [...bySlug]
    .flatMap(([slug, own]): RouteBusyness[] => {
      const routeId = own[0]?.r;
      const mode = routeId === undefined ? undefined : modeOf.get(routeId);
      if (routeId === undefined || !mode) return [];
      return [{ slug, routeId, mode, vehicles: distinct(own, "v"), trips: distinct(own, "t") }];
    })
    .sort((a, b) => b.vehicles - a.vehicles || b.trips - a.trips || a.slug.localeCompare(b.slug))
    .slice(0, routeLimit);

  return {
    vehicles: distinct(known, "v"),
    trips: distinct(known, "t"),
    peak: peakOf(perMinute),
    hours: Array.from({ length: Math.ceil(dayMinutes / 60) }, (_, h) =>
      Math.max(0, ...perMinute.subarray(h * 60, (h + 1) * 60)),
    ),
    seen: vehiclesSeen(known, dayMinutes),
    modes,
    routes,
  };
}
