// The other stops the stop page's map draws around its own. Pure, so the pick can
// be tested without a map or a database.

import { pushTo } from "@/lib/collections";
import { type LatLon, metresBetween } from "@/lib/geo/distance";
import { STATION_PREFIX, type StationParts, stationId, stationNameOf } from "@/lib/stop/station";

/** How far off another stop still counts as nearby, in metres. */
export const NEARBY_M = 600;

/** The most nearby stops drawn, so a city centre does not fill with dots. */
export const MAX_NEARBY = 25;

/** A stop drawn as context around the page's own. */
export interface NearbyStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** The raw stop ids behind it: its own, or the platforms of a station given here. */
  stopIds: string[];
}

/** One raw stop's arrivals over a window, as sums so platforms can be added together. */
export interface StopTally {
  stopId: string;
  events: number;
  delaySum: number;
  absSum: number;
  onTime: number;
}

/** A nearby stop's punctuality over the page's window. */
export interface NearbyFigures {
  events: number;
  avg_delay_sec: number;
  avg_abs_delay_sec: number;
  on_time_pct: number;
}

/**
 * A stop's figures from its platforms' tallies. Summed before dividing, so a
 * busy platform counts for more, as it does on the station's own page.
 * @param tallies - The tallies to pick from.
 * @param ids - The raw stop ids behind the stop.
 * @returns The figures to one decimal place, or null when nothing was recorded.
 */
export function figuresOf(
  tallies: readonly StopTally[],
  ids: readonly string[],
): NearbyFigures | null {
  const own = tallies.filter((t) => ids.includes(t.stopId));
  /**
   * Add one field up across the stop's platforms.
   * @param pick - Reads the field.
   * @returns The sum.
   */
  const total = (pick: (t: StopTally) => number): number =>
    own.reduce((sum, t) => sum + pick(t), 0);
  const events = total((t) => t.events);
  if (events === 0) return null;
  /**
   * Round to one decimal place, as the stop page's query does.
   * @param n - The figure.
   * @returns The rounded figure.
   */
  const oneDp = (n: number): number => Math.round(n * 10) / 10;
  return {
    events,
    avg_delay_sec: oneDp(total((t) => t.delaySum) / events),
    avg_abs_delay_sec: oneDp(total((t) => t.absSum) / events),
    on_time_pct: oneDp((total((t) => t.onTime) / events) * 100),
  };
}

/** A stored stop, with AT's grouping fields. */
export type StopPoint = Omit<NearbyStop, "stopIds"> & StationParts;

/**
 * The other stops within a short walk, nearest first. A station's platforms
 * become one stop at their middle, as they are everywhere else on the site.
 * @param stops - The stops to pick from.
 * @param centre - The page's stop as `[lat, lon]`.
 * @param ownIds - The raw stop ids behind the page: its own, or its platforms'.
 * @returns At most {@link MAX_NEARBY} stops within {@link NEARBY_M}.
 */
export function nearestStops(
  stops: readonly StopPoint[],
  centre: LatLon,
  ownIds: ReadonlySet<string>,
): NearbyStop[] {
  // Another platform of the page's own station is not another stop, even when
  // the page is for one platform.
  const ownStations = new Set(
    stops
      .filter((s) => ownIds.has(s.id))
      .map((s) => stationId(s.id, s.name, s))
      .filter((id) => id.startsWith(STATION_PREFIX)),
  );
  const groups = new Map<string, StopPoint[]>();
  for (const s of stops) {
    const id = stationId(s.id, s.name, s);
    if (ownIds.has(s.id) || ownStations.has(id)) continue;
    pushTo(groups, id, s);
  }
  return [...groups]
    .map(([id, members]): NearbyStop => {
      const [first] = members;
      return {
        id,
        name: id.startsWith(STATION_PREFIX) ? stationNameOf(members) : first!.name,
        lat: members.reduce((sum, m) => sum + m.lat, 0) / members.length,
        lon: members.reduce((sum, m) => sum + m.lon, 0) / members.length,
        stopIds: members.map((m) => m.id),
      };
    })
    .map((stop) => ({ stop, metres: metresBetween(centre, [stop.lat, stop.lon]) }))
    .filter(({ metres }) => metres <= NEARBY_M)
    .sort((a, b) => a.metres - b.metres)
    .slice(0, MAX_NEARBY)
    .map(({ stop }) => stop);
}
