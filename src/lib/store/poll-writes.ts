// src/lib/store/poll-writes.ts
// The bulk writes a realtime poll's rows go out through, shared by the live poll,
// the outage spool's replay and the backup replay. All are safe to repeat: the
// inserts skip duplicate keys and the arrival writes are upserts keyed on the
// stop visit.

import { DUPLICATE_KEY, prisma, runWriteCommand, throwOnWriteErrors } from "@/lib/db";
import { arrivalWriteStages, type ArrivalWrite } from "@/lib/deviation";

/** Max documents per bulk insert command (well under Mongo's limits). */
const INSERT_BATCH = 1000;

/** A cancellation as {@link bulkUpsertCancelled} takes it. */
interface CancelledDoc {
  tripId: string;
  serviceDate: string;
  detectedAt: { $date: string };
}

/** One stop visit as the upsert takes it: the key fields, then the values. */
export interface ArrivalUpsert {
  tripId: string;
  stopId: string;
  scheduledAt: { $date: string };
  write: ArrivalWrite;
}

/**
 * Insert documents in batches, skipping duplicate-key rows (ordered: false) in one round-trip per
 * batch. A duplicate key is the expected result of a repeated poll; any other per-entry error fails
 * the run, since the command resolves even when entries are rejected. Each batch waits out an
 * unreachable database.
 * @param collection - Target collection name.
 * @param docs - Extended-JSON documents (dates as `{ $date }`).
 * @returns Count actually inserted (duplicates excluded).
 */
export async function bulkInsert(
  collection: string,
  docs: Record<string, unknown>[],
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    const res = (await runWriteCommand(() =>
      prisma.$runCommandRaw({
        insert: collection,
        documents: docs.slice(i, i + INSERT_BATCH) as never,
        ordered: false,
      }),
    )) as unknown as { n?: number };
    throwOnWriteErrors(res, [DUPLICATE_KEY], `${collection} insert`);
    inserted += res.n ?? 0;
  }
  return inserted;
}

/**
 * Upsert arrival events keyed on the stop visit `(tripId, stopId, scheduledAt)` in batches, so the
 * latest write wins per visit. The write is a pipeline rather than a blanket `$set`, so a second
 * vehicle claiming a visit cannot overwrite the real arrival (see `arrivalWriteStages` in
 * lib/deviation.ts).
 * @param docs - The visits to write, keys in extended JSON.
 * @returns Count of rows written (matched or upserted).
 */
export async function bulkUpsertArrivals(docs: ArrivalUpsert[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    // The feed is a snapshot of where the buses are now; nothing re-fetches it,
    // so this write waits out a database that is down rather than dropping it.
    const res = (await runWriteCommand(() =>
      prisma.$runCommandRaw({
        update: "ArrivalEvent",
        updates: docs.slice(i, i + INSERT_BATCH).map((doc) => ({
          q: { tripId: doc.tripId, stopId: doc.stopId, scheduledAt: doc.scheduledAt },
          u: arrivalWriteStages(doc.write),
          upsert: true,
        })),
        ordered: false,
      }),
    )) as unknown as { n?: number };
    // Two overlapping polls can race an upsert of the same visit; the loser's
    // duplicate-key error means the row exists, which is the outcome wanted.
    throwOnWriteErrors(res, [DUPLICATE_KEY], "ArrivalEvent upsert");
    written += res.n ?? 0;
  }
  return written;
}

/**
 * Upsert cancellations read at some earlier time, keeping the earliest time each
 * was seen. A plain insert would not do: a live poll made since has usually
 * recorded the same cancellation with a later time, and whether a trip was cut
 * short or reinstated is judged by what it did after that time.
 * @param docs - CancelledTrip documents, dates in extended JSON.
 * @returns Count of rows matched or inserted.
 */
export async function bulkUpsertCancelled(docs: readonly CancelledDoc[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < docs.length; i += INSERT_BATCH) {
    const res = (await runWriteCommand(() =>
      prisma.$runCommandRaw({
        update: "CancelledTrip",
        updates: docs
          .slice(i, i + INSERT_BATCH)
          .map(({ tripId, serviceDate, detectedAt, ...rest }) => ({
            q: { tripId, serviceDate },
            u: { $min: { detectedAt }, $setOnInsert: rest },
            upsert: true,
          })),
        ordered: false,
      }),
    )) as unknown as { n?: number };
    throwOnWriteErrors(res, [DUPLICATE_KEY], "CancelledTrip upsert");
    written += res.n ?? 0;
  }
  return written;
}
