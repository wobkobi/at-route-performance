// tests/lib/data/shapes.test.ts
// Tests that the batched read returns every shape once, whatever the count.
import { readAllShapes, SHAPE_BATCH } from "@/lib/data/shapes";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { shape: { findMany } } }));

/** The arguments the reader passes to Prisma. */
interface Query {
  where?: { id: { gt: string } };
  take: number;
}

/**
 * Serve a collection of the given size the way Mongo would, in id order.
 * @param count - Shapes stored.
 * @returns Their ids.
 */
function store(count: number): string[] {
  const ids = Array.from({ length: count }, (_, i) => `s${String(i).padStart(5, "0")}`);
  findMany.mockImplementation(({ where, take }: Query) =>
    Promise.resolve(
      ids
        .filter((id) => where === undefined || id > where.id.gt)
        .slice(0, take)
        .map((id) => ({ id, points: [] })),
    ),
  );
  return ids;
}

describe("readAllShapes", () => {
  beforeEach(() => {
    findMany.mockReset();
  });

  it.each([0, 1, SHAPE_BATCH - 1, SHAPE_BATCH, SHAPE_BATCH * 2, SHAPE_BATCH * 2 + 1])(
    "returns all %i shapes once, in order",
    async (count) => {
      const ids = store(count);
      expect((await readAllShapes()).map((s) => s.id)).toEqual(ids);
    },
  );
});
