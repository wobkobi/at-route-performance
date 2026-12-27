// src/lib/strip/types.ts
// The strip map's sizes and types. Plain JSON throughout (no Map or Set), since the diagram is
// partly a client component.

import type { StripMarks } from "@/lib/strip/marks";
import type { VersionVariant } from "@/lib/strip/stop-split";
import type { RouteVariant } from "@/types/api";

/** Height of one stop's row (px). */
export const STRIP_ROW = 32;
/**
 * Gap between neighbouring tracks (px). A step from one track to the next is drawn at 45 degrees,
 * so it takes this much height too, which has to stay under {@link STRIP_ROW}.
 */
export const STRIP_LANE = 24;
/** How far a loop's line runs on past its last stop before it turns back (px). */
export const LOOP_STUB = 6;
/**
 * How far a strand going round a closed stop or a detour runs out from the line (px): its 4px
 * stroke clears a stop's ring, and on the right it stays clear of a track a lane over.
 */
export const BYPASS_OFF = 14;
/** A version carrying less than this share of the route's runs is minor: listed, with no chip. */
export const MINOR_SHARE = 0.05;

/** Which way a direction reads on the strip: down the page (the first figure column) or up it. */
export type StripSide = "down" | "up";

/** What the strip is built from: a route view's directions, stop names and positions. */
export interface StripInput {
  directions: Record<number, { variants: RouteVariant[] }>;
  /** Canonical stop id > name. */
  names: ReadonlyMap<string, string>;
  /** Canonical stop id > `[lat, lon]`. */
  coords: ReadonlyMap<string, readonly [number, number]>;
}

/** One stop on the strip, in order down the page. */
export interface StripRow {
  /** The first stop id merged into the row, or `<id>~end` for the last stop of a circuit. */
  key: string;
  /** Every canonical stop id merged into the row: usually one per side of the road. */
  stopIds: string[];
  name: string;
  /** The track the stop sits on: 0 is the straight line, 1 and up sit to its right. */
  lane: number;
  /** Whether a run reading down the page stops here. */
  down: boolean;
  /** Whether a run reading up the page stops here. */
  up: boolean;
  /** Where a version starts or ends, or a track ends: a bigger ring and a bold name. */
  terminus: boolean;
  /** For the last stop of a circuit, the key of the first row, which it repeats; else null. */
  repeats: string | null;
  /** The furthest-out lane any line reaches beside this row, so its name clears the drawing. */
  reach: number;
}

/** A variant as a version carries it: enough to place a run on it, without its stop list. */
export interface StripVariant extends VersionVariant {
  tripCount: number;
}

/** A version: the runs that share a start and an end, in both directions. */
export interface StripVersion {
  /** Stable within the route's schedule, built from the names of its ends. */
  key: string;
  /** Where it starts and ends, read in its first direction: "Coyle Park" to "Glen Innes Station". */
  from: string;
  to: string;
  /**
   * Where its runs reading down the page end, and those reading up it, or null when it has none
   * that way or they end in different places. Not always `to` and `from`: OUT runs St Lukes to
   * Westfield Newmarket, and back from Mahuru Street.
   */
  downTo: string | null;
  upTo: string | null;
  /** Which way round its runs go each way, from their headsigns, for a circuit run both ways. */
  downWay: string | null;
  upWay: string | null;
  tripCount: number;
  /** Under {@link MINOR_SHARE} of the route's runs: listed under the diagram, with no chip. */
  minor: boolean;
  variants: StripVariant[];
  /** Rows its runs stop at reading down the page, and reading up it. */
  downRows: number[];
  upRows: number[];
  /** Rows its line runs through without stopping, drawn as an open ring when it is picked. */
  passes: number[];
}

/** A stretch of line between two rows, and the versions that run along it. */
export interface StripEdge {
  /** The upper row. */
  from: number;
  /** The lower row. */
  to: number;
  versions: string[];
  /**
   * For a loop's way back, from its last stop (`to`) up to the stop it loops back to (`from`): the
   * lane it returns on. Null for an ordinary stretch.
   */
  loopLane: number | null;
}

/** A route laid out as one strip. */
export interface RouteStrip {
  rows: StripRow[];
  /** The route's versions: every other one after the ones with chips, top of the strip first. */
  versions: StripVersion[];
  edges: StripEdge[];
  /** The version on the straight line, or null for an empty strip. */
  trunk: string | null;
  /** Direction ids read down the page (the first figure column) and up it (the second). */
  down: number[];
  up: number[];
  /** Where every chip-worthy run reading each way ends, or null when they end in different places. */
  downTo: string | null;
  upTo: string | null;
  /** Which way round every chip-worthy run reading each way goes: "Clockwise", or null. */
  downWay: string | null;
  upWay: string | null;
  /** How many lanes the strip uses: 1 for a plain line. */
  lanes: number;
}

/**
 * What a piece of line shows beyond the timetabled road (rule 29): `closed` is a strand round a
 * stop closed that way; `detour` and `suspect` are strands round stops a detour skipped, on enough
 * runs to count or on one or two; `stub` is the line where no run went; `announced` is the stretch
 * an announced detour names, over the line.
 */
export type SegmentMark = "closed" | "detour" | "suspect" | "stub" | "announced";

/** One piece of line in the strip's own frame: x from the lane, y from the row. */
export interface StripSegment {
  /** A straight line from (x1, y1) to (x2, y2), y1 < y2, or a half circle turning a loop back. */
  kind: "line" | "arc";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** An arc's radius and SVG sweep flag, for a half circle drawn from (x1, y1) to (x2, y2). */
  arc?: { r: number; sweep: 0 | 1 };
  versions: string[];
  /** What it shows beyond the timetabled road; absent on the line itself. */
  mark?: SegmentMark;
}

/** One drawable piece of a column's line: an SVG path and the versions that run along it. */
export interface StripPiece {
  d: string;
  versions: string[];
  /** Where the path starts and ends, in the column's frame. */
  from: [number, number];
  to: [number, number];
  mark?: SegmentMark;
}

/** The day's closures and detours as the geometry draws them, from `stripMarks`. */
export type StripOverlay = Pick<StripMarks, "bypasses" | "stubs" | "announced">;

/** One column of a laid-out strip, in its own frame. */
export interface StripColumn {
  /** Each row's ring centre. */
  rows: Array<{ index: number; x: number; y: number }>;
  pieces: StripPiece[];
  /** The lowest point any line or ring centre reaches. */
  bottom: number;
}

/** Where a column's drawing sits in its frame. */
export interface StripDims {
  /** The first row's ring centre, down from the column's top (px). */
  top: number;
  /** The straight line's x, in from the column's left (px). */
  left: number;
  /** How far the line runs on past a column break, above or below (px). */
  tail: number;
}
