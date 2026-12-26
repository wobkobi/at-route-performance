// src/lib/map/line-arrows.ts
// Where to put the direction arrows along a drawn line. Worked in screen pixels
// rather than metres or point counts, so the arrows sit the same distance
// apart at every zoom: a point count bunches them wherever the shape is
// detailed (roundabouts, the CBD grid) and strands them on a straight motorway.

/** A point in screen pixels, y growing downwards as on the map. */
export interface PixelPoint {
  x: number;
  y: number;
}

/** One arrow: where it sits and which way it points. */
export interface ArrowPlacement extends PixelPoint {
  /** Degrees clockwise from screen up, the rotation a north-up glyph needs. */
  angle: number;
  /** The road here is drawn in both directions, so the marker points both ways. */
  twoWay?: boolean;
}

/**
 * Arrows every `spacing` pixels along a line, the first `offset` pixels in. An
 * arrow landing within `clearance` pixels of a point in `avoid` (a stop
 * circle) slides forward along the line until it is clear, or is dropped if it
 * would slide past the next arrow's spot, so no arrow ever sits on a stop.
 * @param line - The line's vertices in screen pixels, in travel order.
 * @param spacing - Pixels between arrows.
 * @param offset - Pixels from the start to the first arrow; staggering this per
 *   line keeps two directions drawn down one road from stacking their arrows.
 * @param avoid - Points to keep arrows off.
 * @param clearance - Minimum pixels between an arrow and any point in `avoid`.
 * @returns The arrows, in travel order.
 */
export function arrowPlacements(
  line: readonly PixelPoint[],
  spacing: number,
  offset: number,
  avoid: readonly PixelPoint[] = [],
  clearance = 0,
): ArrowPlacement[] {
  const out: ArrowPlacement[] = [];
  if (line.length < 2 || spacing <= 0) return out;
  /**
   * Whether a spot is too close to a stop for an arrow.
   * @param p - The candidate spot.
   * @returns True when some avoided point is inside the clearance.
   */
  const blocked = (p: PixelPoint): boolean =>
    avoid.some((a) => Math.hypot(a.x - p.x, a.y - p.y) < clearance);
  // Clear spots are searched in steps this small; a stop circle is ~12px across.
  const step = Math.max(2, clearance / 3);

  let target = offset;
  let limit = offset + spacing;
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!;
    const b = line[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len === 0) continue;
    while (target <= walked + len) {
      const t = (target - walked) / len;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (!blocked(p)) {
        // atan2(dx, -dy): 0 when the segment heads up the screen, 90 heading right.
        out.push({ ...p, angle: (Math.atan2(b.x - a.x, a.y - b.y) * 180) / Math.PI });
        target = limit;
        limit += spacing;
      } else if (target + step < limit) {
        target += step;
      } else {
        target = limit;
        limit += spacing;
      }
    }
    walked += len;
  }
  return out;
}

/**
 * Degrees between two headings, whichever way round is shorter.
 * @param a - One heading.
 * @param b - The other heading.
 * @returns 0 (the same way) to 180 (opposite).
 */
function turnBetween(a: number, b: number): number {
  return Math.abs(((((a - b) % 360) + 540) % 360) - 180);
}

/** Headings at least this many degrees apart are one road's two directions. */
const OPPOSED_DEG = 135;

/**
 * Mark each arrow whose road is also drawn the other way. The lines are tested
 * rather than the other arrows: arrows near each other may sit on two parallel
 * one-way streets, while an opposed line under the arrow is the same road.
 * @param arrows - The arrows to test.
 * @param lines - Every drawn line in screen pixels, in travel order.
 * @param tolerance - Pixels an opposed line may sit from the arrow.
 * @returns The arrows, with `twoWay` set on those that point both ways.
 */
export function markTwoWay(
  arrows: readonly ArrowPlacement[],
  lines: readonly (readonly PixelPoint[])[],
  tolerance: number,
): ArrowPlacement[] {
  /**
   * Whether a segment runs against an arrow, within the tolerance of it.
   * @param p - The arrow.
   * @param a - The segment's start.
   * @param b - The segment's end.
   * @returns True when the segment is near and opposed.
   */
  const opposes = (p: ArrowPlacement, a: PixelPoint, b: PixelPoint): boolean => {
    // Bounding box first: nearly every segment is nowhere near the arrow.
    if (Math.min(a.x, b.x) - p.x > tolerance || p.x - Math.max(a.x, b.x) > tolerance) return false;
    if (Math.min(a.y, b.y) - p.y > tolerance || p.y - Math.max(a.y, b.y) > tolerance) return false;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return false;
    if (turnBetween((Math.atan2(dx, -dy) * 180) / Math.PI, p.angle) < OPPOSED_DEG) return false;
    // The segment's nearest point to the arrow, clamped to its two ends.
    const t = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y) <= tolerance;
  };
  return arrows.map((p) => {
    const twoWay = lines.some((line) =>
      line.some((b, i) => {
        const a = line[i - 1];
        return a !== undefined && opposes(p, a, b);
      }),
    );
    return twoWay ? { ...p, twoWay } : p;
  });
}

/**
 * Drop an arrow that another, already kept, points the same way near. A route
 * map draws every shape variant, and variants share most of their road, so
 * without this a shared stretch carries one set of arrows per variant. Arrows
 * pointing opposite ways are both kept, unless {@link markTwoWay} marked both:
 * one two-way marker already says what the pair would.
 * @param arrows - Arrows in priority order; earlier ones win.
 * @param radius - Pixels within which a same-way arrow counts as a repeat.
 * @param maxAngle - Degrees apart two headings may be and still be the same way.
 * @returns The arrows kept, in their original order.
 */
export function dropRepeatArrows(
  arrows: readonly ArrowPlacement[],
  radius: number,
  maxAngle = 45,
): ArrowPlacement[] {
  const kept: ArrowPlacement[] = [];
  for (const a of arrows) {
    const repeat = kept.some((k) => {
      const turn = turnBetween(a.angle, k.angle);
      // A two-way marker reads the same turned end for end.
      const apart = a.twoWay && k.twoWay ? Math.min(turn, 180 - turn) : turn;
      return apart <= maxAngle && Math.hypot(a.x - k.x, a.y - k.y) < radius;
    });
    if (!repeat) kept.push(a);
  }
  return kept;
}
