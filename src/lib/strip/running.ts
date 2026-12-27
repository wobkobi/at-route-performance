// Which of a route's versions ran, or are still due, on one day, so the route diagram can leave out
// the ones with nothing to show: S-C on a holiday timetable runs from Pukekohe and never Manukau.
import type { StopSplitRow } from "@/lib/strip/stop-split";
import { splitStopFigures, type SplitContext } from "@/lib/strip/stop-split";
import type { RouteStrip, StripInput } from "@/lib/strip/types";

/** The first and last stop of a trip timetabled for the day, as raw stop or station ids. */
export type TripEnds = readonly [first: string, last: string];

/** What {@link runningDirections} reads. */
export interface RunningInput {
  directions: StripInput["directions"];
  /** The strip laid out from every version. */
  strip: RouteStrip;
  /** The day's arrival sums. */
  rows: StopSplitRow[];
  /** A merged direction id > the direction it was folded into. */
  directionIdAliases: SplitContext["directionIdAliases"];
  /** Raw stop id > canonical station id. */
  rawToCanon: SplitContext["rawToCanon"];
  /** The day's timetabled trips, empty for a day that is over, or null when they are not known. */
  due: readonly TripEnds[] | null;
}

/**
 * The route's directions with only the versions that ran or are still due that day. Everything is
 * kept when that cannot be told: nothing recorded yet, no timetable for a day under way, or
 * arrivals at a stop only a dropped version serves (runs whose trip record has no direction).
 * @param input - The route, its strip and the day.
 * @returns The directions to draw: the ones given when nothing is dropped.
 */
export function runningDirections(input: RunningInput): StripInput["directions"] {
  const { directions, strip, rows, directionIdAliases, rawToCanon, due } = input;
  if (due === null || rows.length === 0) return directions;
  /**
   * A stop's canonical id.
   * @param id - Raw stop id.
   * @returns The station it belongs to, or itself.
   */
  const canon = (id: string): string => rawToCanon.get(id) ?? id;
  const split = splitStopFigures(rows, {
    versions: strip.versions,
    directionIdAliases,
    rawToCanon,
  });
  const dueEnds = new Set(due.map(([first, last]) => `${canon(first)}|${canon(last)}`));
  const dueVariants = new Set(
    Object.entries(directions).flatMap(([dir, d]) =>
      d.variants
        .filter((v) => dueEnds.has(`${canon(v.stopIds[0] ?? "")}|${canon(v.stopIds.at(-1) ?? "")}`))
        .map((v) => variantKey(Number(dir), v)),
    ),
  );
  const kept = strip.versions.filter(
    (ver) =>
      Object.keys(split.byVersion[ver.key] ?? {}).length > 0 ||
      ver.variants.some((v) => dueVariants.has(variantKey(v.directionId, v))),
  );
  if (kept.length === 0 || kept.length === strip.versions.length) return directions;

  const drawn = new Set(
    kept.flatMap((v) => [...v.downRows, ...v.upRows]).flatMap((i) => strip.rows[i]?.stopIds ?? []),
  );
  const onStrip = new Set(strip.rows.flatMap((r) => r.stopIds));
  const lost = rows.some((r) => {
    const stop = canon(r.stop_id);
    return r.events > 0 && onStrip.has(stop) && !drawn.has(stop);
  });
  if (lost) return directions;

  const keep = new Set(kept.flatMap((v) => v.variants.map((x) => variantKey(x.directionId, x))));
  return Object.fromEntries(
    Object.entries(directions).map(([dir, d]) => [
      dir,
      { ...d, variants: d.variants.filter((v) => keep.has(variantKey(Number(dir), v))) },
    ]),
  );
}

/**
 * A variant's identity, the same from the route view as from the strip's copy of it.
 * @param dir - Its direction id.
 * @param v - The variant.
 * @param v.shapeId - Its shape id.
 * @param v.headsign - Its headsign.
 * @returns The key.
 */
function variantKey(dir: number, v: { shapeId: string | null; headsign: string | null }): string {
  return `${dir}|${v.shapeId ?? ""}|${v.headsign ?? ""}`;
}
