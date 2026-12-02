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

beforeEach(() => {
  stored.clear();
  findMany.mockReset();
});

describe("searchStops", () => {
  it("caches a search that finds a stop", async () => {
    findMany.mockResolvedValueOnce([
      { id: "8524", name: "Pitt Street", code: "8524", parentStation: null, platformCode: null },
    ]);
    findMany.mockResolvedValueOnce([]);
    expect(await searchStops("pitt")).toEqual([{ id: "8524", name: "Pitt Street", code: "8524" }]);
    expect(stored.size).toBe(1);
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
