// tests/lib/data/stop-search.test.ts
// The stop search's cache rule: a search that finds nothing answers empty without
// storing an entry, so unmatched text cannot fill the Data Cache.
import { searchStops } from "@/lib/data/stop-search";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findMany, stored } = vi.hoisted(() => ({
  findMany: vi.fn(),
  stored: new Map<string, unknown>(),
}));

vi.mock("@/lib/db", () => ({ prisma: { stop: { findMany } } }));
vi.mock("@/lib/mem-cache", () => ({
  /**
   * A Data Cache that stores what its read returns and nothing when it throws,
   * as Next's does.
   * @param fn - The read.
   * @param keyParts - The entry's key parts.
   * @returns The cached read.
   */
  unstable_cache:
    <T>(fn: () => Promise<T>, keyParts: string[]): (() => Promise<T>) =>
    async () => {
      const key = keyParts.join("|");
      if (stored.has(key)) return stored.get(key) as T;
      const value = await fn();
      stored.set(key, value);
      return value;
    },
}));

/**
 * A stop row as the search selects it.
 * @param id - Stop id.
 * @param name - Stop name.
 * @param code - Stop code.
 * @param parentStation - Parent station id, if a platform.
 * @returns The row.
 */
function row(
  id: string,
  name: string,
  code: string,
  parentStation: string | null = null,
): Record<string, unknown> {
  return { id, name, code, parentStation, platformCode: null };
}

/**
 * Answer every scan with the rows, and the parent lookup with none.
 * @param rows - The rows each scan returns.
 */
function reads(rows: Record<string, unknown>[]): void {
  findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
    Promise.resolve("parentStation" in args.where ? [] : rows),
  );
}

beforeEach(() => {
  stored.clear();
  findMany.mockReset();
});

describe("searchStops", () => {
  it("caches a search that finds a stop", async () => {
    reads([row("8524", "Pitt Street", "8524")]);
    expect(await searchStops("pitt")).toEqual([{ id: "8524", name: "Pitt Street", code: "8524" }]);
    expect(stored.size).toBe(1);
  });

  it("ranks a station named for the text above poles on a street that contains it", async () => {
    reads([
      row("1", "Ellerslie Panmure Highway 1", "1001"),
      row("2", "Ellerslie Panmure Highway 2", "1002"),
      row("3", "Panmure Station Platform", "3003", "station-parent"),
      row("4", "Panmure Road", "1004"),
    ]);
    const names = (await searchStops("panmure")).map((m) => m.name);
    expect(names[0]).toMatch(/^Panmure Station/);
    expect(names.indexOf("Panmure Road")).toBeLessThan(
      names.indexOf("Ellerslie Panmure Highway 1"),
    );
  });

  it("puts an exact code before any name match", async () => {
    reads([row("1", "Panmure Station", "9"), row("2", "Elsewhere", "1234")]);
    expect((await searchStops("1234"))[0]?.code).toBe("1234");
  });

  it("answers an unmatched search empty and stores no entry for it", async () => {
    findMany.mockResolvedValue([]);
    expect(await searchStops("zzzz no such stop")).toEqual([]);
    expect(stored.size).toBe(0);
  });

  it("passes a failed read through rather than answering empty", async () => {
    findMany.mockRejectedValue(new Error("db down"));
    await expect(searchStops("pitt")).rejects.toThrow("db down");
  });

  it("finds nothing under two characters without a read", async () => {
    expect(await searchStops(" a ")).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});
