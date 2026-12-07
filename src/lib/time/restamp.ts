// src/lib/time/restamp.ts
// The one decision the one-off service-day restamp makes that nothing else
// needs: where a stored DailyRouteSummary stamp moves to when the boundary hour
// changes. The per-run decisions it also drives live in run-day.ts, because
// ingest asks the same questions live.
import { nzServiceDayRange, nzServiceDayString } from "@/lib/time/service-day";

/**
 * The service-day start instant a stored summary stamp should carry under a new boundary hour. The
 * service date never moves, only the instant, and the pair of hours makes the relabel exactly
 * invertible for a rollback. The caller must select only rows still stamped at `fromHour`, so a
 * repeated run is a no-op rather than stepping the stamp a further day.
 * @param stamped - The stored `date`.
 * @param fromHour - The boundary hour the stamp was written under.
 * @param toHour - The boundary hour the new stamp uses.
 * @returns The new stamp.
 */
export function restampedSummaryDate(stamped: Date, fromHour: number, toHour: number): Date {
  return nzServiceDayRange(nzServiceDayString(stamped, fromHour), toHour).start;
}
