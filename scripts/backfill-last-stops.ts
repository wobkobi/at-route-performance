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
 * `--fix` re-judges the rows already stored for trips that call at their last stop partway through
 * (route 128 at Helensville), which ingest marked by stop id alone: it sets the flag on a final
 * call missing it and unsets it on the call partway through. It reads only the trips whose
 * tripMeta carries lastStopEarlierSec, so it waits for the nightly sync to have stored those
 * times. Loops carry it too, but ingest already told a loop's two calls apart by time, so they
 * are left out.
 *
 * Usage:
 *   npx tsx --env-file=.env.local scripts/backfill-last-stops.ts --from=2026-12-03 --to=2026-12-06 [--fix] [--dry-run]
 */
import { findRows } from "@/lib/data/raw";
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
const fix = process.argv.includes("--fix");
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

/** A stored reading, as far as the rule reads it. */
interface Reading {
  id: string;
  tripId: string;
  stopId: string;
  scheduledAt: Date;
  serviceDate: string | null;
}

/**
 * Ingest's own rule for one reading, placed on the reading's stored service day.
 * @param r - The reading.
 * @param ends - Trip id to its stop ends.
 * @returns True when the reading should carry the flag.
 */
function shouldMark(r: Reading, ends: Awaited<ReturnType<typeof tripStopEnds>>): boolean {
  const sec = tripIdStartSeconds(r.tripId);
  const dayStart = r.serviceDate ? nzServiceDayRange(r.serviceDate).start : null;
  const startMs =
    sec === null || !dayStart ? null : serviceDayClockInstant(dayStart, sec).getTime();
  return isLastStopArrival(
    r.stopId,
    r.scheduledAt.getTime(),
    ends.get(r.tripId),
    startMs,
    dayStart?.getTime() ?? null,
  );
}

/**
 * Write one value of the flag to the rows named, in batches.
 * @param ids - Row ids.
 * @param value - True to set the flag, false to unset it.
 */
async function writeFlag(ids: string[], value: boolean): Promise<void> {
  for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
    await prisma.arrivalEvent.updateMany({
      where: { id: { in: ids.slice(i, i + UPDATE_BATCH) } },
      data: { lastStop: value ? true : { unset: true } },
    });
  }
}

if (fix) {
  // Trips with a second call at the end in question, loops left out (see the header).
  const metas = await findRows<{ _id: string; startStopIds?: string[]; lastStopId?: string }>(
    "tripMeta",
    { lastStopEarlierSec: { $type: "number" } },
    { startStopIds: 1, lastStopId: 1 },
  );
  const fixTrips = metas.filter((m) => m.startStopIds?.[0] !== m.lastStopId).map((m) => m._id);
  console.log(`${tag}${fixTrips.length} trips to re-judge.`);
  let totalSet = 0;
  let totalUnset = 0;
  for (const date of fixTrips.length > 0 ? dates : []) {
    const { start, end } = nzServiceDayRange(date);
    let set = 0;
    let unset = 0;
    for (let sliceMs = start.getTime(); sliceMs < end.getTime(); sliceMs += HOUR_MS) {
      const rows = await prisma.arrivalEvent.findMany({
        where: {
          scheduledAt: { gte: new Date(sliceMs), lt: new Date(sliceMs + HOUR_MS) },
          tripId: { in: fixTrips },
        },
        select: {
          id: true,
          tripId: true,
          stopId: true,
          scheduledAt: true,
          serviceDate: true,
          lastStop: true,
        },
      });
      if (rows.length === 0) continue;
      const ends = await tripStopEnds(rows.map((r) => r.tripId));
      const toSet: string[] = [];
      const toUnset: string[] = [];
      for (const r of rows) {
        const want = shouldMark(r, ends);
        if (want && r.lastStop !== true) toSet.push(r.id);
        else if (!want && r.lastStop === true) toUnset.push(r.id);
      }
      set += toSet.length;
      unset += toUnset.length;
      if (dryRun) continue;
      await writeFlag(toSet, true);
      await writeFlag(toUnset, false);
    }
    totalSet += set;
    totalUnset += unset;
    console.log(`${tag}${date}: ${set} set, ${unset} unset`);
  }
  console.log(`${tag}Set ${totalSet} and unset ${totalUnset} across ${dates.length} service days.`);
  await prisma.$disconnect();
  process.exit(0);
}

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
    const ids = rows.filter((r) => shouldMark(r, ends)).map((r) => r.id);
    marked += ids.length;
    if (dryRun) continue;
    await writeFlag(ids, true);
  }
  totalMarked += marked;
  console.log(`${tag}${date}: ${marked} of ${scanned} unmarked readings are last-stop arrivals`);
}

console.log(`${tag}Marked ${totalMarked} readings across ${dates.length} service days.`);
await prisma.$disconnect();
