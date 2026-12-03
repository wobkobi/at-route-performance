// src/lib/data/stop-live.ts
// Realtime status for a stop's departures in the next hour, for the Live column
// and the "Next departures" list. Reads what the site already holds rather than
// calling AT per request: the shared 120s vehicle snapshot, the cancellations the
// per-minute ingest stores, and the predictions it stores for this stop's visits.

import { prisma, readFallback } from "@/lib/db";
import { NO_DELAY_SOURCE } from "@/lib/deviation";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import {
  LIVE_HORIZON_SEC,
  type LiveDepartureStatus,
  mergeLiveStatus,
} from "@/lib/stop/live-departures";

/**
 * How far back the stored-prediction read reaches: a run due a minute ago that
 * has not left yet is still on the board, and its prediction was stored against
 * a scheduled time just behind now.
 */
const PREDICTION_LOOKBACK_MS = 5 * 60_000;

/**
 * The realtime status of each of a stop's upcoming departures. All three reads
 * are bounded: cancellations by the trips' unique (trip, day) key, predictions
 * by the stop's platform ids and a window just over an hour wide on the
 * (stopId, scheduledAt) index, and the vehicles from the cached snapshot every
 * live view shares. A failed read drops only its own source, so the column
 * shows less rather than failing the board.
 * @param platformIds - The raw GTFS stop ids behind the page (a station's platforms).
 * @param tripIds - The trips departing within the horizon.
 * @param serviceDate - The service date the trips run on (`YYYY-MM-DD`).
 * @param now - The current instant (injectable for tests).
 * @returns Trip id > status, for the trips some source knows about.
 */
export async function getStopLiveStatus(
  platformIds: readonly string[],
  tripIds: readonly string[],
  serviceDate: string,
  now: Date = new Date(),
): Promise<Map<string, LiveDepartureStatus>> {
  if (tripIds.length === 0) return new Map();
  const trips = [...tripIds];
  const [cancelledRows, predictions, vehicles] = await Promise.all([
    prisma.cancelledTrip
      .findMany({ where: { tripId: { in: trips }, serviceDate }, select: { tripId: true } })
      .catch(readFallback("stop-live-cancelled", [] as { tripId: string }[])),
    prisma.arrivalEvent
      .findMany({
        where: {
          stopId: { in: [...platformIds] },
          scheduledAt: {
            gte: new Date(now.getTime() - PREDICTION_LOOKBACK_MS),
            lte: new Date(now.getTime() + LIVE_HORIZON_SEC * 1000 + PREDICTION_LOOKBACK_MS),
          },
          tripId: { in: trips },
          // A loose zero-delay row says the feed had no delay to give, not that
          // the run is on time.
          source: { not: NO_DELAY_SOURCE },
        },
        select: { tripId: true, deviationSec: true },
      })
      .catch(
        readFallback("stop-live-predictions", [] as { tripId: string; deviationSec: number }[]),
      ),
    getLiveVehicles().catch(() => []),
  ]);
  const wanted = new Set(trips);
  const vehicle = new Map<string, number>();
  for (const v of vehicles) {
    if (v.tripId && v.delaySec !== null && wanted.has(v.tripId)) vehicle.set(v.tripId, v.delaySec);
  }
  return mergeLiveStatus(trips, {
    cancelled: new Set(cancelledRows.map((r) => r.tripId)),
    atStop: new Map(predictions.map((p) => [p.tripId, p.deviationSec])),
    vehicle,
  });
}
