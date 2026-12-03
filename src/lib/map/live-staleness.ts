// src/lib/map/live-staleness.ts
// How the live map tells current positions from old ones. A poll that answers
// 200 with an old list, or a run of polls that fail, would otherwise leave the
// last dots standing as though they were live, with no sign of their age and
// nothing to clear them short of a hard reload.

import { nzClockWithDate } from "@/lib/time/format";

/**
 * A position older than this is not drawn. AT's vehicles report every 30
 * seconds or so while in service, so ten minutes of silence means the vehicle
 * has dropped off the feed, or the feed or a cache in front of it has stopped
 * moving; either way the dot no longer says where anything is.
 */
export const POSITION_MAX_AGE_SEC = 10 * 60;

/**
 * Once the newest position is this old the map says when its positions are
 * from: two and a half poll intervals, so one slow poll does not raise it.
 */
export const POSITIONS_LAG_SEC = 5 * 60;

/** The one field the age checks read. */
interface Seen {
  /** When the position was taken, epoch seconds, or null when the feed sent none. */
  seenAt: number | null;
}

/**
 * The vehicles whose position is recent enough to draw. A vehicle with no
 * timestamp is kept, since the feed not sending one says nothing about its age.
 * @param vehicles - The last poll's vehicles.
 * @param nowMs - The current time, epoch milliseconds.
 * @param maxAgeSec - The oldest position kept, in seconds.
 * @returns The vehicles to draw, in their original order.
 */
export function currentPositions<T extends Seen>(
  vehicles: readonly T[],
  nowMs: number,
  maxAgeSec = POSITION_MAX_AGE_SEC,
): T[] {
  const oldest = nowMs / 1000 - maxAgeSec;
  return vehicles.filter((v) => v.seenAt == null || v.seenAt >= oldest);
}

/**
 * The newest position timestamp among the vehicles.
 * @param vehicles - The vehicles.
 * @returns Epoch seconds, or null when none carries one.
 */
export function newestSeenAt(vehicles: readonly Seen[]): number | null {
  let newest: number | null = null;
  for (const v of vehicles)
    if (v.seenAt != null && (newest == null || v.seenAt > newest)) newest = v.seenAt;
  return newest;
}

/** What the staleness note is worked out from. */
export interface StalenessInput {
  /** Whether the latest poll failed. */
  failed: boolean;
  /** When a poll last succeeded, epoch milliseconds, or null when none has. */
  lastOkAt: number | null;
  /** The newest position in the last good poll, epoch seconds, or null. */
  newestAt: number | null;
  /** The current time, epoch milliseconds. */
  nowMs: number;
}

/**
 * The note the map shows over itself when its positions may be out of date,
 * naming the time they are from so the reader can judge them. A failing poll
 * is reported first, since it is what has to recover; an old newest position
 * after a good poll means AT's feed (or a cache in front of it) has stopped
 * moving. The time carries its date once it is not today's.
 * @param input - The poll state and the clock.
 * @param input.failed - Whether the latest poll failed.
 * @param input.lastOkAt - When a poll last succeeded, epoch milliseconds, or null.
 * @param input.newestAt - The newest position in the last good poll, epoch seconds, or null.
 * @param input.nowMs - The current time, epoch milliseconds.
 * @returns The note, or null when the positions are current.
 */
export function stalenessNote({
  failed,
  lastOkAt,
  newestAt,
  nowMs,
}: StalenessInput): string | null {
  /**
   * An instant as the note words it.
   * @param ms - The instant, epoch milliseconds.
   * @returns Its Auckland clock time, with the date when it is over 12 hours old.
   */
  const clock = (ms: number): string => {
    const at = new Date(ms);
    return nzClockWithDate(at, nowMs - ms > 12 * 3600_000);
  };
  if (failed) {
    return lastOkAt == null
      ? "Live positions could not be loaded. Trying again in two minutes."
      : `Live positions could not be refreshed since ${clock(lastOkAt)}. Trying again in two minutes.`;
  }
  if (newestAt != null && nowMs / 1000 - newestAt > POSITIONS_LAG_SEC) {
    return `AT's live feed has not updated since ${clock(newestAt * 1000)}. Older positions are hidden.`;
  }
  return null;
}
