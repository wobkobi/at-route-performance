// src/lib/strip/order.ts
// Reading a route's variants as runs down the page, and placing every stop in a row and a lane.

import { pushTo } from "@/lib/collections";
import { metresBetween } from "@/lib/geo/distance";
import { type StripInput, type StripSide, MINOR_SHARE } from "@/lib/strip/types";
import type { RouteVariant } from "@/types/api";

/** Stops sharing a name this close together are one stop, one on each side of the road (metres). */
const SAME_STOP_M = 400;
/** How much two groups' stop names must overlap (Jaccard) to pair them as one version's two ways. */
const PAIR_OVERLAP = 0.5;

/** A stop before it has a row: the ids merged into it and its name. */
interface StopNode {
  key: string;
  stopIds: string[];
  name: string;
  /** The node this one repeats: the start of a circuit, for its last stop. */
  repeats: string | null;
}

/** One variant's run as the strip reads it: node keys in order down the page. */
export interface Seq {
  variant: RouteVariant;
  side: StripSide;
  nodes: string[];
  /** Where it ends in a loop: the stop it loops back to, and the stops round the loop. */
  loop: { anchor: string; stops: string[] } | null;
  /** The nodes it starts and ends at, down the page: a loop ends at its anchor. */
  ends: [string, string];
}

/** Variants in one direction that start and end at the same names. */
interface Group {
  side: StripSide;
  from: string;
  to: string;
  seqs: Seq[];
  trips: number;
  /** Every stop name it serves, for pairing by overlap. */
  names: Set<string>;
}

/** A version while the strip is built. */
export interface Draft {
  key: string;
  from: string;
  to: string;
  trips: number;
  minor: boolean;
  seqs: Seq[];
}

/**
 * A run of stops one version reaches and nothing placed before it does, and where it attaches.
 * - `head`: nothing before it; it runs into `join`.
 * - `tail`: nothing after it; it runs on from `leave`.
 * - `middle`: it leaves at `leave` and rejoins at `join`.
 * - `loose`: it shares no stop with anything placed.
 */
interface Run {
  kind: "head" | "tail" | "middle" | "loose";
  keys: string[];
  leave: string | null;
  join: string | null;
}

/** A track while lanes are handed out: the lane and the rows at its two ends. */
interface Track {
  lane: number;
  top: string;
  bottom: string;
}

/**
 * A stop name as compared: case and spacing ignored.
 * @param name - The name.
 * @returns The comparable form.
 */
export function normName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * A name as a key: lower case, with every run of other characters a single hyphen.
 * @param text - The name.
 * @returns The slug.
 */
function slug(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Drop each key that repeats the one before it.
 * @param keys - Keys in order.
 * @returns The keys with consecutive repeats collapsed.
 */
function collapse(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) if (out.at(-1) !== k) out.push(k);
  return out;
}

/**
 * The item with the highest score, the first one on a tie.
 * @param items - The items.
 * @param score - Scores an item.
 * @returns The best item, or undefined for none.
 */
export function maxBy<T>(items: readonly T[], score: (t: T) => number): T | undefined {
  let best: T | undefined;
  let top = -Infinity;
  for (const t of items) {
    const s = score(t);
    if (s > top) {
      best = t;
      top = s;
    }
  }
  return best;
}

/**
 * Merge the route's stops into nodes, one per place. A bus stop has a different id on each side of
 * the road, so stops sharing a name within {@link SAME_STOP_M} of each other are one node; stops
 * with no position merge by name alone. Stops paired across the road under different names stay
 * apart. A node is keyed by the first id met, reading the variants in the order given.
 * @param variants - Every variant, lowest direction first.
 * @param input - Names and positions.
 * @returns Each stop id's node key, and the nodes.
 */
export function buildNodes(
  variants: readonly RouteVariant[],
  input: StripInput,
): { nodeOf: Map<string, string>; nodes: Map<string, StopNode> } {
  const nodeOf = new Map<string, string>();
  const nodes = new Map<string, StopNode>();
  const byName = new Map<string, StopNode[]>();
  for (const v of variants) {
    for (const id of v.stopIds) {
      if (nodeOf.has(id)) continue;
      const name = input.names.get(id) ?? id;
      const here = input.coords.get(id);
      const key = normName(name);
      const same = byName.get(key) ?? [];
      const hit = same.find((n) =>
        n.stopIds.some((o) => {
          const there = input.coords.get(o);
          return !here || !there || metresBetween(here, there) <= SAME_STOP_M;
        }),
      );
      if (hit) {
        hit.stopIds.push(id);
        nodeOf.set(id, hit.key);
        continue;
      }
      const node: StopNode = { key: id, stopIds: [id], name, repeats: null };
      nodes.set(id, node);
      nodeOf.set(id, id);
      pushTo(byName, key, node);
    }
  }
  return { nodeOf, nodes };
}

/**
 * How far two node lists agree on the order of the nodes they share: positive when mostly in the
 * same order, negative when mostly reversed. Each node counts at its first visit.
 * @param ref - The list read down the page.
 * @param other - The list to compare.
 * @returns Pairs in the same order less pairs reversed.
 */
function orderScore(ref: readonly string[], other: readonly string[]): number {
  const at = new Map<string, number>();
  ref.forEach((k, i) => {
    if (!at.has(k)) at.set(k, i);
  });
  const seen = new Set<string>();
  const pos: number[] = [];
  for (const k of other) {
    const i = at.get(k);
    if (i === undefined || seen.has(k)) continue;
    seen.add(k);
    pos.push(i);
  }
  let score = 0;
  for (let i = 0; i < pos.length; i++) {
    for (let j = i + 1; j < pos.length; j++) score += Math.sign(pos[j]! - pos[i]!);
  }
  return score;
}

/**
 * Whether a run read down the page loops at an end: at the end when its last stop repeats an
 * earlier one (S-C round the city and back into Newmarket), at the start when its first stop
 * repeats a later one. A run that starts and ends at the same stop is a circuit, not a loop.
 * @param ns - Node keys down the page, consecutive repeats collapsed.
 * @returns Which end loops, or null.
 */
function loopEnd(ns: readonly string[]): "start" | "end" | null {
  const first = ns[0];
  const last = ns.at(-1);
  if (ns.length < 3 || first === undefined || last === undefined || first === last) return null;
  if (ns.lastIndexOf(last, ns.length - 2) > 0) return "end";
  if (ns.indexOf(first, 1) > 0) return "start";
  return null;
}

/**
 * Cut a run into the list the strip places. A run ending at a circuit's start ends on that stop's
 * second row (`<key>~end`), so the circuit draws as a line whose last row repeats its first. A run
 * ending in a loop drops the repeat and records the loop, whose way back the strip draws. Any other
 * stop visited twice keeps its first visit.
 * @param ns - Node keys down the page, consecutive repeats collapsed.
 * @param circuits - The nodes some circuit starts and ends at.
 * @returns The nodes, the loop and the two ends.
 */
function cutSeq(
  ns: readonly string[],
  circuits: ReadonlySet<string>,
): Pick<Seq, "nodes" | "loop" | "ends"> {
  const last = ns.at(-1)!;
  let body = [...ns];
  let loop: Seq["loop"] = null;
  let end: string | null = null;
  if (circuits.has(last)) {
    body = ns.slice(0, -1);
    end = `${last}~end`;
  } else if (ns.lastIndexOf(last, ns.length - 2) > 0) {
    const i = ns.lastIndexOf(last, ns.length - 2);
    loop = { anchor: last, stops: ns.slice(i + 1, -1) };
    body = ns.slice(0, -1);
  }
  const seen = new Set<string>();
  const nodes: string[] = [];
  for (const k of body) {
    if (seen.has(k)) continue;
    seen.add(k);
    nodes.push(k);
  }
  if (end) nodes.push(end);
  if (loop) loop.stops = [...new Set(loop.stops)].filter((k) => k !== loop.anchor);
  return { nodes, loop, ends: [nodes[0]!, end ?? loop?.anchor ?? nodes.at(-1)!] };
}

/**
 * Read every variant as a run down the page. The lowest direction reads down; any other reads down
 * or up by the order it passes the stops they share, and an up run is reversed. When runs loop at
 * their start rather than their end, every run is turned over, so a loop always hangs off the foot
 * of the strip.
 * @param dirIds - Direction ids, lowest first.
 * @param input - The route.
 * @param nodeOf - Each stop id's node.
 * @param nodes - The nodes; a circuit's second row for its start is added here.
 * @returns The runs, and each direction's side.
 */
export function readSeqs(
  dirIds: readonly number[],
  input: StripInput,
  nodeOf: ReadonlyMap<string, string>,
  nodes: Map<string, StopNode>,
): { seqs: Seq[]; sideOf: Map<number, StripSide> } {
  /**
   * A variant's stops as node keys, consecutive repeats collapsed.
   * @param v - The variant.
   * @returns The keys, in the variant's own order.
   */
  const keysOf = (v: RouteVariant): string[] =>
    collapse(v.stopIds.map((id) => nodeOf.get(id) ?? id));
  /**
   * A direction's busiest variant.
   * @param d - The direction id.
   * @returns The variant, or undefined for an empty direction.
   */
  const busiest = (d: number): RouteVariant | undefined =>
    maxBy(input.directions[d]?.variants ?? [], (v) => v.tripCount);

  const sideOf = new Map<number, StripSide>();
  const ref = busiest(dirIds[0]!);
  for (const d of dirIds) {
    const v = busiest(d);
    const down = d === dirIds[0] || (!!ref && !!v && orderScore(keysOf(ref), keysOf(v)) > 0);
    sideOf.set(d, down ? "down" : "up");
  }

  let raw = dirIds.flatMap((d) =>
    (input.directions[d]?.variants ?? []).map((variant) => {
      const side = sideOf.get(d)!;
      const ns = keysOf(variant);
      return { variant, side, ns: side === "up" ? ns.reverse() : ns };
    }),
  );
  let starts = 0;
  let ends = 0;
  for (const r of raw) {
    const at = loopEnd(r.ns);
    if (at === "start") starts += r.variant.tripCount;
    if (at === "end") ends += r.variant.tripCount;
  }
  if (starts > ends) {
    for (const [d, s] of sideOf) sideOf.set(d, s === "down" ? "up" : "down");
    raw = raw.map((r) => ({
      ...r,
      side: r.side === "down" ? ("up" as const) : ("down" as const),
      ns: [...r.ns].reverse(),
    }));
  }

  const circuits = new Set(
    raw.filter((r) => r.ns.length >= 3 && r.ns[0] === r.ns.at(-1)).map((r) => r.ns[0]!),
  );
  for (const c of circuits) {
    const start = nodes.get(c)!;
    nodes.set(`${c}~end`, { ...start, key: `${c}~end`, repeats: c });
  }
  const seqs = raw
    .filter((r) => r.ns.length >= 2)
    .map((r) => ({ variant: r.variant, side: r.side, ...cutSeq(r.ns, circuits) }))
    .filter((s) => s.nodes.length >= 2);
  // Down runs first, busiest first within a side: the order ties break in, all through the build.
  seqs.sort(
    (a, b) =>
      Number(a.side === "up") - Number(b.side === "up") ||
      b.variant.tripCount - a.variant.tripCount,
  );
  return { seqs, sideOf };
}

/**
 * Jaccard overlap of two sets.
 * @param a - One set.
 * @param b - The other.
 * @returns Shared members over all members, 0 for two empty sets.
 */
function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  const all = a.size + b.size - shared;
  return all === 0 ? 0 : shared / all;
}

/**
 * Group the runs into versions. Runs in one direction with the same first and last stop names form
 * a group (names, not ids, since ends differ by direction). A down group pairs with an up group,
 * busiest first, by the first test that finds one: its ends' names reversed; its ends' names as
 * they are (only a circuit's short runs give this); or one end shared and the stop names
 * overlapping at {@link PAIR_OVERLAP} or more, the most first. Without the shared end, unrelated
 * short runs from opposite ends would pair.
 * @param seqs - The runs.
 * @param input - Stop names.
 * @returns The versions, busiest first.
 */
export function groupVersions(seqs: readonly Seq[], input: StripInput): Draft[] {
  /**
   * A stop's name.
   * @param id - Stop id.
   * @returns Its name, or the id when it has none.
   */
  const nameOf = (id: string | undefined): string => (id ? (input.names.get(id) ?? id) : "");
  const groups = new Map<string, Group>();
  for (const s of seqs) {
    const from = nameOf(s.variant.stopIds[0]);
    const to = nameOf(s.variant.stopIds.at(-1));
    const key = `${s.side}|${normName(from)}|${normName(to)}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { side: s.side, from, to, seqs: [], trips: 0, names: new Set() }));
    g.seqs.push(s);
    g.trips += s.variant.tripCount;
    for (const id of s.variant.stopIds) g.names.add(normName(nameOf(id)));
  }
  const all = [...groups.values()].sort((a, b) => b.trips - a.trips);
  const downs = all.filter((g) => g.side === "down");
  const ups = all.filter((g) => g.side === "up");
  /**
   * Whether two names are the same stop's.
   * @param a - One name.
   * @param b - The other.
   * @returns True when they match, case and spacing ignored.
   */
  const same = (a: string, b: string): boolean => normName(a) === normName(b);
  const tests: Array<(d: Group, u: Group) => boolean> = [
    (d, u) => same(u.from, d.to) && same(u.to, d.from),
    (d, u) => same(u.from, d.from) && same(u.to, d.to),
  ];
  const partner = new Map<Group, Group>();
  const taken = new Set<Group>();
  for (const test of tests) {
    for (const d of downs) {
      if (partner.has(d)) continue;
      const u = ups.find((x) => !taken.has(x) && test(d, x));
      if (u) {
        partner.set(d, u);
        taken.add(u);
      }
    }
  }
  for (const d of downs) {
    if (partner.has(d)) continue;
    const u = maxBy(
      ups.filter(
        (x) =>
          !taken.has(x) &&
          (same(x.to, d.from) || same(x.from, d.to)) &&
          jaccard(d.names, x.names) >= PAIR_OVERLAP,
      ),
      (x) => jaccard(d.names, x.names) * 1e6 + x.trips,
    );
    if (u) {
      partner.set(d, u);
      taken.add(u);
    }
  }

  const total = all.reduce((n, g) => n + g.trips, 0);
  const keys = new Set<string>();
  const drafts: Draft[] = [];
  for (const g of all) {
    if (taken.has(g)) continue;
    const u = partner.get(g);
    const trips = g.trips + (u?.trips ?? 0);
    let key = slug(`${g.from} to ${g.to}`) || "version";
    for (let n = 2; keys.has(key); n++) key = `${slug(`${g.from} to ${g.to}`)}-${n}`;
    keys.add(key);
    drafts.push({
      key,
      from: g.from,
      to: g.to,
      trips,
      minor: trips < MINOR_SHARE * total,
      seqs: [...g.seqs, ...(u?.seqs ?? [])],
    });
  }
  return drafts.sort((a, b) => b.trips - a.trips);
}

/**
 * Merge several runs' stop lists into one order that keeps each run's own order: a topological sort
 * (Kahn's algorithm) over the steps between consecutive stops. Among the stops ready to place the
 * one met first wins, reading the runs in the order given, so with down runs first a stop only a
 * down run serves sits above its partner across the road. Where the runs disagree and leave a
 * cycle, the stop met first is forced in.
 * @param seqs - Node keys per run, each visiting a stop at most once.
 * @returns Every key once, in order.
 */
export function mergeOrder(seqs: ReadonlyArray<readonly string[]>): string[] {
  const rank = new Map<string, number>();
  for (const seq of seqs) for (const k of seq) if (!rank.has(k)) rank.set(k, rank.size);
  const next = new Map<string, Set<string>>();
  const waiting = new Map<string, number>();
  for (const k of rank.keys()) {
    next.set(k, new Set());
    waiting.set(k, 0);
  }
  for (const seq of seqs) {
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1]!;
      const b = seq[i]!;
      if (a === b || next.get(a)!.has(b)) continue;
      next.get(a)!.add(b);
      waiting.set(b, waiting.get(b)! + 1);
    }
  }
  const out: string[] = [];
  const done = new Set<string>();
  while (out.length < rank.size) {
    let pick: string | null = null;
    let forced: string | null = null;
    for (const k of rank.keys()) {
      if (done.has(k)) continue;
      forced ??= k;
      if (waiting.get(k) === 0) {
        pick = k;
        break;
      }
    }
    const k = pick ?? forced!;
    done.add(k);
    out.push(k);
    for (const n of next.get(k)!) waiting.set(n, waiting.get(n)! - 1);
  }
  return out;
}

/**
 * Place every stop in rows. The trunk's two runs are merged first. Then each other version, busiest
 * first, merges its own runs, and each stretch of stops nothing placed yet serves goes in beside
 * where it attaches: a head straight before the stop it runs into, a tail straight after the stop
 * it leaves, a stretch in the middle straight before the stop it rejoins at.
 * @param trunk - The trunk's merged order.
 * @param units - Each other version's runs, busiest first.
 * @returns Node keys in row order, and the runs that were added.
 */
export function placeRows(
  trunk: readonly string[],
  units: ReadonlyArray<readonly Seq[]>,
): { order: string[]; runs: Run[] } {
  const order = [...trunk];
  const placed = new Set(order);
  const runs: Run[] = [];
  for (const seqs of units) {
    const vo = mergeOrder(seqs.map((s) => s.nodes));
    let i = 0;
    while (i < vo.length) {
      if (placed.has(vo[i]!)) {
        i++;
        continue;
      }
      let j = i;
      while (j < vo.length && !placed.has(vo[j]!)) j++;
      const keys = vo.slice(i, j);
      const leave = vo[i - 1] ?? null;
      const join = vo[j] ?? null;
      const at =
        join !== null
          ? order.indexOf(join)
          : leave !== null
            ? order.indexOf(leave) + 1
            : order.length;
      order.splice(at, 0, ...keys);
      for (const k of keys) placed.add(k);
      const kind =
        leave !== null && join !== null
          ? "middle"
          : join !== null
            ? "head"
            : leave !== null
              ? "tail"
              : "loose";
      runs.push({ kind, keys, leave, join });
      i = j;
    }
  }
  return { order, runs };
}

/**
 * Hand out lanes. The trunk is lane 0. A head run into the top of a track, or a tail run off its
 * bottom, carries that track on (Selwyn Village's stops go above Walker Park, on its track, and a
 * head into the trunk's first row just extends the straight line). Every other run takes the
 * lowest lane from 1 up that is free over the rows it spans, in half rows: a track leaving a row
 * and one arriving at it can share a lane.
 * @param trunk - The trunk's keys.
 * @param runs - The added runs, in the order they were placed.
 * @param rowOf - Each key's row.
 * @returns Each key's lane, and a test for whether a lane is free over a span.
 */
export function assignLanes(
  trunk: readonly string[],
  runs: readonly Run[],
  rowOf: ReadonlyMap<string, number>,
): { laneOf: Map<string, number>; claim: (min: number, lo: number, hi: number) => number } {
  const laneOf = new Map<string, number>();
  const trackOf = new Map<string, Track>();
  const occupied = new Map<number, Array<[number, number]>>();
  /**
   * Whether a lane is free over a span.
   * @param lane - The lane.
   * @param lo - First half row.
   * @param hi - Last half row.
   * @returns True when nothing on the lane overlaps the span.
   */
  const free = (lane: number, lo: number, hi: number): boolean =>
    !(occupied.get(lane) ?? []).some(([a, b]) => a <= hi && lo <= b);
  /**
   * Take the lowest free lane from `min` up over a span.
   * @param min - The lowest lane allowed.
   * @param lo - First half row.
   * @param hi - Last half row.
   * @returns The lane.
   */
  const claim = (min: number, lo: number, hi: number): number => {
    let lane = Math.max(1, min);
    while (!free(lane, lo, hi)) lane++;
    pushTo(occupied, lane, [lo, hi]);
    return lane;
  };

  if (trunk.length > 0) {
    const t: Track = { lane: 0, top: trunk[0]!, bottom: trunk.at(-1)! };
    for (const k of trunk) {
      laneOf.set(k, 0);
      trackOf.set(k, t);
    }
  }
  for (const run of runs) {
    const rows = run.keys.map((k) => rowOf.get(k)!);
    const leave = run.leave === null ? null : rowOf.get(run.leave)!;
    const join = run.join === null ? null : rowOf.get(run.join)!;
    let lo = 2 * Math.min(...rows);
    let hi = 2 * Math.max(...rows);
    let attach: Track | undefined;
    if (run.kind === "head") {
      hi = 2 * join! - 1;
      const t = trackOf.get(run.join!);
      if (t?.top === run.join) attach = t;
    } else if (run.kind === "tail") {
      lo = 2 * leave! + 1;
      const t = trackOf.get(run.leave!);
      if (t?.bottom === run.leave) attach = t;
    } else if (run.kind === "middle") {
      lo = 2 * Math.min(leave!, join!) + 1;
      hi = 2 * Math.max(leave!, join!) - 1;
    }
    let track: Track;
    if (attach && (attach.lane === 0 || free(attach.lane, lo, hi))) {
      track = attach;
      if (run.kind === "head") track.top = run.keys[0]!;
      else track.bottom = run.keys.at(-1)!;
      if (track.lane > 0) pushTo(occupied, track.lane, [lo, hi]);
    } else {
      track = { lane: claim(1, lo, hi), top: run.keys[0]!, bottom: run.keys.at(-1)! };
    }
    for (const k of run.keys) {
      laneOf.set(k, track.lane);
      trackOf.set(k, track);
    }
  }
  return { laneOf, claim };
}
