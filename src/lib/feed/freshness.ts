// src/lib/feed/freshness.ts
// How old AT's realtime data is when the ingest reads it. A poll can succeed
// against a feed AT has stopped updating: the request answers 200 with the same
// snapshot every time, so only the timestamps inside it show the data is stale.

/**
 * How old a feed timestamp may be before the ingest warns. The ingest polls
 * every two minutes and AT stamps each snapshot within seconds of serving it,
 * so five minutes is past any normal lag without waiting a quarter hour to say so.
 */
export const FEED_STALE_SEC = 5 * 60;

/** The feed timestamps one poll read, epoch seconds, null where the feed gave none. */
export interface FeedStamps {
  /** The trip-updates feed's `header.timestamp`. */
  tripHeaderAt: number | null;
  /** The vehicle-locations feed's `header.timestamp`. */
  vehicleHeaderAt: number | null;
  /** The newest position `timestamp` across every vehicle in that feed. */
  vehicleNewestAt: number | null;
}

/** The same stamps as ages in whole seconds, null where the stamp is unknown. */
export interface FeedAges {
  tripHeaderAgeSec: number | null;
  vehicleHeaderAgeSec: number | null;
  vehicleNewestAgeSec: number | null;
}

/**
 * An epoch-seconds stamp from the feed, which sends some numbers as numeric
 * strings. Zero and negatives read as missing: a protobuf default of 0 means
 * the field was never set, not that the data dates from 1970.
 * @param raw - The raw field.
 * @returns Epoch seconds, or null.
 */
export function feedEpochSec(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Seconds between a feed stamp and now, clamped at zero so a stamp a moment
 * ahead of this server's clock reads as fresh rather than negative.
 * @param at - Epoch seconds, or null.
 * @param nowMs - The current instant, epoch milliseconds.
 * @returns The age in whole seconds, or null when the stamp is unknown.
 */
export function feedAgeSec(at: number | null, nowMs: number): number | null {
  if (at == null) return null;
  return Math.max(0, Math.round(nowMs / 1000 - at));
}

/**
 * Every stamp from one poll as an age.
 * @param stamps - The poll's feed stamps.
 * @param nowMs - The current instant, epoch milliseconds.
 * @returns The ages, keyed to match the log line.
 */
export function feedAges(stamps: FeedStamps, nowMs: number): FeedAges {
  return {
    tripHeaderAgeSec: feedAgeSec(stamps.tripHeaderAt, nowMs),
    vehicleHeaderAgeSec: feedAgeSec(stamps.vehicleHeaderAt, nowMs),
    vehicleNewestAgeSec: feedAgeSec(stamps.vehicleNewestAt, nowMs),
  };
}

/**
 * Which ages are past the limit. An unknown age is not counted: a feed that
 * failed to read already logs its own warning, and a missing header is not
 * evidence that the data is old.
 * @param ages - The poll's feed ages.
 * @param limitSec - The most an age may be, inclusive.
 * @returns The names of the stale ages, empty when every known age is fresh.
 */
export function staleFeedAges(
  ages: FeedAges,
  limitSec: number = FEED_STALE_SEC,
): (keyof FeedAges)[] {
  return (Object.keys(ages) as (keyof FeedAges)[]).filter((k) => {
    const age = ages[k];
    return age != null && age > limitSec;
  });
}
