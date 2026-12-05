// src/lib/feed/delay-sanity.ts
// A check on AT's reported delays, which are occasionally measured against
// the wrong timetable.

/**
 * The earliest a delay may be and still be believed: 25 minutes ahead of
 * schedule. AT sometimes measures a run's delay against another version of
 * the same trip. Saturday's trip 257-870107-30960 starts at Britomart at 08:36
 * while the weekday version leaves Pukekohe at that time and reaches Britomart
 * at 09:36, so a Saturday train two minutes late came through as 57 minutes
 * early. Such delays show up 30 to 80 minutes early on whole runs or single
 * stops; vehicles in service do not run that far ahead. Genuine early running,
 * mostly buses at 10 to 25 minutes, stays inside the limit. Late delays are
 * never rejected: an 80-minute late train is real.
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
