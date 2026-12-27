// src/lib/strip/route-strip.ts
// A route laid out as one strip map: both directions merged into one list of stops down the page,
// the version reaching the most stops on a straight line, and every stop only other versions reach
// on a track beside it. Pure and client-safe, with plain JSON out (no Map or Set), since the diagram
// is partly a client component. The stops are placed in order.ts and the line is drawn in geometry.ts.
import { roundTenth } from "@/lib/stats";
import { rowReach, stripSegments } from "@/lib/strip/geometry";
import {
  type Draft,
  type Seq,
  assignLanes,
  buildNodes,
  groupVersions,
  maxBy,
  mergeOrder,
  normName,
  placeRows,
  readSeqs,
} from "@/lib/strip/order";
import type { StopFigure, StopFigures } from "@/lib/strip/stop-split";
import {
  type RouteStrip,
  type StripEdge,
  type StripInput,
  type StripRow,
  type StripSide,
  type StripVersion,
  STRIP_LANE,
  STRIP_ROW,
} from "@/lib/strip/types";

/**
 * An empty strip, for a route with no readable pattern.
 * @returns The strip.
 */
function emptyStrip(): RouteStrip {
  return {
    rows: [],
    versions: [],
    edges: [],
    trunk: null,
    down: [],
    up: [],
    downTo: null,
    upTo: null,
    downWay: null,
    upWay: null,
    lanes: 0,
  };
}

/**
 * Where the given versions' runs on one side end, read in their own direction of travel.
 * @param drafts - The versions.
 * @param side - The side.
 * @param input - Stop names.
 * @returns The shared name, or null when they end in different places or have no run that way.
 */
function endOf(drafts: readonly Draft[], side: StripSide, input: StripInput): string | null {
  const ends = new Map<string, string>();
  for (const d of drafts) {
    for (const s of d.seqs) {
      if (s.side !== side) continue;
      const id = s.variant.stopIds.at(-1)!;
      const name = input.names.get(id) ?? id;
      ends.set(normName(name), name);
    }
  }
  return ends.size === 1 ? [...ends.values()][0]! : null;
}

/**
 * Which way round the given versions' runs on one side go, read from their headsigns: "Inner Link
 * Anticlockwise", "Newmarket Anti Clockwise To Pukekohe". Only a circuit run both ways needs it,
 * since both its columns end at the same stop and "To" can't tell them apart.
 * @param drafts - The versions.
 * @param side - The side.
 * @returns "Clockwise" or "Anticlockwise" when every run that way says the same, else null.
 */
function wayOf(drafts: readonly Draft[], side: StripSide): string | null {
  const ways = new Set<string | null>();
  for (const d of drafts) {
    for (const s of d.seqs) {
      if (s.side !== side) continue;
      const sign = s.variant.headsign ?? "";
      ways.add(
        /\banti[\s-]?clockwise\b/i.test(sign)
          ? "Anticlockwise"
          : /\bclockwise\b/i.test(sign)
            ? "Clockwise"
            : null,
      );
    }
  }
  return ways.size === 1 ? [...ways][0]! : null;
}

/**
 * Lay a route out as one strip. Directions merge by position (rule 11). The trunk is the
 * chip-worthy version reaching the most stops, counted once per direction, ties to the most runs;
 * stops only other versions reach go on tracks beside it (rules 13-16, 18). A run ending in a loop
 * draws its way back as a lasso (rule 20); one starting and ending at a stop repeats the first row
 * last. Minor versions (under `MINOR_SHARE` of runs) get no chip, but a track for stops
 * nothing else serves.
 * @param input - The route view's directions, names and positions.
 * @returns The strip, as plain JSON.
 */
export function buildStrip(input: StripInput): RouteStrip {
  const dirIds = Object.keys(input.directions)
    .map(Number)
    .filter((d) => (input.directions[d]?.variants.length ?? 0) > 0)
    .sort((a, b) => a - b);
  if (dirIds.length === 0) return emptyStrip();
  const variants = dirIds.flatMap((d) =>
    [...(input.directions[d]?.variants ?? [])].sort((a, b) => b.tripCount - a.tripCount),
  );
  const { nodeOf, nodes } = buildNodes(variants, input);
  const { seqs, sideOf } = readSeqs(dirIds, input, nodeOf, nodes);
  if (seqs.length === 0) return emptyStrip();
  const drafts = groupVersions(seqs, input);

  // Trunk: the chip-worthy version with the most stops per direction, then the most runs.
  /**
   * Stops a version reaches, counted once per direction.
   * @param d - The version.
   * @returns The count.
   */
  const calls = (d: Draft): number =>
    (["down", "up"] as const).reduce(
      (n, side) => n + new Set(d.seqs.filter((s) => s.side === side).flatMap((s) => s.nodes)).size,
      0,
    );
  const pool = drafts.some((d) => !d.minor) ? drafts.filter((d) => !d.minor) : drafts;
  const trunk = maxBy(pool, (d) => calls(d) * 1e7 + d.trips)!;
  const trunkSeqs = (["down", "up"] as const)
    .map((side) =>
      maxBy(
        trunk.seqs.filter((s) => s.side === side),
        (s) => s.variant.tripCount,
      ),
    )
    .filter((s): s is Seq => s !== undefined);

  // Rows: the trunk's two runs merged, then every other run's own stops, busiest first.
  const units = drafts
    .map((d) => d.seqs.filter((s) => !trunkSeqs.includes(s)))
    .filter((u) => u.length > 0)
    .sort(
      (a, b) =>
        b.reduce((n, s) => n + s.variant.tripCount, 0) -
        a.reduce((n, s) => n + s.variant.tripCount, 0),
    );
  const trunkOrder = mergeOrder(trunkSeqs.map((s) => s.nodes));
  const { order, runs } = placeRows(trunkOrder, units);
  const rowOf = new Map(order.map((k, i) => [k, i]));
  const { laneOf, claim } = assignLanes(trunkOrder, runs, rowOf);

  // Loops: each way back takes a lane to the right of the loop's stops, over the rows it spans.
  const loopLane = new Map<string, number>();
  /**
   * A loop's identity: its anchor and the set of stops round it, whichever way it is run.
   * @param loop - The loop.
   * @returns The key.
   */
  const loopId = (loop: NonNullable<Seq["loop"]>): string =>
    `${loop.anchor}>${[...loop.stops].sort().join(",")}`;
  for (const s of seqs) {
    if (!s.loop || s.loop.stops.length === 0) continue;
    const id = loopId(s.loop);
    if (loopLane.has(id)) continue;
    const anchor = rowOf.get(s.loop.anchor)!;
    const last = Math.max(...s.loop.stops.map((k) => rowOf.get(k)!));
    const inner = Math.max(...[s.loop.anchor, ...s.loop.stops].map((k) => laneOf.get(k) ?? 0));
    loopLane.set(id, claim(inner + 1, 2 * anchor + 1, 2 * last + 1));
  }

  // Versions in the order the chips show them: top of the strip first, minor ones last.
  /**
   * The highest row a version reaches.
   * @param d - The version.
   * @returns The row.
   */
  const minRow = (d: Draft): number =>
    Math.min(...d.seqs.flatMap((s) => s.nodes.map((k) => rowOf.get(k)!)));
  const listed = [
    ...drafts.filter((d) => !d.minor).sort((a, b) => minRow(a) - minRow(b) || b.trips - a.trips),
    ...drafts.filter((d) => d.minor).sort((a, b) => b.trips - a.trips || minRow(a) - minRow(b)),
  ];
  const rank = new Map(listed.map((d, i) => [d.key, i]));

  // Termini: where a chip-worthy run starts or ends, and the far end of every track.
  const termini = new Set<string>();
  for (const d of drafts.filter((x) => !x.minor)) {
    for (const s of d.seqs) for (const k of s.ends) termini.add(k);
  }
  for (const r of runs) {
    if (r.kind === "head" || r.kind === "loose") termini.add(r.keys[0]!);
    if (r.kind === "tail" || r.kind === "loose") termini.add(r.keys.at(-1)!);
  }
  const served = { down: new Set<string>(), up: new Set<string>() };
  for (const s of seqs) for (const k of s.nodes) served[s.side].add(k);

  const rows: StripRow[] = order.map((key) => {
    const node = nodes.get(key)!;
    return {
      key,
      stopIds: [...node.stopIds],
      name: node.name,
      lane: laneOf.get(key) ?? 0,
      down: served.down.has(key),
      up: served.up.has(key),
      terminus: termini.has(key),
      repeats: node.repeats,
      reach: 0,
    };
  });

  // Edges: each run's consecutive stops, and each loop's way back, merged across versions.
  const edgeMap = new Map<string, { e: StripEdge; vs: Set<string> }>();
  /**
   * Add a stretch for a version.
   * @param a - One row.
   * @param b - The other.
   * @param lane - The loop's lane for a way back, else null.
   * @param version - The version's key.
   */
  const addEdge = (a: number, b: number, lane: number | null, version: string): void => {
    const from = Math.min(a, b);
    const to = Math.max(a, b);
    const id = `${from}>${to}>${lane ?? ""}`;
    let hit = edgeMap.get(id);
    if (!hit)
      edgeMap.set(id, (hit = { e: { from, to, versions: [], loopLane: lane }, vs: new Set() }));
    hit.vs.add(version);
  };
  for (const d of drafts) {
    for (const s of d.seqs) {
      for (let i = 1; i < s.nodes.length; i++) {
        addEdge(rowOf.get(s.nodes[i - 1]!)!, rowOf.get(s.nodes[i]!)!, null, d.key);
      }
      if (s.loop && s.loop.stops.length > 0) {
        const lane = loopLane.get(loopId(s.loop))!;
        const last = Math.max(...s.loop.stops.map((k) => rowOf.get(k)!));
        addEdge(rowOf.get(s.loop.anchor)!, last, lane, d.key);
      }
    }
  }
  const edges = [...edgeMap.values()]
    .map(({ e, vs }) => ({ ...e, versions: [...vs].sort((a, b) => rank.get(a)! - rank.get(b)!) }))
    .sort((a, b) => a.from - b.from || a.to - b.to || (a.loopLane ?? -1) - (b.loopLane ?? -1));

  const versions: StripVersion[] = listed.map((d) => {
    /**
     * The rows a version stops at, reading one way.
     * @param side - The way.
     * @returns Row indexes, top first.
     */
    const rowsOn = (side: StripSide): number[] =>
      [
        ...new Set(
          d.seqs.filter((s) => s.side === side).flatMap((s) => s.nodes.map((k) => rowOf.get(k)!)),
        ),
      ].sort((a, b) => a - b);
    const downRows = rowsOn("down");
    const upRows = rowsOn("up");
    const stops = new Set([...downRows, ...upRows]);
    const passes = new Set<number>();
    for (const e of edges) {
      if (!e.versions.includes(d.key)) continue;
      const la = rows[e.from]!.lane;
      const lb = rows[e.to]!.lane;
      for (let r = e.from + 1; r < e.to; r++) {
        if (stops.has(r)) continue;
        const lane = rows[r]!.lane;
        const y = r * STRIP_ROW;
        const onLine =
          e.loopLane !== null
            ? lane === e.loopLane
            : la === lb
              ? lane === la
              : la > lb
                ? lane === la && y <= e.to * STRIP_ROW - (la - lb) * STRIP_LANE
                : lane === lb && y >= e.from * STRIP_ROW + (lb - la) * STRIP_LANE;
        if (onLine) passes.add(r);
      }
    }
    return {
      key: d.key,
      from: d.from,
      to: d.to,
      downTo: endOf([d], "down", input),
      upTo: endOf([d], "up", input),
      downWay: wayOf([d], "down"),
      upWay: wayOf([d], "up"),
      tripCount: d.trips,
      minor: d.minor,
      variants: d.seqs.map((s) => ({
        directionId: s.variant.directionId,
        headsign: s.variant.headsign,
        shapeId: s.variant.shapeId,
        ...(s.variant.shapeIds ? { shapeIds: [...s.variant.shapeIds] } : {}),
        tripCount: s.variant.tripCount,
      })),
      downRows,
      upRows,
      passes: [...passes].sort((a, b) => a - b),
    };
  });

  const reach = rowReach(rows, stripSegments({ rows, edges, versions }));
  rows.forEach((r, i) => (r.reach = reach[i]!));
  const chipped = drafts.filter((d) => !d.minor);

  return {
    rows,
    versions,
    edges,
    trunk: trunk.key,
    down: dirIds.filter((d) => sideOf.get(d) === "down"),
    up: dirIds.filter((d) => sideOf.get(d) === "up"),
    downTo: endOf(chipped, "down", input),
    upTo: endOf(chipped, "up", input),
    downWay: wayOf(chipped, "down"),
    upWay: wayOf(chipped, "up"),
    lanes: Math.max(0, ...rows.map((r) => r.lane), ...edges.map((e) => e.loopLane ?? 0)) + 1,
  };
}

/**
 * The runs of rows closed one way, for bending that direction's strand round them (rules 21-24).
 * A run takes in the rows either side on the same lane that the direction never serves, so the
 * strand doesn't dead-end at a dashed half (Mount Albert Shops beside Benfield Avenue, towards
 * Newmarket), and closed rows next to each other share one run.
 * @param rows - The strip's rows.
 * @param side - The direction.
 * @param closed - Keys of the rows closed that way.
 * @returns `[first, last]` row spans, top first.
 */
export function closedRuns(
  rows: readonly StripRow[],
  side: StripSide,
  closed: ReadonlySet<string>,
): Array<[number, number]> {
  /**
   * Whether a row is one the direction never serves, on the given lane, and not itself closed.
   * @param i - The row.
   * @param lane - The lane.
   * @returns True to stretch a run over it.
   */
  const unserved = (i: number, lane: number): boolean => {
    const r = rows[i];
    return !!r && !r[side] && !closed.has(r.key) && r.lane === lane;
  };
  const runs: Array<[number, number]> = [];
  rows.forEach((r, i) => {
    if (!closed.has(r.key)) return;
    const last = runs.at(-1);
    if (last && last[1] >= i - 1 && rows[last[1]]?.lane === r.lane) last[1] = Math.max(last[1], i);
    else {
      let lo = i;
      while (unserved(lo - 1, r.lane)) lo--;
      runs.push([lo, i]);
    }
    const run = runs.at(-1)!;
    while (unserved(run[1] + 1, r.lane)) run[1]++;
  });
  return runs;
}

/**
 * A row's figure for one column: its stop ids and the column's directions combined, weighted by
 * arrivals, so a stop with an id on each side of the road reads as one.
 * @param figures - Figures by stop, then direction.
 * @param row - The row.
 * @param dirIds - The column's direction ids.
 * @returns The figure, or null when no run was recorded there.
 */
export function rowFigure(
  figures: StopFigures,
  row: Pick<StripRow, "stopIds">,
  dirIds: readonly number[],
): StopFigure | null {
  let events = 0;
  let dev = 0;
  let onTime = 0;
  for (const id of row.stopIds) {
    for (const d of dirIds) {
      const f = figures[id]?.[d];
      if (!f) continue;
      events += f.events;
      dev += f.avg_delay_sec * f.events;
      onTime += f.on_time_pct * f.events;
    }
  }
  if (events === 0) return null;
  return {
    events,
    avg_delay_sec: roundTenth(dev / events),
    on_time_pct: roundTenth(onTime / events),
  };
}
