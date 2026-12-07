// src/lib/feed/delay-sanity.ts
// A check on AT's reported delays, which are occasionally measured against
// the wrong timetable.

/**
 * The earliest a delay may be and still be believed: 25 minutes ahead of schedule. AT sometimes
 * measures a run's delay against another version of the same trip, so a slightly late train reads
 * 30 to 80 minutes early. Genuine early running stays inside the limit; late delays are never rejected.
 */
export const EARLY_LIMIT_SEC = 25 * 60;

/**
 * AT's delay, or null when it is too early to be real (see {@link EARLY_LIMIT_SEC}).
 * @param delay - Signed seconds from the feed, negative early.
 * @returns The delay, or null when it is past the early limit.
 */
export function plausibleDelay(delay: number): number | null {
  return delay < -EARLY_LIMIT_SEC ? null : delay;
}
