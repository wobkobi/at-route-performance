// src/lib/route/view.ts
// Builds the map view data for a route - stops, direction-tagged
// path lines, and per-stop delay overlays - from the GTFS schedule pattern. The
// heavy lifting is normalising AT's messy data into one clean line per
// direction: train platforms and suffixed busway poles are collapsed to a single
// canonical station, near-identical variants are merged, interior short-workings
// the full line already covers are dropped, and directions that share terminals
// (or are a prefix/suffix extension of one another) are folded together so the
// diagram shows branches rather than duplicate panels. The static shape depends
// only on the schedule, so it is held in the Data Cache for a day (on disk, so it
// survives a restart) with an in-process copy in front; only the day's delay colouring is
// recomputed per request.
import { pushTo } from "@/lib/collections";
import { getRecentStopIds, routeIdsForSlug } from "@/lib/data";
import { DAY_REVALIDATE, HOUR_REVALIDATE, TEN_MINUTE_REVALIDATE } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import { offsetPath } from "@/lib/map/route-geo";
import { uncoveredStretches } from "@/lib/map/straight-hops";
import { memCache, unstable_cache } from "@/lib/mem-cache";
import type { Mode } from "@/lib/mode";
import { getRoutePattern } from "@/lib/route/pattern";
import { normaliseHeadsign, stationId, stationName } from "@/lib/stop/station";
import { DATA_START_DAY } from "@/lib/time/data-start";
import { nzServiceDayString, shiftDays } from "@/lib/time/service-day";
import type { RoutePattern, RouteVariant } from "@/types/api";

/**
 * Metres each direction's road line is offset from the shape centreline. Small
 * enough to keep both ways hugging their own carriageway (not the footpath or
 * the next lane over), large enough that opposite directions stay distinct.
 */
const ROAD_OFFSET_M = 6;

/**
 * Days of arrivals the recent-stop filter reads. Below this much history it
 * cannot tell a stop the route never serves from one it simply has not reached
 * yet (a weekend-only variant, a direction whose first trip is still to come).
 */
const RECENT_STOP_DAYS = 7;

/**
 * Whether the archive holds a full {@link RECENT_STOP_DAYS} of history, so the
 * route diagram may drop pattern stops nothing has served in that window.
 * Measured from {@link DATA_START_DAY}, the hard floor below which nothing
 * exists; retention keeps a decade, so once past the floor this stays true.
 * @param today - Today's service date (injectable for tests).
 * @returns True when the recent-stop filter has enough history to apply.
 */
export function recentStopFilterApplies(today: string = nzServiceDayString()): boolean {
  return shiftDays(DATA_START_DAY, RECENT_STOP_DAYS) <= today;
}

/**
 * A variant's stop ids as canonical stations, consecutive repeats collapsed.
 * @param stopIds - The variant's stop ids in running order.
 * @param idToCanon - Raw stop id > canonical station id.
 * @param keep - Whether a station stays in the sequence.
 * @returns The station sequence.
 */
function collapseStations(
  stopIds: readonly string[],
  idToCanon: ReadonlyMap<string, string>,
  keep: (station: string) => boolean,
): string[] {
  const seq: string[] = [];
  for (const id of stopIds) {
    const c = idToCanon.get(id) ?? id;
    if (!keep(c)) continue;
    if (seq[seq.length - 1] !== c) seq.push(c);
  }
  return seq;
}

/**
 * Remap a variant's stop ids to canonical stations, dropping consecutive
 * repeats and (when `active` is given) stations nothing has served recently.
 * The filter only ever trims stops: a variant it would cut below two stations
 * keeps its full sequence, so a whole variant or direction never disappears
 * because its trips fell outside the recent window.
 * @param stopIds - The variant's stop ids in running order.
 * @param idToCanon - Raw stop id > canonical station id.
 * @param active - Recently served stations, or null to keep every station.
 * @returns The canonical station sequence.
 */
export function variantStations(
  stopIds: readonly string[],
  idToCanon: ReadonlyMap<string, string>,
  active: ReadonlySet<string> | null,
): string[] {
  const all = collapseStations(stopIds, idToCanon, () => true);
  if (!active) return all;
  const served = collapseStations(stopIds, idToCanon, (c) => active.has(c));
  return served.length >= 2 ? served : all;
}

/** A stop plotted on a map: the route, trip, stop and vehicle maps all take this. */
export interface MapStop {
  stop_id: string;
  name: string;
  lat: number;
  lon: number;
  /** Average signed deviation of the calls there, or null when none was read. */
  avg_delay_sec: number | null;
  on_time_pct: number | null;
  /** Average absolute deviation (off-by); when set, the popup shows it too. */
  avg_abs_delay_sec?: number | null;
  /** The stop's own mode, for its on-time limits on a map that mixes modes. */
  mode?: Mode;
  /** The routes calling there, for the popup on a stop's own page. */
  routes?: string[];
  /** Arrivals recorded there, for the same popup. */
  events?: number;
}

/** A route path line tagged with the direction it runs (for per-direction filtering). */
export interface RouteLine {
  directionId: number;
  points: Array<[number, number]>;
}

/** The route map + line-diagram inputs derived from the schedule pattern. */
export interface RouteView {
  stops: MapStop[];
  routeLines: RouteLine[];
  directions: RoutePattern["directions"];
  nameByStop: Map<string, string>;
  /**
   * Maps every original GTFS direction_id that was merged into another to its
   * primary direction id. Empty for routes with no merged directions. Used to
   * resolve `t.direction_id` values that no longer appear as direction keys.
   */
  directionIdAliases: Map<number, number>;
  /**
   * Maps raw GTFS stop IDs to their canonical IDs (busway stops and station
   * variants are collapsed to a single representative ID). Used to translate
   * AT alert `informed_entity.stop_id` values - which reference raw GTFS IDs -
   * to the canonical IDs the SVG diagram renders.
   */
  rawToCanon: Map<string, string>;
  /**
   * Whether the stopping pattern could not be read at all. True means the
   * empty `directions` describes an outage, not a route without a schedule, and
   * the page says so instead of quietly dropping its direction chips and its
   * line diagram.
   */
  patternFailed: boolean;
}

/** Static route shape: pattern + stop positions + road geometry, without day-specific delay data. */
interface RouteShape {
  staticStops: Array<{ stop_id: string; name: string; lat: number; lon: number }>;
  routeLines: RouteLine[];
  directions: RoutePattern["directions"];
  nameByStop: Map<string, string>;
  directionIdAliases: Map<number, number>;
  rawToCanon: Map<string, string>;
}

/** {@link RouteShape} as the Data Cache holds it: JSON only, so each Map travels as its entries. */
interface StoredShape {
  staticStops: RouteShape["staticStops"];
  routeLines: RouteLine[];
  directions: RoutePattern["directions"];
  nameByStop: Array<[string, string]>;
  directionIdAliases: Array<[number, number]>;
  rawToCanon: Array<[string, string]>;
}

/**
 * Thrown inside the shape's Data Cache entry when the route draws nothing. A
 * throw stores nothing, so an empty answer (a feed blip, stops not yet synced) is
 * never held for the entry's whole day.
 */
class EmptyShapeError extends Error {
  override name = "EmptyShapeError";
}

/**
 * Round a coordinate to six decimal places (about 0.1 m). Offset road lines carry
 * full-precision floats, and halving their text keeps a many-variant route well
 * under the Data Cache's 2 MB item limit.
 * @param n - Degrees.
 * @returns The rounded degrees.
 */
function roundCoord(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Flatten a shape into its JSON-safe stored form.
 * @param shape - The built shape.
 * @returns The stored form, with rounded road lines.
 */
function toStored(shape: RouteShape): StoredShape {
  return {
    staticStops: shape.staticStops,
    routeLines: shape.routeLines.map((l) => ({
      directionId: l.directionId,
      points: l.points.map(([lat, lon]) => [roundCoord(lat), roundCoord(lon)]),
    })),
    directions: shape.directions,
    nameByStop: [...shape.nameByStop],
    directionIdAliases: [...shape.directionIdAliases],
    rawToCanon: [...shape.rawToCanon],
  };
}

/**
 * Rebuild a shape's Maps from its stored form.
 * @param stored - The stored form.
 * @returns The shape.
 */
function fromStored(stored: StoredShape): RouteShape {
  return {
    staticStops: stored.staticStops,
    routeLines: stored.routeLines,
    directions: stored.directions,
    nameByStop: new Map(stored.nameByStop),
    directionIdAliases: new Map(stored.directionIdAliases),
    rawToCanon: new Map(stored.rawToCanon),
  };
}

/**
 * A shape with nothing in it, for a route whose pattern could not be read.
 * Built fresh each time rather than shared, so no caller can mutate a constant
 * every other route would then see.
 * @returns An empty shape.
 */
function emptyShape(): RouteShape {
  return {
    staticStops: [],
    routeLines: [],
    directions: {},
    nameByStop: new Map(),
    directionIdAliases: new Map(),
    rawToCanon: new Map(),
  };
}

/**
 * Whether `a`'s stop sequence appears as a strictly interior contiguous run inside `b`, sharing neither
 * its first nor last stop. Used to drop variants that enter and leave service mid-line. A variant sharing
 * an end is a real pattern (a short-working or a different origin) and is kept, forked off in the diagram.
 * @param a - Candidate shorter sequence.
 * @param b - Candidate longer sequence.
 * @returns True when `a` is a strictly-interior contiguous sub-sequence of `b`.
 */
function isInteriorSub(a: string[], b: string[]): boolean {
  if (a.length === 0 || a.length >= b.length) return false;
  const key = a.join(">");
  // Skip i = 0 (prefix) and the final position (suffix); only interior runs.
  for (let i = 1; i + a.length < b.length; i++) {
    if (b.slice(i, i + a.length).join(">") === key) return true;
  }
  return false;
}

/**
 * A pattern's variants with a usable length, by direction. The not-recently-served
 * filter is applied later per *station* (not per platform), so a station is kept
 * when any of its platforms ran - otherwise a variant that uses a quiet platform
 * loses a whole station (e.g. Britomart) and stops merging with the main line.
 * @param pattern - The route's stopping pattern.
 * @returns The directions that have at least one variant of two or more stops.
 */
function usableDirections(pattern: RoutePattern): RoutePattern["directions"] {
  const directions: RoutePattern["directions"] = {};
  for (const [dir, d] of Object.entries(pattern.directions)) {
    const variants = d.variants.filter((v) => v.stopIds.length >= 2);
    if (variants.length > 0) directions[Number(dir)] = { variants };
  }
  return directions;
}

/**
 * Compute the static route shape: stop positions, merged directions and road
 * geometry from the route's usable pattern. Everything here depends only on the
 * GTFS schedule (stable within a day), so {@link loadRouteShape} holds the result
 * for a day.
 * @param routeId - AT route id.
 * @param mode - Route mode (only trains have platform headsigns to normalise).
 * @param directionsRaw - The pattern's usable variants, from {@link usableDirections}.
 * @param filterRecent - Drop stations nothing served in the recent window; see
 *   {@link recentStopFilterApplies}.
 * @returns Static shape data with uncoloured stops.
 * @throws {EmptyShapeError} When the route has nothing to draw.
 */
async function queryRouteShape(
  routeId: string,
  mode: string,
  directionsRaw: RoutePattern["directions"],
  filterRecent: boolean,
): Promise<RouteShape> {
  // Not caught: a swallowed failure would read as a route that ran nowhere and
  // would be held for the day. Rejecting stores nothing, and the caller says so.
  // Short history skips the read entirely: every pattern stop is kept.
  const activeStops = filterRecent
    ? await getRecentStopIds(routeId, RECENT_STOP_DAYS)
    : new Set<string>();

  const patternStopIds = [
    ...new Set(Object.values(directionsRaw).flatMap((d) => d.variants.flatMap((v) => v.stopIds))),
  ];
  if (patternStopIds.length === 0) throw new EmptyShapeError();

  const stopDocs = await prisma.stop.findMany({
    where: { id: { in: patternStopIds } },
    select: {
      id: true,
      name: true,
      lat: true,
      lon: true,
      parentStation: true,
      platformCode: true,
    },
  });
  if (stopDocs.length === 0) throw new EmptyShapeError();

  // Canonical-place remap: collapse each platform, bay and pier onto its parent
  // id, keeping one display name + coordinate per place. Variants that use
  // different poles of one interchange then draw as one node instead of
  // splitting into separate directions.
  //
  // AT's `parent_station` decides it, so a node and the `/stop/` page it opens
  // are the same place. That is the trade this makes: AT's parents are tight for
  // rail (platforms within ~140 m) but reach ~465 m for a bus interchange, and
  // one parent spans three Commerce Street corners, so a few nodes now cover
  // more ground than the drawing implies. A node that opened a page for a
  // different set of stops was the worse of the two.
  //
  // The name rule below is only a fallback for the eight poles AT gave neither a
  // parent nor a platform code - Westgate Te Waiarohia, Warkworth and Avondale -
  // which would otherwise draw one node each.
  const POLE_NAME_RE = /^Stop\s+[A-Z]{1,2}\s+(.*)$/i;
  const poleBaseToFirstId = new Map<string, string>();
  const idToCanon = new Map<string, string>();
  const canonName = new Map<string, string>();
  const canonCoord = new Map<string, { lat: number; lon: number }>();
  for (const s of stopDocs) {
    let cid = stationId(s.id, s.name, s);
    // Capture group 1 is the place name after the "Stop X" pole prefix.
    const poleBase = s.parentStation ? undefined : POLE_NAME_RE.exec(s.name)?.[1];
    if (poleBase !== undefined) {
      const firstId = poleBaseToFirstId.get(poleBase);
      if (firstId === undefined) poleBaseToFirstId.set(poleBase, cid);
      else cid = firstId;
    }
    idToCanon.set(s.id, cid);
    if (!canonName.has(cid)) {
      canonName.set(cid, poleBase ?? stationName(s.name, s));
      canonCoord.set(cid, { lat: s.lat, lon: s.lon });
    }
  }

  // A station counts as recently served if ANY of its platforms did. Drop
  // never-served stations (termini the route skips, id mismatches) unless there
  // is no recent data at all.
  const activeStations = new Set<string>();
  for (const s of stopDocs)
    if (activeStops.has(s.id)) activeStations.add(idToCanon.get(s.id) ?? s.id);
  const active = activeStations.size > 0 ? activeStations : null;

  // Remap + dedupe each variant's stop sequence to canonical stations (dropping
  // inactive stations), normalise train headsigns, then merge variants that
  // collapse to the same sequence.
  const directions: RoutePattern["directions"] = {};
  for (const [dir, d] of Object.entries(directionsRaw)) {
    const merged = new Map<string, RouteVariant>();
    for (const v of d.variants) {
      const seq = variantStations(v.stopIds, idToCanon, active);
      if (seq.length < 2) continue;
      const key = seq.join(">");
      const existing = merged.get(key);
      if (existing) {
        existing.tripCount += v.tripCount;
        if (v.shapeId && !existing.shapeIds?.includes(v.shapeId))
          existing.shapeIds = [...(existing.shapeIds ?? []), v.shapeId];
      } else {
        merged.set(key, {
          headsign: mode === "TRAIN" ? normaliseHeadsign(v.headsign) : v.headsign,
          directionId: v.directionId,
          tripCount: v.tripCount,
          stopIds: seq,
          shapeId: v.shapeId,
          shapeIds: v.shapeId ? [v.shapeId] : [],
        });
      }
    }
    // Drop variants that run only an interior part of a longer one (entering and
    // leaving mid-line) - the full line already shows those stops. Short-workings
    // that share an end (an early terminus or a different origin) are kept; the
    // diagram forks them off. Fold a dropped variant's trips and shapes into its
    // container, so a run on the dropped shape still finds its version.
    const all = [...merged.values()];
    const variants = all.filter((v) => {
      const container = all.find((o) => o !== v && isInteriorSub(v.stopIds, o.stopIds));
      if (container) {
        container.tripCount += v.tripCount;
        container.shapeIds = [...(container.shapeIds ?? []), ...(v.shapeIds ?? [])];
      }
      return !container;
    });
    if (variants.length > 0) directions[Number(dir)] = { variants };
  }

  // Some AT routes assign distinct direction_ids to services that share the same
  // terminal stops but diverge in the middle (e.g. MTIA direct vs Via Devonport).
  // Merge those into one direction key so the diagram shows them as variants of
  // the same line rather than separate direction panels.
  // Remap each merged variant's directionId to the primary key so route-line
  // direction filtering and map display stay consistent.
  const directionIdAliases = new Map<number, number>();
  const byTerminals = new Map<string, number[]>();
  for (const [dirKey, d] of Object.entries(directions)) {
    const dir = Number(dirKey);
    const first = d.variants[0]?.stopIds[0] ?? "";
    const last = d.variants[0]?.stopIds.at(-1) ?? "";
    const tKey = `${first}::${last}`;
    pushTo(byTerminals, tKey, dir);
  }
  for (const group of byTerminals.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a - b);
    // Lowest direction id in the group is the primary; the rest fold into it.
    const [primary, ...rest] = group;
    if (primary === undefined) continue;
    const target = directions[primary];
    if (!target) continue;
    for (const dir of rest) {
      const source = directions[dir];
      if (!source) continue;
      directionIdAliases.set(dir, primary);
      target.variants.push(...source.variants.map((v) => ({ ...v, directionId: primary })));
      delete directions[dir];
    }
    target.variants.sort((a, b) => b.tripCount - a.tripCount);
  }

  // Merge directions where one is a prefix extension of another: when direction A's
  // longest variant ends at a stop that appears mid-way in direction B (same first
  // stop), fold A's variants into B so the extension shows as a branch rather than
  // a separate diagram panel. Example: NX1 "Britomart > Albany" folds into
  // "Britomart > Albany > Hibiscus Coast", keeping both as one direction.
  {
    const extKeys = Object.keys(directions).map(Number);
    outer: for (const dA of [...extKeys]) {
      if (!directions[dA]) continue;
      const aSeq = directions[dA].variants.reduce<string[]>(
        (acc, v) => (v.stopIds.length > acc.length ? v.stopIds : acc),
        [],
      );
      const aFirst = aSeq[0];
      const aLast = aSeq.at(-1);
      if (aSeq.length < 2 || aFirst === undefined || aLast === undefined) continue;
      for (const dB of extKeys) {
        if (dA === dB || !directions[dB]) continue;
        const bSeq = directions[dB].variants.reduce<string[]>(
          (acc, v) => (v.stopIds.length > acc.length ? v.stopIds : acc),
          [],
        );
        if (bSeq[0] !== aFirst) continue;
        const aLastInB = bSeq.indexOf(aLast);
        // A's last stop must appear inside B, not at B's end (same-terminal cases
        // were already handled by the terminal merge above).
        if (aLastInB < 1 || aLastInB >= bSeq.length - 1) continue;
        // Verify every stop in A appears at the matching position in B (a strict prefix).
        if (!aSeq.every((s, i) => bSeq[i] === s)) continue;
        directionIdAliases.set(dA, dB);
        directions[dB].variants.push(
          ...directions[dA].variants.map((v) => ({ ...v, directionId: dB })),
        );
        directions[dB].variants.sort((a, b) => b.tripCount - a.tripCount);
        delete directions[dA];
        continue outer;
      }
    }
  }

  // Merge directions where one is a suffix extension of another: when direction A's
  // longest variant starts at a stop that appears mid-way in direction B (same last
  // stop), fold A's variants into B. This handles short-working services that begin
  // mid-route rather than at the terminus - e.g. EAST "Panmure > Britomart" folds
  // into "Manukau > Panmure > Britomart", keeping both as one direction.
  {
    const extKeys = Object.keys(directions).map(Number);
    outer: for (const dA of [...extKeys]) {
      if (!directions[dA]) continue;
      const aSeq = directions[dA].variants.reduce<string[]>(
        (acc, v) => (v.stopIds.length > acc.length ? v.stopIds : acc),
        [],
      );
      const aFirst = aSeq[0];
      const aLast = aSeq.at(-1);
      if (aSeq.length < 2 || aFirst === undefined || aLast === undefined) continue;
      for (const dB of extKeys) {
        if (dA === dB || !directions[dB]) continue;
        const bSeq = directions[dB].variants.reduce<string[]>(
          (acc, v) => (v.stopIds.length > acc.length ? v.stopIds : acc),
          [],
        );
        if (bSeq.at(-1) !== aLast) continue;
        const aFirstInB = bSeq.indexOf(aFirst);
        // A's first stop must appear inside B, not at B's start (same-terminal cases
        // were already handled by the terminal merge above).
        if (aFirstInB < 1 || aFirstInB >= bSeq.length - 1) continue;
        // Verify every stop in A appears at the matching position in B (a strict suffix).
        if (!aSeq.every((s, i) => bSeq[aFirstInB + i] === s)) continue;
        directionIdAliases.set(dA, dB);
        directions[dB].variants.push(
          ...directions[dA].variants.map((v) => ({ ...v, directionId: dB })),
        );
        directions[dB].variants.sort((a, b) => b.tripCount - a.tripCount);
        delete directions[dA];
        continue outer;
      }
    }
  }

  const mergedVariants = Object.values(directions).flatMap((d) => d.variants);
  const usedStations = [...new Set(mergedVariants.flatMap((v) => v.stopIds))];

  const staticStops = usedStations
    .filter((cid) => canonCoord.has(cid))
    .map((cid) => {
      const coord = canonCoord.get(cid) as { lat: number; lon: number };
      return { stop_id: cid, name: canonName.get(cid) ?? cid, lat: coord.lat, lon: coord.lon };
    });
  if (staticStops.length === 0) throw new EmptyShapeError();

  const nameByStop = new Map(usedStations.map((cid) => [cid, canonName.get(cid) ?? cid]));

  // Road geometry: load the merged variants' GTFS shapes; draw each direction's
  // real road path offset to its own side. A variant with no shape falls back to
  // straight station-to-station lines, only where no other path joins the stations.
  const shapeIds = [
    ...new Set(mergedVariants.map((v) => v.shapeId).filter((s): s is string => !!s)),
  ];
  const shapeDocs = shapeIds.length
    ? await prisma.shape.findMany({
        where: { id: { in: shapeIds } },
        select: { id: true, points: true },
      })
    : [];
  if (shapeIds.length > 0 && shapeDocs.length === 0) {
    console.warn(
      `[ROUTE-VIEW] No Shape records found for ${shapeIds.length} shape IDs; run /api/ingest/gtfs/shapes`,
    );
  }
  const shapeById = new Map(
    shapeDocs.map((s) => [s.id, s.points as unknown as [number, number][]]),
  );

  /**
   * A variant's stored road path, when it has a usable one.
   * @param v - The variant.
   * @returns The path as `[lon, lat]` pairs, or undefined.
   */
  const pathOf = (v: RouteVariant): [number, number][] | undefined => {
    const shape = v.shapeId ? shapeById.get(v.shapeId) : undefined;
    return shape && shape.length > 1 ? shape : undefined;
  };
  const routeLines: RouteLine[] = mergedVariants
    .flatMap((v): RouteLine[] => {
      const shape = pathOf(v);
      if (shape) {
        // Shapes store [lon, lat]; the map wants [lat, lon]. Offset by direction.
        const points = offsetPath(
          shape.map(([lon, lat]) => [lat, lon] as [number, number]),
          ROAD_OFFSET_M,
          v.directionId === 1 ? -1 : 1,
        );
        return [{ directionId: v.directionId, points }];
      }
      // Only within the direction, so the direction filter leaves no gap.
      const drawn = mergedVariants
        .filter((o) => o.directionId === v.directionId && pathOf(o))
        .map((o) => o.stopIds);
      return uncoveredStretches(v.stopIds, drawn).map((ids) => ({
        directionId: v.directionId,
        points: ids
          .map((id) => canonCoord.get(id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
          .map((s) => [s.lat, s.lon] as [number, number]),
      }));
    })
    .filter((line) => line.points.length > 1);

  return {
    staticStops,
    routeLines,
    directions,
    nameByStop,
    directionIdAliases,
    rawToCanon: idToCanon,
  };
}

/**
 * Load a route's static shape through the Data Cache, keyed by the feed version so a new schedule builds
 * afresh. The pattern is read before the entry, not inside it, because a Data Cache read nested in another
 * entry's callback is skipped. Reading it first also lets a route with no usable variant return early.
 * @param routeId - AT route id (a slug or a versioned id).
 * @param latestId - The route's id in the newest feed version.
 * @param mode - Route mode (only trains have platform headsigns to normalise).
 * @returns The shape, empty when the route has nothing to draw.
 */
async function loadRouteShape(
  routeId: string,
  latestId: string,
  mode: string,
): Promise<RouteShape> {
  const directionsRaw = usableDirections(await getRoutePattern(routeId));
  if (Object.keys(directionsRaw).length === 0) return emptyShape();
  // The filter flag is in the key so the first mature day rebuilds rather than
  // serving the unfiltered shape, and a short-history entry turns over hourly.
  const filterRecent = recentStopFilterApplies();
  try {
    const stored = await unstable_cache(
      async () => toStored(await queryRouteShape(routeId, mode, directionsRaw, filterRecent)),
      ["route-shape-v4", routeId, latestId, mode, filterRecent ? "recent" : "all"],
      { revalidate: filterRecent ? DAY_REVALIDATE : HOUR_REVALIDATE },
    )();
    return fromStored(stored);
  } catch (err) {
    if (err instanceof Error && err.name === "EmptyShapeError") return emptyShape();
    throw err;
  }
}

/**
 * Build the route map (stops and per-variant path lines) and the line-diagram inputs from the schedule
 * pattern, colouring stops by the supplied stats. The static shape comes from {@link loadRouteShape};
 * only the delay colouring is applied per request. Train platforms collapse to one station (see
 * {@link stationId}). Falls back to the supplied stops when the pattern is unavailable.
 * @param routeId - AT route id.
 * @param byStop - Per-stop stats to colour by (already station-collapsed).
 * @param mode - Route mode (only trains have platform headsigns to normalise).
 * @returns Map stops, path lines, pattern directions, and stop names.
 */
export async function buildRouteView(
  routeId: string,
  byStop: MapStop[],
  mode: string,
): Promise<RouteView> {
  let shape: RouteShape;
  let patternFailed = false;
  try {
    // routeIdsForSlug never returns empty (it falls back to `[slug]`).
    const [latestId = routeId] = await routeIdsForSlug(routeId);
    // An in-process copy in front of the Data Cache saves rebuilding the Maps on
    // every request. An empty shape is held briefly, so a route whose stops sync
    // later in the day draws soon after.
    shape = await memCache(
      `route-shape-v4|${latestId}|${mode}`,
      (s) => (s.staticStops.length > 0 ? HOUR_REVALIDATE : TEN_MINUTE_REVALIDATE),
      () => loadRouteShape(routeId, latestId, mode),
    );
  } catch (err) {
    // Neither cache stores a rejection, so the next request retries rather than
    // living with this for the day.
    console.warn(
      `[ROUTE-VIEW] Pattern unavailable for ${routeId}`,
      err instanceof Error ? err.message : err,
    );
    shape = emptyShape();
    patternFailed = true;
  }

  const delayById = new Map(byStop.map((s) => [s.stop_id, s]));
  // When the route has no pattern data, fall back to the caller's byStop list
  // so the map still shows the stops that had events today.
  const stops: MapStop[] =
    shape.staticStops.length > 0
      ? shape.staticStops.map((s) => ({
          ...s,
          avg_delay_sec: delayById.get(s.stop_id)?.avg_delay_sec ?? null,
          on_time_pct: delayById.get(s.stop_id)?.on_time_pct ?? null,
        }))
      : byStop;

  return {
    stops,
    routeLines: shape.routeLines,
    directions: shape.directions,
    nameByStop: shape.nameByStop,
    directionIdAliases: shape.directionIdAliases,
    rawToCanon: shape.rawToCanon,
    patternFailed,
  };
}
