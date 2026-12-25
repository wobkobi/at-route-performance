// src/lib/data/service-hour.ts
// The hour an arrival is filed under, shared by the stop boards and the stop page
// so an hour's figures on one match the other.
import { NZ_TZ, SERVICE_START_HOUR, type DateRange } from "@/lib/time/service-day";
import type { Prisma } from "@prisma/client";

/**
 * Mongo expression for the Auckland clock hour of a reading's `scheduledAt`. A run's
 * tail past the day's 4am end would read as 4am-6am, the day's first hours, so it
 * goes in the last hour instead, with the day's other after-midnight calls.
 * Compared as epoch ms, so no date literal crosses the raw command.
 * @param range - The one service day being bucketed.
 * @returns The expression, giving 0-23.
 */
export function serviceHourExpr(range: DateRange): Prisma.InputJsonObject {
  return {
    $cond: [
      { $lt: [{ $toLong: "$scheduledAt" }, range.end.getTime()] },
      { $hour: { date: "$scheduledAt", timezone: NZ_TZ } },
      (SERVICE_START_HOUR + 23) % 24,
    ],
  };
}
