// src/lib/route/version-rows.ts
// Merges the ranking rows of one route's feed versions into a single row.
import { pushTo } from "@/lib/collections";
import { routeSlug, routeVersion } from "@/lib/route/slug";
import { byEvents, weightedMean } from "@/lib/stats";
import type { RouteRow } from "@/types/api";

/** The averaged fields of a ranking row, each event-weighted when rows merge. */
const WEIGHTED_FIELDS = [
  "avg_delay_sec",
  "avg_abs_delay_sec",
  "on_time_pct",
  "early_pct",
  "late_pct",
] as const;

/**
 * Event-weighted mean of one averaged field across the rows being merged.
 * Rows without a value contribute nothing; the result is `undefined` when no
 * row carries the field at all (the optional `early_pct`/`late_pct` are absent
 * on the top-routes rows), `null` when every row that has it holds null, and
 * otherwise rounded to one decimal like the pipelines that produce the rows.
 * @param rows - The rows being merged.
 * @param field - The averaged field to combine.
 * @returns The combined value.
 */
function mergedMean(
  rows: readonly RouteRow[],
  field: (typeof WEIGHTED_FIELDS)[number],
): number | null | undefined {
  if (rows.every((row) => row[field] === undefined)) return undefined;
  return weightedMean(rows, (row) => row[field], byEvents);
}

/**
 * Merge ranking rows that belong to one route. A feed-version republish inside
 * the window gives a route more than one row ("501-217" and "501-218" both run
 * in a week that spans a schedule change). Events are summed and the averages
 * and percentages are event-weighted; the surviving row keeps the id, name,
 * mode and colour of the newest version. Rows of unrelated routes pass through
 * untouched, and the first-seen order is kept.
 * @param rows - Per-route rows keyed by full route id.
 * @returns One row per route.
 */
export function foldVersionRows(rows: readonly RouteRow[]): RouteRow[] {
  const groups = new Map<string, RouteRow[]>();
  for (const row of rows) pushTo(groups, routeSlug(row.routeId), row);

  return [...groups.values()].map((group) => {
    const [only] = group;
    if (group.length === 1 && only) return only;
    const head = group.reduce((best, row) =>
      routeVersion(row.routeId) > routeVersion(best.routeId) ? row : best,
    );
    const merged: RouteRow = {
      ...head,
      events: group.reduce((n, row) => n + row.events, 0),
    };
    // Penalty visits sit inside `events`, so they sum with it; otherwise the
    // other versions' penalty visits would count as measured arrivals.
    const missed = group.reduce((n, row) => n + (row.missed_stops ?? 0), 0);
    if (missed > 0) merged.missed_stops = missed;
    else delete merged.missed_stops;
    for (const field of WEIGHTED_FIELDS) {
      const value = mergedMean(group, field);
      if (value !== undefined) merged[field] = value;
    }
    return merged;
  });
}
