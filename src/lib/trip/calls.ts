// src/lib/trip/calls.ts
// Which timetabled call a reading belongs to. A loop, or a trip that comes back past a
// stop, calls at the same stop more than once, so the stop id alone cannot say.
import { pushTo } from "@/lib/collections";
import type { MapStop } from "@/lib/route/view";
import { gtfsServiceSeconds, serviceDayClockInstant } from "@/lib/time/service-day";

/** A timetabled call, as far as matching reads it. */
interface Call {
  stop_id: string;
  /** GTFS departure time, or null for a stop with no time. */
  departure_time: string | null;
}

/** A reading, as far as matching reads it. */
interface Reading {
  stop_id: string;
  /** ISO instant it was scheduled at. */
  scheduled_at: string;
}

/**
 * Build the match from a reading to its call in a trip's timetable. At a stop called at more
 * than once it is the call timetabled nearest the reading's own scheduled time. Without times
 * or the day to place them it is the first call, so one reading never fills two rows.
 * @param scheduled - The trip's calls in order.
 * @param dayStart - The run's service-day start, or null when unknown.
 * @returns A function giving a reading's index in `scheduled`, or null when its stop is not listed.
 */
export function callIndexOf(
  scheduled: readonly Call[],
  dayStart: Date | null,
): (reading: Reading) => number | null {
  const callsAt = new Map<string, Array<{ index: number; dueMs: number | null }>>();
  scheduled.forEach((s, index) => {
    const sec = s.departure_time ? gtfsServiceSeconds(s.departure_time) : null;
    const dueMs =
      sec === null || !dayStart ? null : serviceDayClockInstant(dayStart, sec).getTime();
    pushTo(callsAt, s.stop_id, { index, dueMs });
  });
  return (reading) => {
    const calls = callsAt.get(reading.stop_id);
    if (!calls) return null;
    const at = Date.parse(reading.scheduled_at);
    let best = calls[0]!;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const call of calls) {
      if (call.dueMs === null) continue;
      const gap = Math.abs(call.dueMs - at);
      if (gap < bestGap) {
        best = call;
        bestGap = gap;
      }
    }
    return best.index;
  };
}

/**
 * The map's stops for a trip: one dot per stop, coloured by its latest recorded call. Two dots
 * at one spot would let a last stop still to come cover the departure already recorded there.
 * @param stops - The trip's stops in order, repeats allowed.
 * @returns One map stop per stop id, in first-call order.
 */
export function mapDots(
  stops: ReadonlyArray<{
    stop_id: string;
    name: string;
    lat: number;
    lon: number;
    recorded: { deviation_sec: number } | null;
  }>,
): MapStop[] {
  const dots = new Map<string, MapStop>();
  for (const s of stops) {
    if (dots.has(s.stop_id) && !s.recorded) continue;
    dots.set(s.stop_id, {
      stop_id: s.stop_id,
      name: s.name,
      lat: s.lat,
      lon: s.lon,
      avg_delay_sec: s.recorded?.deviation_sec ?? null,
      on_time_pct: null,
    });
  }
  return [...dots.values()];
}
