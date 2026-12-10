// src/lib/feed/trip-stop-ends.ts
// Each trip's first and last stop from tripMeta, with the times that tell its real departure and
// arrival from a call at the same stop partway through, held across polls, so ingest can mark
// them (see isOriginDeparture and isLastStopArrival).
import { findRows } from "@/lib/data/raw";

/** A trip's first and last stop, and the scheduled times of the calls at them. */
export interface TripStopEnds {
  firstStopId: string;
  lastStopId: string;
  /** Scheduled arrival of the final call, GTFS seconds. */
  lastStopSec?: number;
  /** Scheduled arrival of the latest earlier call at the last stop, GTFS seconds. */
  lastStopEarlierSec?: number;
  /** Scheduled departure of the earliest later call at the first stop, GTFS seconds. */
  firstStopLaterSec?: number;
}

/**
 * Trips held before the whole set is dropped and read afresh. A day runs about 12,000 trips,
 * so this holds several days and is cleared rarely.
 */
const MAX_HELD = 50_000;

/**
 * How long a trip held without any end time waits before it is read again. Every trip the zip
 * times gets its times from the nightly sync, so one read stored before that sync fills in within
 * this; a trip that legitimately has none (one filled from AT's API) costs one read per trip per
 * interval rather than one per poll.
 */
const UNTIMED_REREAD_MS = 3 * 3_600_000;

/** A held trip's ends, and when an entry without end times was read (null once it has them). */
interface Held {
  ends: TripStopEnds;
  untimedReadAt: number | null;
}

/** Trip id to its ends, for the life of the process: a trip's stops do not change. */
const held = new Map<string, Held>();

/** A tripMeta row as read here. */
interface MetaRow {
  _id: string;
  startStopIds?: string[];
  lastStopId?: string;
  lastStopSec?: number | null;
  lastStopEarlierSec?: number | null;
  firstStopLaterSec?: number | null;
}

/**
 * Whether a trip has to be read from tripMeta: it is not held, or is held without end times and
 * was read long enough ago that the nightly sync may since have filled them in.
 * @param id - Trip id.
 * @param now - The current instant, epoch ms.
 * @returns True when the trip should be read.
 */
function needsRead(id: string, now: number): boolean {
  const h = held.get(id);
  if (!h) return true;
  return h.untimedReadAt !== null && now - h.untimedReadAt >= UNTIMED_REREAD_MS;
}

/**
 * The first and last stop of each trip named, with their call times, from memory where held and
 * in one indexed read for the rest. A trip tripMeta does not know yet (the nightly sync has not
 * reached it) is left out and asked for again on the next poll.
 * @param tripIds - Trip ids, repeats allowed.
 * @returns Trip id to its ends, for the trips tripMeta knows.
 */
export async function tripStopEnds(tripIds: Iterable<string>): Promise<Map<string, TripStopEnds>> {
  const ids = [...new Set(tripIds)];
  const now = Date.now();
  const missing = ids.filter((id) => needsRead(id, now));
  if (missing.length > 0) {
    if (held.size + missing.length > MAX_HELD) held.clear();
    const rows = await findRows<MetaRow>(
      "tripMeta",
      { _id: { $in: missing } },
      {
        startStopIds: 1,
        lastStopId: 1,
        lastStopSec: 1,
        lastStopEarlierSec: 1,
        firstStopLaterSec: 1,
      },
    );
    for (const r of rows) {
      const first = r.startStopIds?.[0];
      if (!first || !r.lastStopId) continue;
      const ends: TripStopEnds = { firstStopId: first, lastStopId: r.lastStopId };
      if (r.lastStopSec != null) ends.lastStopSec = r.lastStopSec;
      if (r.lastStopEarlierSec != null) ends.lastStopEarlierSec = r.lastStopEarlierSec;
      if (r.firstStopLaterSec != null) ends.firstStopLaterSec = r.firstStopLaterSec;
      const timed =
        ends.lastStopSec !== undefined ||
        ends.lastStopEarlierSec !== undefined ||
        ends.firstStopLaterSec !== undefined;
      held.set(r._id, { ends, untimedReadAt: timed ? null : now });
    }
  }
  const out = new Map<string, TripStopEnds>();
  for (const id of ids) {
    const h = held.get(id);
    if (h) out.set(id, h.ends);
  }
  return out;
}
