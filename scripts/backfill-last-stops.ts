// scripts/backfill-last-stops.ts
/**
 * One-off backfill of ArrivalEvent.lastStop for readings stored before ingest began marking
 * them: each trip's arrival at its last stop, which every share and average scores as on time
 * when early (see scoreLastStopStage in lib/deviation.ts). The rule is ingest's own,
 * isLastStopArrival against the trip's stop ends in tripMeta, so a backfilled day reads as a
 * day ingest marked live.
 *
 * Walks scheduledAt in one-hour slices over the service days asked for - index-backed, so the
 * NAS-hosted Mongo never holds a large working set - and marks only rows not marked yet, so a
 * re-run after a partial failure picks up where it stopped. Safe while ingest is live.
 *
 * A summarised day's DailyRouteSummary and HourlyRouteSummary still score those early arrivals
 * as early until the day is aggregated again: re-run scripts/backfill-aggregate.ts for those days
 * afterwards.
 *
 * Usage:
 *   npx tsx --env-file=.env.local scripts/backfill-last-stops.ts --from=2026-12-03 --to=2026-12-06 [--dry-run]
 */
import { prisma } from "@/lib/db";
import { isLastStopArrival } from "@/lib/deviation";
import { tripStopEnds } from "@/lib/feed/trip-stop-ends";
import {
  nzServiceDayRange,
  serviceDatesInRange,
  serviceDayClockInstant,
} from "@/lib/time/service-day";
import { tripIdStartSeconds } from "@/lib/trip/id";

const dryRun = process.argv.includes("--dry-run");
const tag = dryRun ? "[DRY RUN] " : "";

/**
 * A `--name=YYYY-MM-DD` argument.
 * @param name - The argument's name.
 * @returns Its date, or null when absent or malformed.
 */
function dateArg(name: string): string | null {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

const from = dateArg("from");
const to = dateArg("to") ?? from;
if (!from || !to) {
  console.error("Pass --from=YYYY-MM-DD (and optionally --to=YYYY-MM-DD).");
  process.exit(1);
}

const HOUR_MS = 3_600_000;
const UPDATE_BATCH = 1000;

const dates = serviceDatesInRange({
  start: nzServiceDayRange(from).start,
  end: nzServiceDayRange(to).end,
});

let totalMarked = 0;
for (const date of dates) {
  const { start, end } = nzServiceDayRange(date);
  let scanned = 0;
  let marked = 0;
  for (let sliceMs = start.getTime(); sliceMs < end.getTime(); sliceMs += HOUR_MS) {
    const rows = await prisma.arrivalEvent.findMany({
      where: {
        scheduledAt: { gte: new Date(sliceMs), lt: new Date(sliceMs + HOUR_MS) },
        // Unset, not `not: true`: Prisma reads that as excluding rows without the field.
        lastStop: { isSet: false },
      },
      select: { id: true, tripId: true, stopId: true, scheduledAt: true, serviceDate: true },
    });
    if (rows.length === 0) continue;
    scanned += rows.length;
    const ends = await tripStopEnds(rows.map((r) => r.tripId));
    const ids = rows
      .filter((r) => {
        const sec = tripIdStartSeconds(r.tripId);
        const startMs =
          sec === null || !r.serviceDate
            ? null
            : serviceDayClockInstant(nzServiceDayRange(r.serviceDate).start, sec).getTime();
        return isLastStopArrival(r.stopId, r.scheduledAt.getTime(), ends.get(r.tripId), startMs);
      })
      .map((r) => r.id);
    marked += ids.length;
    if (dryRun) continue;
    for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
      await prisma.arrivalEvent.updateMany({
        where: { id: { in: ids.slice(i, i + UPDATE_BATCH) } },
        data: { lastStop: true },
      });
    }
  }
  totalMarked += marked;
  console.log(`${tag}${date}: ${marked} of ${scanned} unmarked readings are last-stop arrivals`);
}

console.log(`${tag}Marked ${totalMarked} readings across ${dates.length} service days.`);
await prisma.$disconnect();
