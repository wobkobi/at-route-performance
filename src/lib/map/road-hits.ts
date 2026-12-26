// src/lib/map/road-hits.ts
// Which routes run along the road under a tap on the live map. Routes on one road
// are drawn in lanes side by side, and a few sit slightly off the rest, so measuring
// each line against the tap alone finds only the lanes nearest the finger.

/** A point in screen pixels. */
interface Pixel {
  x: number;
  y: number;
}

/** One drawn stretch of a route. */
export interface RoadStretch {
  slug: string;
  /** Lanes from the road's centre, either side (see shared-roads.ts). */
  slot: number;
  /** The stretch as drawn, already in its lane. */
  points: readonly Pixel[];
}

/** How far a tap reaches, in pixels at the map's zoom. */
export interface TapReach {
  /** Farthest the tapped line itself may be. */
  tap: number;
  /** Distance between neighbouring lanes. */
  lane: number;
  /** How far off the rest a route may be drawn and still be on the same road. */
  drift: number;
}

/** Two lines run along one road when within 25 degrees, whichever way each travels. */
const ALONG_COS = Math.cos((25 * Math.PI) / 180);

/** A stretch's nearest point to the tap: how far, and the line's direction there. */
interface Nearest {
  distance: number;
  ux: number;
  uy: number;
}

/**
 * Every pass of a stretch near the tap, as its distance and direction there.
 * @param points - The stretch's points.
 * @param at - The tap.
 * @param within - Farthest a pass may be.
 * @returns One entry per segment within reach.
 */
function passes(points: readonly Pixel[], at: Pixel, within: number): Nearest[] {
  const out: Nearest[] = [];
  for (const [i, b] of points.entries()) {
    const a = points[i - 1];
    if (!a) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len === 0) continue;
    // The segment's nearest point to the tap, clamped to its two ends.
    const t = Math.min(1, Math.max(0, ((at.x - a.x) * dx + (at.y - a.y) * dy) / (len * len)));
    const distance = Math.hypot(a.x + dx * t - at.x, a.y + dy * t - at.y);
    if (distance <= within) out.push({ distance, ux: dx / len, uy: dy / len });
  }
  return out;
}

/**
 * Every route on the road under a tap, nearest first: those the tap itself
 * reaches, and those running alongside the nearest of them, however many lanes
 * away. A route merely crossing the road counts only when the tap reaches it.
 * @param stretches - The drawn stretches near the tap.
 * @param at - The tap.
 * @param reach - How far to look.
 * @returns Route slugs, nearest first; empty when the tap reaches no line.
 */
export function roadHits(stretches: readonly RoadStretch[], at: Pixel, reach: TapReach): string[] {
  let road: (Nearest & { slot: number }) | null = null;
  const found: { slug: string; slot: number; near: Nearest[] }[] = [];
  const widest = Math.max(0, ...stretches.map((s) => Math.abs(s.slot)));
  const far = reach.tap + reach.drift + reach.lane * widest * 2;
  for (const s of stretches) {
    const near = passes(s.points, at, far);
    if (near.length === 0) continue;
    found.push({ slug: s.slug, slot: s.slot, near });
    for (const n of near) {
      if (n.distance <= reach.tap && (!road || n.distance < road.distance)) {
        road = { ...n, slot: s.slot };
      }
    }
  }
  if (!road) return [];
  const { ux, uy, slot } = road;
  const best = new Map<string, number>();
  for (const f of found) {
    // The two lanes may lie on opposite sides of the road's centre.
    const beside = reach.tap + reach.drift + reach.lane * (Math.abs(slot) + Math.abs(f.slot));
    for (const n of f.near) {
      const along = Math.abs(n.ux * ux + n.uy * uy) >= ALONG_COS;
      if (n.distance > (along ? beside : reach.tap)) continue;
      if (n.distance < (best.get(f.slug) ?? Infinity)) best.set(f.slug, n.distance);
    }
  }
  return [...best].sort((a, b) => a[1] - b[1]).map(([slug]) => slug);
}
