// src/types/api.ts
// Shared API response shapes for routes, stops, trips and per-day route summaries.
import type { Mode } from "@/lib/mode";
import type { RouteDisplay } from "@/lib/route/slug";
import type { PlatformRef, PlatformStats } from "@/lib/stop/station-platforms";

// One route's road path, returned by /api/network-lines for the live map's underlay
export interface NetworkLine {
  /** Version-stripped route slug, for the line's popup link. */
  slug: string;
  /** The route's name ("South City Line", or AT's long name), or null when it has none. */
  name: string | null;
  /** The mode that drives it, so the map's mode filter can hide the rest. */
  mode: Mode;
  /** The route's line colour, `#rrggbb` (see `routeColour`). */
  colour: string;
  /**
   * The path in stretches, each at the lane its colour takes on that road (see
   * src/lib/map/shared-roads.ts). `slot` counts line widths to the left of
   * travel; `path` is flat `[lat, lon, lat, lon, ...]`, since a few hundred routes pay
   * for every bracket twice over.
   */
  runs: { slot: number; path: number[] }[];
}

/** One route's punctuality over a window: a rankings row, and the body of /api/routes/top. */
export interface RouteRow extends RouteDisplay {
  events: number;
  avg_delay_sec: number | null;
  avg_abs_delay_sec: number | null;
  on_time_pct: number | null;
  /** Percent of events ahead of the early tolerance (present on the daily rows). */
  early_pct?: number | null;
  /** Percent of events beyond the late bound (present on the daily rows). */
  late_pct?: number | null;
  /**
   * Stops cancelled trips missed, counted inside `events` as rider waits (see
   * `applyPenalty` in lib/rider-wait.ts); absent or 0 when none were.
   */
  missed_stops?: number;
}

// Summary object returned by /api/routes/[id]/stats
export interface RouteSummary {
  events: number;
  avg_delay_sec: number | null;
  /** Average absolute deviation (magnitude, ignoring early/late direction). */
  avg_abs_delay_sec: number | null;
  on_time_pct: number | null;
  /** Percent of events ahead of the early tolerance. */
  early_pct: number | null;
  /** Percent of events beyond the late bound. */
  late_pct: number | null;
  /**
   * Stops cancelled trips missed, counted inside `events` as rider waits (see
   * `applyPenalty` in lib/rider-wait.ts); absent or 0 when none were.
   */
  missed_stops?: number;
}

// stop row returned by /api/routes/[id]/stats
export interface RouteByStop {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  events: number;
  avg_delay_sec: number | null;
  /** Average absolute deviation, the distance an off-schedule value prints. */
  avg_abs_delay_sec?: number | null;
  on_time_pct: number | null;
  /** AT's `parent_station`, when the stop has one; keys the station collapse. */
  parent_station?: string | null;
  /** AT's `platform_code`, when the stop has one. */
  platform_code?: string | null;
}

// Cross-route performance of a single stop (the /stop/[id] page).
export interface StopStats {
  /** The (station-collapsed) stop being viewed. */
  stop: { stop_id: string; name: string; lat: number; lon: number };
  /**
   * The raw GTFS stop ids behind `stop` - every platform of a station, or just
   * the stop itself. AT's service alerts key off raw ids, so a station can only
   * match them through these.
   */
  platform_ids: string[];
  /**
   * AT's own label for each of those platforms ("Stop C", "Pier 3", "1"), so the
   * page can name a pole the way AT does. Empty for a stop that is not a station,
   * which has no platforms to label.
   */
  platform_labels: string[];
  /**
   * The one id AT's schedule answers on: a station's parent id, or the stop's
   * own. A parent returns every platform's departures in a single call, so the
   * departures board asks once for a station rather than once per platform.
   */
  schedule_stop_id: string;
  /** Overall punctuality across every route at the stop, or null when no events. */
  summary: RouteSummary | null;
  /** The worst-performing routes at this stop, off-schedule magnitude first. */
  routes: RouteRow[];
  /** How many distinct routes called at the stop in the window. */
  routes_count: number;
  /**
   * Per-platform rows for a station whose platforms earn a breakdown, in
   * label order, and empty otherwise (see `platformBreakdown`). A plain stop
   * is always empty: it has no platforms to differ from each other.
   */
  platforms: PlatformStats[];
  /** A station's platforms that recorded no visit in the window. */
  idle_platforms: PlatformRef[];
  /** Each hour with arrivals, from 4am; empty for a window longer than one day. */
  hours: StopHour[];
}

/** A stop's arrivals scheduled within one hour of a service day. */
export interface StopHour {
  /** Auckland clock hour, 0-23. */
  hour: number;
  events: number;
  avg_delay_sec: number | null;
  avg_abs_delay_sec: number;
}

// One run (trip) of a route on a day, for the "worst bus of the day" ranking.
export interface PerTripStat {
  trip_id: string;
  vehicle_id: string | null;
  /** Carriages (3, 6 or 9) for a train run recorded with them, else null. */
  cars: number | null;
  /** ISO instant of the run's earliest scheduled stop. */
  scheduled_start: string;
  stops: number;
  /** Signed average deviation (negative early, positive late). */
  avg_delay_sec: number | null;
  /** Average absolute deviation; the worst-trip sort key. */
  avg_abs_delay_sec: number | null;
  /** Largest single late deviation on the run. */
  worst_delay_sec: number | null;
  /** GTFS trip_headsign (destination shown on the vehicle), when available. */
  headsign?: string | null;
  /** GTFS direction_id (0 or 1), when available from TripMeta. */
  direction_id?: number | null;
  /** Stop id of the trip's first scheduled stop, used to infer direction when direction_id and headsign are absent. */
  first_stop_id?: string | null;
}

// One stop on a single trip's scheduled-vs-actual timeline.
export interface TripStop {
  stop_id: string;
  name: string;
  /** Stop latitude (for the trip map). */
  lat: number;
  /** Stop longitude (for the trip map). */
  lon: number;
  /** ISO instant the vehicle was scheduled at this stop. */
  scheduled_at: string;
  /** Signed deviation in seconds (negative early, positive late). */
  deviation_sec: number;
  /** The reading is the trip's arrival at its last stop; score it with `scoredDeviation`. */
  last_stop?: boolean | undefined;
}

// A single trip's stop-by-stop timeline.
export interface TripTimeline {
  trip_id: string;
  route: Pick<RouteDisplay, "shortName" | "longName" | "mode" | "colour"> | null;
  vehicle_id: string | null;
  stops: TripStop[];
}

// One service day's aggregated stats for a route, from DailyRouteSummary.
export interface RouteDay {
  /** NZ service date (YYYY-MM-DD). */
  date: string;
  events: number;
  avg_delay_sec: number | null;
  avg_abs_delay_sec: number | null;
  on_time_pct: number | null;
  /**
   * Stops cancelled trips missed, counted inside `events` as rider waits (see
   * `applyPenalty` in lib/rider-wait.ts); absent or 0 when none were.
   */
  missed_stops?: number;
}

// One distinct stopping pattern of a route in a single direction.
export interface RouteVariant {
  /** Trip headsign (destination), when the schedule reports one. */
  headsign: string | null;
  directionId: number;
  /** How many trips run this exact pattern (drives trunk selection). */
  tripCount: number;
  /** Stop ids in schedule (stop_sequence) order. */
  stopIds: string[];
  /** GTFS shape id for the road geometry, when the schedule reports one. */
  shapeId: string | null;
  /**
   * Every shape id folded into this variant when others collapsed onto the same stops, so a run
   * on any of them can be placed. Absent on a variant straight from the schedule.
   */
  shapeIds?: string[];
}

// A route's stopping patterns grouped by direction.
export interface RoutePattern {
  directions: Record<number, { variants: RouteVariant[] }>;
}
