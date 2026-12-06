// src/lib/feed/trip-stop-ends.ts
// Each trip's first and last stop from tripMeta, held across polls, so ingest can tell a trip's
// departure from its first stop apart from its arrivals (see isOriginDeparture).
import { findRows } from "@/lib/data/raw";

/** A trip's first and last stop. */
export interface TripStopEnds {
  firstStopId: string;
  lastStopId: string;
}

/**
 * Trips held before the whole set is dropped and read afresh. A day runs about 12,000 trips,
 * so this holds several days and is cleared rarely.
 */
const MAX_HELD = 50_000;

/** Trip id to its ends, for the life of the process: a trip's stops do not change. */
const held = new Map<string, TripStopEnds>();

/**
 * The first and last stop of each trip named, from memory where held and in one indexed read
 * for the rest. A trip tripMeta does not know yet (the nightly sync has not reached it) is
 * left out and asked for again on the next poll.
 * @param tripIds - Trip ids, repeats allowed.
 * @returns Trip id to its ends, for the trips tripMeta knows.
 */
export async function tripStopEnds(tripIds: Iterable<string>): Promise<Map<string, TripStopEnds>> {
  const ids = [...new Set(tripIds)];
  const missing = ids.filter((id) => !held.has(id));
  if (missing.length > 0) {
    if (held.size + missing.length > MAX_HELD) held.clear();
    const rows = await findRows<{ _id: string; startStopIds?: string[]; lastStopId?: string }>(
      "tripMeta",
      { _id: { $in: missing } },
      { startStopIds: 1, lastStopId: 1 },
    );
    for (const r of rows) {
      const first = r.startStopIds?.[0];
      if (first && r.lastStopId) held.set(r._id, { firstStopId: first, lastStopId: r.lastStopId });
    }
  }
  const out = new Map<string, TripStopEnds>();
  for (const id of ids) {
    const ends = held.get(id);
    if (ends) out.set(id, ends);
  }
  return out;
}
