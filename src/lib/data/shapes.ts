// Reads the whole `Shape` collection a batch at a time.
import { prisma } from "@/lib/db";

/**
 * Shapes read per query. `points` is a Json column, which Prisma expands to many times its stored
 * size on the way through: all 1,300 shapes at once took over 110 MB for 6 MB of data, and batches
 * of this size under 30 MB in the same time.
 */
export const SHAPE_BATCH = 200;

/** A stored road path: `points` is unchecked JSON, `[lon, lat]` pairs when well formed. */
export interface StoredShape {
  id: string;
  points: unknown;
}

/**
 * Every stored shape, read in id order.
 * @returns The shapes.
 */
export async function readAllShapes(): Promise<StoredShape[]> {
  const shapes: StoredShape[] = [];
  for (;;) {
    const after = shapes.at(-1)?.id;
    const batch = await prisma.shape.findMany({
      ...(after === undefined ? {} : { where: { id: { gt: after } } }),
      orderBy: { id: "asc" },
      take: SHAPE_BATCH,
      select: { id: true, points: true },
    });
    shapes.push(...batch);
    if (batch.length < SHAPE_BATCH) return shapes;
  }
}
