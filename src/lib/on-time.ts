// src/lib/on-time.ts
// Single source of truth for the on-time window and delay banding,
// free of server-only imports so both client and Mongo callers share it. The
// window is deliberately asymmetric (less than 5 min late counts on time) and
// mode-specific (buses and trains hold at timepoints so they get only 1 min of
// early tolerance; ferries get the full 5). Both edges sit outside the window: exactly
// 5 min late is late and exactly the early tolerance is early. Aggregation pipelines that only learn
// a group's mode after a later `$lookup` get paired strict/ferry accumulators to
// pick between once the mode is known; pipelines that already resolved the mode
// in JS get a single-mode accumulator. Banding rounds first so the colour matches
// the displayed, rounded delay.

/** Late bound in seconds: a service this late or later is late, anything under it is on time. */
export const ON_TIME_LATE_SEC = 5 * 60;

/**
 * How a cancelled trip enters the on-time split, shared by every surface that
 * shows the split or a ranking built from it. Cancellations are inside the
 * split: `applyPenalty` in `rider-wait.ts` turns each missed stop into a visit
 * carrying the wait for the next trip, filed late only when that wait reaches
 * {@link ON_TIME_LATE_SEC}. A penalty visit is never early.
 */
export const CANCELLED_SPLIT_COPY =
  `A cancelled trip records no arrival, so each stop it missed is counted by the wait for the ` +
  `next trip on that route: on time when that wait is under ${ON_TIME_LATE_SEC / 60} minutes, ` +
  `late when it is ${ON_TIME_LATE_SEC / 60} minutes or longer.`;

/**
 * Which population a punctuality figure was computed over, so a surface states
 * the basis it actually used rather than the one most surfaces use.
 *
 * `counted` earns {@link CANCELLED_SPLIT_COPY}; `excluded` earns
 * {@link CANCELLED_EXCLUDED_COPY}.
 */
export type CancellationBasis = "counted" | "excluded";

/**
 * The counterpart to {@link CANCELLED_SPLIT_COPY}, for a figure the penalty was never applied to.
 * Per-stop figures count only arrivals that happened, so they must say so rather than imply
 * cancellations were counted.
 */
export const CANCELLED_EXCLUDED_COPY =
  `Cancellations are not in this figure: it counts the arrivals that happened, so a route is ` +
  `judged here only on the trips it ran.`;

/**
 * Early bound in seconds, by mode: this early or earlier is early. Buses/trains hold at timepoints (1 min);
 * ferries get the full 5 minutes. Unknown modes fall back to the bus rule.
 */
export const EARLY_TOLERANCE_SEC: Record<string, number> = {
  BUS: 60,
  TRAIN: 60,
  FERRY: ON_TIME_LATE_SEC,
};

/** Bus/train early tolerance, reused by the Mongo fragments below. */
const BUS_EARLY_SEC = 60;

/**
 * Early tolerance (seconds) for a mode.
 * @param mode - Route mode (Mode).
 * @returns Seconds early at which a service stops counting on time.
 */
export function earlyToleranceFor(mode: string): number {
  return EARLY_TOLERANCE_SEC[mode] ?? BUS_EARLY_SEC;
}

/**
 * Whether a signed deviation is on time for the given mode (negative early,
 * positive late).
 * @param deviationSec - Signed deviation in seconds.
 * @param mode - Route mode.
 * @returns True when strictly inside the mode's early..late on-time window.
 */
export function isOnTime(deviationSec: number, mode: string): boolean {
  return deviationSec < ON_TIME_LATE_SEC && deviationSec > -earlyToleranceFor(mode);
}

/** How a stop/trip/route reads against the on-time window. */
export type DelayBand = "early" | "ontime" | "late";

/** A delay band, or "none" when nothing was read to band. */
export type ReadingBand = DelayBand | "none";

/**
 * Classify a signed deviation as early / on time / late for the given mode.
 * @param deviationSec - Signed deviation in seconds.
 * @param mode - Route mode.
 * @returns The band the deviation falls in.
 */
export function delayBand(deviationSec: number, mode: string): DelayBand {
  // Round first so the colour matches the rounded, displayed delay (e.g. 299.6s
  // shows "5m late" and must get the late colour, not an on-time/blue dot).
  const d = Math.round(deviationSec);
  if (d >= ON_TIME_LATE_SEC) return "late";
  if (d <= -earlyToleranceFor(mode)) return "early";
  return "ontime";
}

/**
 * Share of an entity's average distance from the timetable its signed average must keep to read as
 * one direction. Below it the two directions offset each other and the entity reads as mixed.
 */
export const ONE_DIRECTION_SHARE = 0.8;

/**
 * Whether a run/route/stop ran essentially one direction: its signed average keeps at least
 * {@link ONE_DIRECTION_SHARE} of its absolute average, on the rounded seconds the page prints.
 * Callers show a direction word when true and a bare magnitude when false.
 * @param avgDelaySec - Signed average deviation in seconds.
 * @param avgAbsDelaySec - Average absolute deviation in seconds.
 * @returns True when the entity is consistently late or consistently early.
 */
export function isConsistentlyLateOrEarly(avgDelaySec: number, avgAbsDelaySec: number): boolean {
  return Math.abs(Math.round(avgDelaySec)) >= ONE_DIRECTION_SHARE * Math.round(avgAbsDelaySec);
}

// --- Mongo aggregation fragments -------------------------------------------
// All reference the raw `deviationSec` field; the per-event/mode variants also
// reference a joined `route.mode`. They return plain objects for $runCommandRaw.

/**
 * Wrap a counter's condition so a pipeline can count only the rows it considers
 * real. Every counter below takes the same optional gate, so a caller guarding
 * its averages with an expression guards its rates with the identical one rather
 * than restating the on-time window a second time.
 * @param cond - The counter's own condition.
 * @param when - A condition a row must also meet, or undefined to count every row.
 * @returns The `$sum` accumulator.
 */
function countWhen(cond: object, when?: object): object {
  return { $sum: { $cond: [when ? { $and: [when, cond] } : cond, 1, 0] } };
}

/**
 * Two `$sum` accumulators for the on-time count under each rule, for pipelines
 * that learn a group's mode only after a later `$lookup` (group by routeId, then
 * pick with {@link pickOnTimeByRouteMode}).
 * @param when - Optional gate a row must also meet to be counted.
 * @returns `{ on_time_strict, on_time_ferry }` accumulator expressions.
 */
export function onTimeTwoCounts(when?: object): { on_time_strict: object; on_time_ferry: object } {
  return {
    on_time_strict: countWhen(
      {
        $and: [
          { $gt: ["$deviationSec", -BUS_EARLY_SEC] },
          { $lt: ["$deviationSec", ON_TIME_LATE_SEC] },
        ],
      },
      when,
    ),
    on_time_ferry: countWhen(
      {
        $and: [
          { $gt: ["$deviationSec", -ON_TIME_LATE_SEC] },
          { $lt: ["$deviationSec", ON_TIME_LATE_SEC] },
        ],
      },
      when,
    ),
  };
}

/** Pick the right on-time count once the group's `route.mode` is known. */
export const pickOnTimeByRouteMode = {
  $cond: [{ $eq: ["$route.mode", "FERRY"] }, "$on_time_ferry", "$on_time_strict"],
};

/**
 * A `$sum` accumulator counting events that ran late (at or beyond the 5-minute late
 * bound). Mode-independent, so it needs no later mode pick.
 * @param when - Optional gate a row must also meet to be counted.
 * @returns A `$sum` of 1/0 per event.
 */
export function lateSum(when?: object): object {
  return countWhen({ $gte: ["$deviationSec", ON_TIME_LATE_SEC] }, when);
}

/**
 * Two `$sum` accumulators for the early count under each rule, for pipelines that
 * learn a group's mode only after a later `$lookup` (pick with
 * {@link pickEarlyByRouteMode}). Early = at or ahead of the mode's early tolerance.
 * @param when - Optional gate a row must also meet to be counted.
 * @returns `{ early_strict, early_ferry }` accumulator expressions.
 */
export function earlyTwoCounts(when?: object): { early_strict: object; early_ferry: object } {
  return {
    early_strict: countWhen({ $lte: ["$deviationSec", -BUS_EARLY_SEC] }, when),
    early_ferry: countWhen({ $lte: ["$deviationSec", -ON_TIME_LATE_SEC] }, when),
  };
}

/** Pick the right early count once the group's `route.mode` is known. */
export const pickEarlyByRouteMode = {
  $cond: [{ $eq: ["$route.mode", "FERRY"] }, "$early_ferry", "$early_strict"],
};

/**
 * A single early `$sum` accumulator for a known, fixed mode (single-route
 * pipelines that already resolved the route's mode in JS).
 * @param mode - The route's mode.
 * @returns A `$sum` of 1/0 per event at or ahead of that mode's early tolerance.
 */
export function earlySingleModeSum(mode: string): object {
  const early = earlyToleranceFor(mode);
  return { $sum: { $cond: [{ $lte: ["$deviationSec", -early] }, 1, 0] } };
}

/**
 * A single on-time `$sum` accumulator for pipelines where each event already
 * carries `route.mode` (the `$lookup` precedes the `$group`).
 * @returns A `$sum` of 1/0 per event, using the mode's early tolerance.
 */
export function onTimePerEventSum(): object {
  return {
    $sum: {
      $cond: [
        {
          $and: [
            { $lt: ["$deviationSec", ON_TIME_LATE_SEC] },
            {
              $gt: [
                "$deviationSec",
                { $cond: [{ $eq: ["$route.mode", "FERRY"] }, -ON_TIME_LATE_SEC, -BUS_EARLY_SEC] },
              ],
            },
          ],
        },
        1,
        0,
      ],
    },
  };
}

/**
 * A single on-time `$sum` accumulator for a known, fixed mode (single-route
 * pipelines that already resolved the route's mode in JS).
 * @param mode - The route's mode.
 * @returns A `$sum` of 1/0 per event using that mode's window.
 */
export function onTimeSingleModeSum(mode: string): object {
  const early = earlyToleranceFor(mode);
  return {
    $sum: {
      $cond: [
        {
          $and: [{ $gt: ["$deviationSec", -early] }, { $lt: ["$deviationSec", ON_TIME_LATE_SEC] }],
        },
        1,
        0,
      ],
    },
  };
}
