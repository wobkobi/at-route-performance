// tests/lib/data/routes.test.ts
// Slug to route id resolution from the in-memory table of every route id, the
// canonical-slug and successor lookups, the directory's current-row filter, and the
// busiest-slugs read that never caches an empty week.
import {
  currentRouteWhere,
  findCanonicalRouteSlug,
  findSuccessorRouteSlug,
  getBusiestRouteSlugs,
  getDirectoryRoutes,
  ownRouteIds,
  routeIdsForSlug,
} from "@/lib/data/routes";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { aggregateRows, findFirst, findMany, memo, ttls } = vi.hoisted(() => ({
  aggregateRows: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  memo: new Map<string, Promise<unknown>>(),
  ttls: new Map<string, unknown>(),
}));

vi.mock("@/lib/db", () => ({ prisma: { route: { findFirst, findMany } } }));
vi.mock("@/lib/data/raw", () => ({ aggregateRows }));
// memCache holds one table per test, as it does per process; unstable_cache runs its read uncached.
vi.mock("@/lib/mem-cache", () => ({
  /**
   * Run the read once per key and share its result.
   * @param key - The entry's key.
   * @param ttl - The entry's life, or a function of the value giving it; recorded per key.
   * @param fn - The read.
   * @returns The key's shared result.
   */
  memCache: <T>(key: string, ttl: unknown, fn: () => Promise<T>): Promise<T> => {
    if (!memo.has(key)) {
      const read = fn();
      memo.set(key, read);
      read.then(
        (value) => ttls.set(key, typeof ttl === "function" ? ttl(value) : ttl),
        () => undefined,
      );
    }
    return memo.get(key) as Promise<T>;
  },
  /**
   * Hand back the read uncached.
   * @param fn - The read.
   * @returns The read.
   */
  unstable_cache: <T>(fn: () => Promise<T>): (() => Promise<T>) => fn,
}));

/** The table: two versions of 70, one of S-C and the line it replaced, and one of 700. */
const TABLE = ["70-201", "STH-201", "70-203", "S-C-203", "700-202"].map((id) => ({ id }));

beforeEach(() => {
  memo.clear();
  ttls.clear();
  aggregateRows.mockReset();
  findFirst.mockReset();
  findMany.mockReset();
  findMany.mockImplementation(({ where }: { where?: unknown }) =>
    Promise.resolve(where ? [] : TABLE),
  );
});

describe("ownRouteIds", () => {
  it("gives a slug's ids newest version first, without a longer slug sharing its prefix", async () => {
    expect(await ownRouteIds("70")).toEqual(["70-203", "70-201"]);
  });

  it("reads one table for every slug rather than one query per slug", async () => {
    await Promise.all([ownRouteIds("70"), ownRouteIds("700"), ownRouteIds("S-C")]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({ select: { id: true } });
  });

  it("hands each caller its own copy of the table's list", async () => {
    const first = await ownRouteIds("70");
    first.push("junk");
    expect(await ownRouteIds("70")).toEqual(["70-203", "70-201"]);
  });

  it("answers a slug the table does not hold from the table alone, falling back to the input", async () => {
    expect(await ownRouteIds("70-203")).toEqual(["70-203"]);
    expect(await ownRouteIds("no-such-route")).toEqual(["no-such-route"]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({ select: { id: true } });
  });
});

describe("routeIdsForSlug", () => {
  it("puts the line's own ids before those of the line it replaced", async () => {
    expect(await routeIdsForSlug("S-C")).toEqual(["S-C-203", "STH-201"]);
  });
});

describe("findCanonicalRouteSlug", () => {
  it("resolves an exact slug, a full id and a wrong-case URL from the one table read", async () => {
    expect(await findCanonicalRouteSlug("70")).toBe("70");
    expect(await findCanonicalRouteSlug("70-203")).toBe("70");
    expect(await findCanonicalRouteSlug("s-c")).toBe("S-C");
    expect(await findCanonicalRouteSlug("sth-201")).toBe("STH");
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("answers null for an unknown slug without a query of its own", async () => {
    expect(await findCanonicalRouteSlug("nope")).toBeNull();
    expect(await findCanonicalRouteSlug("70-999")).toBeNull();
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("still resolves a retired line, so its URL can redirect", async () => {
    expect(await findCanonicalRouteSlug("STH")).toBe("STH");
  });
});

describe("findSuccessorRouteSlug", () => {
  it("sends a retired line to its successor whenever the successor's row exists", async () => {
    expect(await findSuccessorRouteSlug("STH")).toBe("S-C");
  });

  it("answers null for a line the CRL did not retire, or whose successor has no row", async () => {
    expect(await findSuccessorRouteSlug("70")).toBeNull();
    expect(await findSuccessorRouteSlug("EAST")).toBeNull();
  });
});

describe("currentRouteWhere", () => {
  it("matches the newest sync stamp exactly", () => {
    const newest = new Date("2026-12-02T15:00:00Z");
    expect(currentRouteWhere(newest)).toEqual({ lastSeenAt: newest });
  });

  it("matches every row when no sync has stamped one", () => {
    expect(currentRouteWhere(null)).toEqual({});
  });
});

describe("getDirectoryRoutes", () => {
  it("lists only the rows the newest sync stamped, retired lines dropped for their successors", async () => {
    const newest = new Date("2026-12-02T15:00:00Z");
    findFirst.mockResolvedValue({ lastSeenAt: newest });
    findMany.mockResolvedValue(
      ["S-C-203", "STH-201", "70-203"].map((id) => ({
        id,
        shortName: id,
        longName: id,
        mode: "BUS",
        colour: null,
      })),
    );
    const rows = await getDirectoryRoutes();
    expect(rows.map((r) => r.routeId)).toEqual(["S-C-203", "70-203"]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { lastSeenAt: newest } }),
    );
  });
});

describe("getBusiestRouteSlugs", () => {
  it("folds versions to slugs and holds a full answer for the day", async () => {
    aggregateRows.mockResolvedValue([{ _id: "70-203" }, { _id: "70-201" }, { _id: "S-C-203" }]);
    expect(await getBusiestRouteSlugs(5)).toEqual(["70", "S-C"]);
    await vi.waitFor(() => expect(ttls.get("busiest-route-slugs:5")).toBe(86_400));
  });

  it("answers an empty week with an empty list held for only a minute", async () => {
    aggregateRows.mockResolvedValue([]);
    expect(await getBusiestRouteSlugs(5)).toEqual([]);
    await vi.waitFor(() => expect(ttls.get("busiest-route-slugs:5")).toBe(60));
  });

  it("passes a failed read through rather than answering empty", async () => {
    aggregateRows.mockRejectedValue(new Error("db down"));
    await expect(getBusiestRouteSlugs(5)).rejects.toThrow("db down");
  });
});
