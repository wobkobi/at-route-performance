// src/lib/strip/geometry.ts
// The strip's drawn line. Every piece is drawn exactly once, carries the versions that run along
// it, and meets its neighbours exactly.

import { pushTo } from "@/lib/collections";
import type { StripBypass, StripSpan } from "@/lib/strip/marks";
import { maxBy } from "@/lib/strip/order";
import {
  BYPASS_OFF,
  LOOP_STUB,
  STRIP_LANE,
  STRIP_ROW,
  type RouteStrip,
  type StripColumn,
  type StripDims,
  type StripEdge,
  type StripOverlay,
  type StripPiece,
  type StripRow,
  type StripSegment,
} from "@/lib/strip/types";

/**
 * The raw segments of one stretch, before overlapping ones are merged: a vertical in the same lane;
 * a vertical then 45 degrees into a lower row, or 45 degrees out of a higher row then a vertical. A
 * loop's way back runs on past its last stop by {@link LOOP_STUB}, a half circle out to the loop's
 * lane, up to just below the stop it returns to, then 45 degrees into it. A step too short for 45
 * degrees goes straight across.
 * @param e - The stretch.
 * @param rows - The rows.
 * @returns The segments, each carrying the stretch's versions.
 */
function edgeSegments(e: StripEdge, rows: readonly StripRow[]): StripSegment[] {
  const xa = rows[e.from]!.lane * STRIP_LANE;
  const ya = e.from * STRIP_ROW;
  const xb = rows[e.to]!.lane * STRIP_LANE;
  const yb = e.to * STRIP_ROW;
  /**
   * A straight segment, dropped when it has no length.
   * @param x1 - Start x.
   * @param y1 - Start y.
   * @param x2 - End x.
   * @param y2 - End y.
   * @returns The segment, or none.
   */
  const line = (x1: number, y1: number, x2: number, y2: number): StripSegment[] =>
    y1 === y2 && x1 === x2 ? [] : [{ kind: "line", x1, y1, x2, y2, versions: e.versions }];

  if (e.loopLane !== null) {
    const xr = e.loopLane * STRIP_LANE;
    const turn = yb + LOOP_STUB;
    const back = ya + (xr - xa);
    return [
      ...line(xb, yb, xb, turn),
      {
        kind: "arc",
        x1: xb,
        y1: turn,
        x2: xr,
        y2: turn,
        arc: { r: (xr - xb) / 2, sweep: 0 },
        versions: e.versions,
      },
      ...line(xr, back, xr, turn),
      ...line(xr, back, xa, ya),
    ];
  }
  if (xa === xb) return line(xa, ya, xb, yb);
  const step = Math.abs(xa - xb);
  if (yb - ya < step) return line(xa, ya, xb, yb);
  return xa > xb
    ? [...line(xa, ya, xa, yb - step), ...line(xa, yb - step, xb, yb)]
    : [...line(xa, ya, xb, ya + step), ...line(xb, ya + step, xb, yb)];
}

/**
 * The line a straight segment lies on, so collinear segments can be merged: verticals by x, 45
 * degree diagonals by their intercept, anything else by its own ends.
 * @param s - The segment.
 * @returns A key shared by every segment on the same line.
 */
function lineKey(s: StripSegment): string {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  if (dx === 0) return `v${s.x1}`;
  if (dx === dy) return `p${s.x1 - s.y1}`;
  if (dx === -dy) return `n${s.x1 + s.y1}`;
  return `s${s.x1},${s.y1},${s.x2},${s.y2}`;
}

/**
 * Merge overlapping segments so each stretch of line is drawn once. Segments on one line are cut
 * at every end, each piece takes the union of the versions over it, and neighbours carrying the
 * same versions join up again. Identical arcs merge the same way. Segments with different marks
 * never merge: a strand stepping back in can lie along a track's join, and stays its own piece.
 * @param raw - Segments per stretch, each with that stretch's versions.
 * @param rank - Each version's place in the strip's list, to keep version lists in one order.
 * @returns Segments that never overlap, top first.
 */
function unionSegments(
  raw: readonly StripSegment[],
  rank: ReadonlyMap<string, number>,
): StripSegment[] {
  /**
   * Versions in the strip's order, once each.
   * @param vs - Version keys.
   * @returns The sorted keys.
   */
  const sorted = (vs: Iterable<string>): string[] =>
    [...new Set(vs)].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  const lines = new Map<string, StripSegment[]>();
  const arcs = new Map<string, StripSegment>();
  for (const s of raw) {
    if (s.kind === "arc") {
      const key = `${s.x1},${s.y1},${s.x2},${s.y2},${s.arc?.r},${s.arc?.sweep}`;
      const had = arcs.get(key);
      arcs.set(key, had ? { ...had, versions: sorted([...had.versions, ...s.versions]) } : s);
      continue;
    }
    // Every straight segment runs downward: y1 < y2.
    const down = s.y1 < s.y2 ? s : { ...s, x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1 };
    const key = `${down.mark ?? ""}:${lineKey(down)}`;
    pushTo(lines, key, down);
  }

  const out: StripSegment[] = [...arcs.values()];
  for (const segs of lines.values()) {
    const ref = segs[0]!;
    const mark = ref.mark ? { mark: ref.mark } : {};
    /**
     * The line's x at a height.
     * @param y - The height.
     * @returns The x.
     */
    const xAt = (y: number): number =>
      ref.x1 + ((y - ref.y1) * (ref.x2 - ref.x1)) / (ref.y2 - ref.y1);
    const cuts = [...new Set(segs.flatMap((s) => [s.y1, s.y2]))].sort((a, b) => a - b);
    let open: StripSegment | null = null;
    for (let k = 1; k < cuts.length; k++) {
      const p = cuts[k - 1]!;
      const q = cuts[k]!;
      const vs = sorted(segs.filter((s) => s.y1 <= p && s.y2 >= q).flatMap((s) => s.versions));
      if (open && open.y2 === p && vs.length > 0 && open.versions.join("|") === vs.join("|")) {
        open.y2 = q;
        open.x2 = xAt(q);
        continue;
      }
      if (open) out.push(open);
      open =
        vs.length > 0
          ? { kind: "line", x1: xAt(p), y1: p, x2: xAt(q), y2: q, versions: vs, ...mark }
          : null;
    }
    if (open) out.push(open);
  }
  return out.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1 || a.y2 - b.y2 || a.x2 - b.x2);
}

/**
 * The versions whose line runs along a stretch of one lane, for a strand or an overlay there to
 * dim with. Every version when none does, so a mark is never left carrying nothing.
 * @param strip - The strip.
 * @param span - The stretch.
 * @returns The version keys.
 */
function versionsAlong(
  strip: Pick<RouteStrip, "rows" | "edges" | "versions">,
  span: StripSpan,
): string[] {
  const vs = strip.edges
    .filter(
      (e) =>
        e.loopLane === null &&
        strip.rows[e.from]!.lane === span.lane &&
        strip.rows[e.to]!.lane === span.lane &&
        Math.min(e.to, span.bottom) > Math.max(e.from, span.top),
    )
    .flatMap((e) => e.versions);
  return vs.length > 0 ? [...new Set(vs)] : strip.versions.map((v) => v.key);
}

/**
 * The stretch of line a strand leaves: from the row it steps off at to the row it rejoins, or half
 * a row past the rows it goes round where it has no such row.
 * @param b - The strand.
 * @returns Its span, in row units.
 */
export function bypassSpan(b: StripBypass): StripSpan {
  return { lane: b.lane, top: b.above ?? b.lo - 0.5, bottom: b.below ?? b.hi + 0.5 };
}

/**
 * A strand going round rows one direction doesn't stop at (rules 21 and 27): 45 degrees out of the
 * row above to {@link BYPASS_OFF} on that direction's side (left for the first column, right for
 * the second), straight down past the rows, and 45 degrees back into the row below. With no row
 * to leave or rejoin at, it starts or ends half a row past the rows it goes round.
 * @param b - The strand.
 * @param versions - The versions whose line it leaves.
 * @returns Its segments.
 */
function bypassSegments(b: StripBypass, versions: string[]): StripSegment[] {
  const xl = b.lane * STRIP_LANE;
  const xs = xl + (b.side === "down" ? -BYPASS_OFF : BYPASS_OFF);
  const top = b.above != null ? b.above * STRIP_ROW + BYPASS_OFF : (b.lo - 0.5) * STRIP_ROW;
  const bottom = b.below != null ? b.below * STRIP_ROW - BYPASS_OFF : (b.hi + 0.5) * STRIP_ROW;
  const mark = b.kind;
  return [
    ...(b.above != null
      ? [
          {
            kind: "line" as const,
            x1: xl,
            y1: b.above * STRIP_ROW,
            x2: xs,
            y2: top,
            versions,
            mark,
          },
        ]
      : []),
    { kind: "line", x1: xs, y1: top, x2: xs, y2: bottom, versions, mark },
    ...(b.below != null
      ? [
          {
            kind: "line" as const,
            x1: xs,
            y1: bottom,
            x2: xl,
            y2: b.below * STRIP_ROW,
            versions,
            mark,
          },
        ]
      : []),
  ];
}

/**
 * Mark the stretches of the line no run used as stubs: each straight piece crossing one is cut
 * there, and the middle carries the stub mark instead of being drawn twice.
 * @param segs - The line, merged.
 * @param stubs - The stretches.
 * @returns The line with the stubs cut in.
 */
function cutStubs(segs: StripSegment[], stubs: readonly StripSpan[]): StripSegment[] {
  let out = segs;
  for (const s of stubs) {
    const x = s.lane * STRIP_LANE;
    const top = s.top * STRIP_ROW;
    const bottom = s.bottom * STRIP_ROW;
    out = out.flatMap((g): StripSegment[] => {
      if (g.kind !== "line" || g.mark || g.x1 !== x || g.x2 !== x) return [g];
      const lo = Math.max(g.y1, top);
      const hi = Math.min(g.y2, bottom);
      if (hi <= lo) return [g];
      return [
        ...(g.y1 < lo ? [{ ...g, y2: lo }] : []),
        { ...g, y1: lo, y2: hi, mark: "stub" },
        ...(hi < g.y2 ? [{ ...g, y1: hi }] : []),
      ];
    });
  }
  return out;
}

/**
 * The strip's line as segments in its own frame (x = lane * {@link STRIP_LANE}, y = row *
 * {@link STRIP_ROW}), every stretch of line exactly once, each knowing the versions along it. With
 * the day's closures and detours, the stretches no run used are cut in as stubs, and the strands
 * round them and the announced stretches are added, merged the same way among themselves.
 * @param strip - The strip.
 * @param overlay - The day's closures and detours, or null for the line alone.
 * @returns The segments, top first.
 */
export function stripSegments(
  strip: Pick<RouteStrip, "rows" | "edges" | "versions">,
  overlay: StripOverlay | null = null,
): StripSegment[] {
  const rank = new Map(strip.versions.map((v, i) => [v.key, i]));
  const line = unionSegments(
    strip.edges.flatMap((e) => edgeSegments(e, strip.rows)),
    rank,
  );
  if (!overlay) return line;
  const marks = unionSegments(
    [
      ...overlay.bypasses.flatMap((b) => bypassSegments(b, versionsAlong(strip, bypassSpan(b)))),
      ...overlay.announced.map((s): StripSegment => ({
        kind: "line",
        x1: s.lane * STRIP_LANE,
        y1: s.top * STRIP_ROW,
        x2: s.lane * STRIP_LANE,
        y2: s.bottom * STRIP_ROW,
        versions: versionsAlong(strip, s),
        mark: "announced",
      })),
    ],
    rank,
  );
  return [...cutStubs(line, overlay.stubs), ...marks].sort(
    (a, b) => a.y1 - b.y1 || a.x1 - b.x1 || a.y2 - b.y2 || a.x2 - b.x2,
  );
}

/**
 * The lowest point a segment reaches.
 * @param s - The segment.
 * @returns Its greatest y.
 */
function segBottom(s: StripSegment): number {
  return s.kind === "arc" ? s.y1 + (s.arc?.r ?? 0) : Math.max(s.y1, s.y2);
}

/**
 * The furthest-out lane any line reaches within half a row of each row's ring, so a name can
 * start clear of it: a loop's way back beside the stops round the loop, a track beside the trunk.
 * @param rows - The rows, lanes set.
 * @param segs - The strip's segments.
 * @returns Each row's reach.
 */
export function rowReach(rows: readonly StripRow[], segs: readonly StripSegment[]): number[] {
  return rows.map((row, i) => {
    const lo = i * STRIP_ROW - STRIP_ROW / 2;
    const hi = i * STRIP_ROW + STRIP_ROW / 2;
    let x = row.lane * STRIP_LANE;
    for (const s of segs) {
      if (Math.min(s.y1, s.y2) > hi || segBottom(s) < lo) continue;
      if (s.kind === "arc") {
        x = Math.max(x, s.x1, s.x2);
        continue;
      }
      const top = Math.max(lo, s.y1);
      const bottom = Math.min(hi, s.y2);
      /**
       * The segment's x at a height.
       * @param y - The height.
       * @returns The x.
       */
      const xAt = (y: number): number =>
        s.y2 === s.y1 ? Math.max(s.x1, s.x2) : s.x1 + ((y - s.y1) * (s.x2 - s.x1)) / (s.y2 - s.y1);
      x = Math.max(x, xAt(top), xAt(bottom));
    }
    return Math.floor(x / STRIP_LANE + 1e-9);
  });
}

/**
 * Where to break a strip into columns (rule 5). A break is allowed only between rows where the
 * straight line is all that crosses: never inside a track, a join, a loop, or a span the caller
 * rules out (a closed run's bypass). Each break goes at the allowed boundary nearest an even
 * share of the rows, the later one on a tie, so the first column is the longer.
 * @param strip - The strip.
 * @param cols - How many columns.
 * @param noBreak - Row spans `[lo, hi]` no break may fall inside.
 * @returns Break rows: each is the first row of a new column. Fewer than `cols - 1` when there is
 *   no room.
 */
export function pickBreaks(
  strip: RouteStrip,
  cols: number,
  noBreak: ReadonlyArray<readonly [number, number]> = [],
): number[] {
  const n = strip.rows.length;
  if (cols < 2 || n < 2) return [];
  const segs = stripSegments(strip);
  const allowed: number[] = [];
  for (let b = 1; b < n; b++) {
    if (noBreak.some(([lo, hi]) => lo < b && b <= hi)) continue;
    const lo = (b - 1) * STRIP_ROW;
    const hi = b * STRIP_ROW;
    const clear = segs.every(
      (s) =>
        segBottom(s) <= lo ||
        Math.min(s.y1, s.y2) >= hi ||
        (s.kind === "line" && s.x1 === 0 && s.x2 === 0),
    );
    if (clear) allowed.push(b);
  }
  const breaks: number[] = [];
  for (let c = 1; c < cols; c++) {
    const target = Math.ceil((n * c) / cols);
    const prev = breaks.at(-1) ?? 0;
    const best = maxBy(
      allowed.filter((b) => b > prev),
      (b) => -Math.abs(b - target) * 2 + (b >= target ? 1 : 0),
    );
    if (best !== undefined) breaks.push(best);
  }
  return breaks;
}

/**
 * A number as SVG path text: at most two decimals.
 * @param n - The number.
 * @returns The text.
 */
function num(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/**
 * Join segments into drawable paths: each path runs on through every point where exactly two
 * segments meet and both carry the same versions, so a track and its 45 degree join are one path.
 * @param segs - One column's segments, in its frame.
 * @returns The paths, top first.
 */
function chainPieces(segs: readonly StripSegment[]): StripPiece[] {
  /**
   * A point as a key, rounded as the path prints it, so ends that meet on paper match.
   * @param x - The x.
   * @param y - The y.
   * @returns The key.
   */
  const pointKey = (x: number, y: number): string => `${num(x)},${num(y)}`;
  /**
   * A segment's start (0) or end (1).
   * @param i - The segment.
   * @param end - Which end.
   * @returns `[x, y]`.
   */
  const at = (i: number, end: 0 | 1): [number, number] => {
    const s = segs[i]!;
    return end === 0 ? [s.x1, s.y1] : [s.x2, s.y2];
  };
  const ends = new Map<string, Array<{ seg: number; end: 0 | 1 }>>();
  segs.forEach((_, i) => {
    for (const end of [0, 1] as const) {
      const k = pointKey(...at(i, end));
      pushTo(ends, k, { seg: i, end });
    }
  });
  /**
   * A segment's versions as one comparable string.
   * @param i - The segment.
   * @returns The key.
   */
  const setOf = (i: number): string => `${segs[i]!.mark ?? ""}:${segs[i]!.versions.join("|")}`;
  /**
   * The segment a path runs on into from one end of another, if it can.
   * @param i - The segment.
   * @param end - The end it leaves by.
   * @returns The next segment and the end it is entered by, or null.
   */
  const partner = (i: number, end: 0 | 1): { seg: number; end: 0 | 1 } | null => {
    const list = ends.get(pointKey(...at(i, end))) ?? [];
    if (list.length !== 2) return null;
    const o = list[0]!.seg === i && list[0]!.end === end ? list[1]! : list[0]!;
    return setOf(o.seg) === setOf(i) ? o : null;
  };

  const used = new Array<boolean>(segs.length).fill(false);
  const pieces: StripPiece[] = [];
  /**
   * Draw a path from one end of a segment, running on while it can.
   * @param start - The first segment.
   * @param inEnd - The end the path starts at.
   */
  const walk = (start: number, inEnd: 0 | 1): void => {
    const from = at(start, inEnd);
    let d = `M ${num(from[0])} ${num(from[1])}`;
    let s = start;
    let enter = inEnd;
    let to = from;
    for (;;) {
      used[s] = true;
      const seg = segs[s]!;
      const out: 0 | 1 = enter === 0 ? 1 : 0;
      to = at(s, out);
      if (seg.kind === "arc" && seg.arc) {
        const sweep = enter === 0 ? seg.arc.sweep : 1 - seg.arc.sweep;
        d += ` A ${num(seg.arc.r)} ${num(seg.arc.r)} 0 0 ${sweep} ${num(to[0])} ${num(to[1])}`;
      } else {
        d += ` L ${num(to[0])} ${num(to[1])}`;
      }
      const next = partner(s, out);
      if (!next || used[next.seg]) break;
      s = next.seg;
      enter = next.end;
    }
    const mark = segs[start]!.mark;
    pieces.push({ d, versions: [...segs[start]!.versions], from, to, ...(mark ? { mark } : {}) });
  };

  const starts = segs
    .flatMap((_, i) =>
      ([0, 1] as const).filter((end) => !partner(i, end)).map((end) => ({ i, end })),
    )
    .sort((a, b) => {
      const [ax, ay] = at(a.i, a.end);
      const [bx, by] = at(b.i, b.end);
      return ay - by || ax - bx;
    });
  for (const { i, end } of starts) if (!used[i]) walk(i, end);
  // Whatever is left closes on itself.
  segs.forEach((_, i) => {
    if (!used[i]) walk(i, 0);
  });
  return pieces;
}

/**
 * Lay a strip out in columns, each in its own frame: its rows' ring centres, and its line as SVG
 * paths with the versions each carries. A stretch of straight line crossing a break becomes a tail
 * at the foot of one column and a tail at the head of the next. A strand round a closure never
 * crosses a break, since the breaks are picked clear of them.
 * @param strip - The strip.
 * @param breaks - The first row of each column after the first, as {@link pickBreaks} gives.
 * @param dims - Where the drawing sits in each column.
 * @param overlay - The day's closures and detours, or null for the line alone.
 * @returns The columns.
 */
export function layoutStrip(
  strip: RouteStrip,
  breaks: readonly number[],
  dims: StripDims,
  overlay: StripOverlay | null = null,
): StripColumn[] {
  const n = strip.rows.length;
  if (n === 0) return [];
  const bounds = [
    0,
    ...[...new Set(breaks)].filter((b) => b > 0 && b < n).sort((a, b) => a - b),
    n,
  ];
  const segs = stripSegments(strip, overlay);
  /**
   * A row's ring height in the strip's frame.
   * @param r - The row.
   * @returns The y.
   */
  const y = (r: number): number => r * STRIP_ROW;
  const columns: StripColumn[] = [];
  for (let c = 0; c + 1 < bounds.length; c++) {
    const r0 = bounds[c]!;
    const r1 = bounds[c + 1]!;
    const bandTop = c === 0 ? -Infinity : (y(r0 - 1) + y(r0)) / 2;
    const bandBot = r1 === n ? Infinity : (y(r1 - 1) + y(r1)) / 2;
    const dx = dims.left;
    const dy = dims.top - y(r0);
    const local: StripSegment[] = [];
    for (const s of segs) {
      const vertical = s.kind === "line" && s.x1 === s.x2;
      if (vertical) {
        let lo = Math.max(s.y1, bandTop);
        let hi = Math.min(s.y2, bandBot);
        if (lo >= hi) continue;
        if (s.y1 < bandTop) lo = Math.max(s.y1, y(r0) - dims.tail);
        if (s.y2 > bandBot) hi = Math.min(s.y2, y(r1 - 1) + dims.tail);
        local.push({ ...s, x1: s.x1 + dx, x2: s.x2 + dx, y1: lo + dy, y2: hi + dy });
        continue;
      }
      const mid = s.kind === "arc" ? s.y1 : (s.y1 + s.y2) / 2;
      if (mid < bandTop || mid >= bandBot) continue;
      local.push({ ...s, x1: s.x1 + dx, x2: s.x2 + dx, y1: s.y1 + dy, y2: s.y2 + dy });
    }
    const rows = strip.rows.slice(r0, r1).map((row, i) => ({
      index: r0 + i,
      x: dims.left + row.lane * STRIP_LANE,
      y: dims.top + i * STRIP_ROW,
    }));
    columns.push({
      rows,
      pieces: chainPieces(local),
      bottom: Math.max(...rows.map((r) => r.y), ...local.map(segBottom)),
    });
  }
  return columns;
}
