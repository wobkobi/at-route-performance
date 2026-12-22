// src/lib/feed/at.ts
// Types and fetcher for AT's GTFS-RT trip-update feed. AT's JSON
// deviates from the standard shape in ways the normaliser has to absorb: the
// payload may be wrapped in a legacy `response` envelope, a single stop-time
// update can arrive as an object rather than an array, and `delay` sometimes
// sits at the trip_update root. The fetcher retries 429s and transient 5xx with
// exponential backoff (capped at 60s) and a one-shot retry on the first
// timeout/network blip, since AT's realtime endpoint rate-limits and stalls
// under load.

import { AtCallHeldError, atFetch, refusalReason, type AtCallSource } from "@/lib/feed/at-calls";
import { isObj, retryDelay, sleep } from "@/lib/utils";

export interface DelayTime {
  time?: number;
  delay?: number | null;
}
export interface StopTimeUpdate {
  stop_id: string;
  stop_sequence?: number;
  arrival?: DelayTime;
  departure?: DelayTime;
  /**
   * GTFS-RT stop schedule relationship: 0=SCHEDULED, 1=SKIPPED, 2=NO_DATA. AT sends
   * a SKIPPED stop with no times, sometimes on a trip hours before it starts.
   */
  schedule_relationship?: number;
}
export interface Trip {
  trip_id: string;
  route_id: string;
  /** Scheduled start "HH:MM:SS"; hours may exceed 23 for post-midnight trips. */
  start_time?: string;
  /** GTFS service date the run belongs to, `YYYYMMDD`. The run's own day, not the poll's. */
  start_date?: string;
  /** GTFS-RT schedule relationship: 0=SCHEDULED, 1=ADDED, 2=UNSCHEDULED, 3=CANCELED. */
  schedule_relationship?: number;
  /** GTFS `direction_id`, 0 or 1. */
  direction_id?: number;
}
export interface TripUpdate {
  trip: Trip;
  stop_time_update?: StopTimeUpdate[] | StopTimeUpdate;
  timestamp?: number;
  delay?: number; // seen at root of trip_update in AT JSON
  vehicle?: { id?: string };
}
export interface Entity {
  id: string;
  trip_update?: TripUpdate;
}
export interface AtTripUpdates {
  /** Feed header; `timestamp` is epoch seconds, sometimes sent as a numeric string. */
  header?: { timestamp?: number | string };
  entity: Entity[];
}

/**
 * Normalise AT feed shape (handles legacy `response.entity` and singular STU).
 * @param raw - Arbitrary JSON.
 * @returns Normalised feed.
 */
export function toTripUpdates(raw: unknown): AtTripUpdates {
  const root = isObj(raw) && isObj(raw.response) ? raw.response : raw;
  const entity =
    isObj(root) && Array.isArray((root as { entity?: unknown }).entity)
      ? ((root as { entity: unknown[] }).entity as Entity[])
      : [];
  // coerce STU to array if present as object
  for (const e of entity) {
    const tu = e.trip_update;
    if (tu && tu.stop_time_update && !Array.isArray(tu.stop_time_update)) {
      tu.stop_time_update = [tu.stop_time_update];
    }
  }
  const header =
    isObj(root) && isObj(root.header)
      ? (root.header as { timestamp?: number | string })
      : undefined;
  return { header, entity };
}

const DEFAULT_AT_URL = "https://api.at.govt.nz/realtime/legacy/tripupdates";

// Whether the last poll failed. While AT is down each poll retries once rather than
// three times, so a long outage does not use up the day's retries.
let pollFailing = false;

/**
 * Fetch Auckland Transport GTFS-RT trip updates (JSON) with retry logic for 429s.
 * @param source - What the read is for: the poll unless a page asks.
 * @param retries - Number of retry attempts (default: 3, or 1 when the last poll failed).
 * @returns Parsed and validated feed.
 * @throws {Error} If all retries are exhausted or a non-retryable error occurs.
 */
export async function fetchATTripUpdates(
  source: AtCallSource = "poll",
  retries = source === "poll" && pollFailing ? 1 : 3,
): Promise<AtTripUpdates> {
  try {
    const feed = await readTripUpdates(source, retries);
    if (source === "poll") pollFailing = false;
    return feed;
  } catch (err) {
    if (source === "poll") pollFailing = true;
    throw err;
  }
}

/**
 * Read the feed for {@link fetchATTripUpdates}.
 * @param source - What the read is for.
 * @param retries - Number of retry attempts.
 * @returns Parsed and validated feed.
 * @throws {Error} If all retries are exhausted or a non-retryable error occurs.
 */
async function readTripUpdates(source: AtCallSource, retries: number): Promise<AtTripUpdates> {
  const url = process.env.AT_TRIPUPDATES_URL ?? DEFAULT_AT_URL;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await atFetch(url, attempt > 0 && source === "poll" ? "retry" : source);

      // Retry rate limiting (429) and transient server errors (5xx) with backoff
      if (res.status === 429 || res.status >= 500) {
        const backoffMs = retryDelay(attempt);
        console.warn(
          `[AT-API] ${res.status} ${res.statusText}. Retrying in ${backoffMs}ms... (attempt ${attempt + 1}/${retries + 1})`,
        );

        if (attempt < retries) {
          lastError = new Error(`AT API ${res.status} ${res.statusText}`);
          await sleep(backoffMs);
          continue; // Retry
        }
        throw new Error(`AT API ${res.status} after ${retries + 1} attempts`);
      }

      // Other errors are thrown immediately (no retry)
      if (!res.ok) {
        throw new Error(`AT API ${res.status} ${res.statusText}${await refusalReason(res)}`);
      }

      const raw: unknown = await res.json();
      return toTripUpdates(raw);
    } catch (err) {
      // A retry that was held says nothing about why the first try failed.
      if (err instanceof AtCallHeldError && lastError) throw lastError;
      lastError = err instanceof Error ? err : new Error(String(err));

      // Don't retry on timeout or network errors unless it's the first attempt
      if (
        attempt === 0 &&
        (lastError.name === "TimeoutError" || lastError.message.includes("fetch"))
      ) {
        console.warn(`[AT-API] ${lastError.message}. Retrying once...`);
        await sleep(retryDelay(attempt));
        continue;
      }

      // Otherwise, throw immediately
      throw lastError;
    }
  }

  throw lastError ?? new Error("AT API fetch failed");
}
