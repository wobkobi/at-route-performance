// src/lib/data/live-stored.ts
// Which trips in the live feed have no history stored. A trip the realtime
// ingest has never written an arrival for - every trip of a route new to the
// feed (MEX, say), or one run whose operator sends no trip updates - leaves its
// trip page empty, so the map does not draw it.

import { aggregateRows } from "@/lib/data/raw";
import { INGEST_INTERVAL_SEC } from "@/lib/data/revalidate";
import { memCache } from "@/lib/mem-cache";

/**
 * The trips among `tripIds` with no arrival on record, on any day. The answer
 * names only trips that were asked about and came back empty, so a trip that
 * started after the cached lookup is never in it and is drawn. A list of trips
 * with history would do the opposite: a lookup built before a trip began
 * hides it, and one built while nothing ran hides every vehicle at the start
 * of service.
 *
 * Held in process for the feed's two minutes, so every viewer's poll shares
 * one lookup. The caller passes the trips it holds rather than this reading
 * the feed again, so the answer matches the vehicles it is joined to and costs
 * no upstream call. Grouping on `tripId` alone after a match on it lets the
 * server walk the `(tripId, stopId, scheduledAt)` index with a distinct scan:
 * about one key per trip, not a row per stop per day, and no documents.
 * @param tripIds - The live trips to check.
 * @returns The trips among them with no history.
 */
export async function getUnrecordedLiveTrips(tripIds: readonly string[]): Promise<Set<string>> {
  const unrecorded = await memCache<string[]>(
    "live-unrecorded-trips",
    INGEST_INTERVAL_SEC,
    async () => {
      const asked = [...new Set(tripIds)];
      if (asked.length === 0) return [];
      const res = await aggregateRows<{ _id: string }>(
        "ArrivalEvent",
        [{ $match: { tripId: { $in: asked } } }, { $group: { _id: "$tripId" } }],
        10_000,
      );
      const recorded = new Set(res.map((r) => r._id));
      return asked.filter((t) => !recorded.has(t));
    },
  );
  return new Set(unrecorded);
}
