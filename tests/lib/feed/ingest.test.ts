// tests/lib/feed/ingest.test.ts
// Tests the pure op builders behind the GTFS static sync, and the bulk upsert's
// handling of a partly failed write.
import { mapRouteType, type RouteAttr } from "@/lib/feed/at-static";
import { bulkUpsert, patternUpsertOps, routeUpsertOps, type UpsertOp } from "@/lib/feed/ingest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runCommandRaw } = vi.hoisted(() => ({ runCommandRaw: vi.fn() }));

// Only the raw command is faked; the real write-error check reads its replies.
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  prisma: { $runCommandRaw: runCommandRaw },
}));

const SEEN_AT = new Date("2026-09-12T01:00:00.000Z");

/**
 * Build a route as AT publishes it, with overrides for the case under test.
 * @param overrides - Fields to change from the default bus route.
 * @returns A RouteAttr.
 */
function route(overrides: Partial<RouteAttr> = {}): RouteAttr {
  return {
    route_id: "NX1-203",
    route_long_name: "Northern Express 1",
    route_type: 3,
    ...overrides,
  };
}

describe("routeUpsertOps", () => {
  it("stamps lastSeenAt as an extended-JSON date, never a Date instance", () => {
    const [op] = routeUpsertOps([route()], SEEN_AT);
    if (op === undefined) throw new Error("expected one op");
    expect(op.u.$set.lastSeenAt).toEqual({ $date: SEEN_AT.toISOString() });
    expect(op.u.$set.lastSeenAt).not.toBeInstanceOf(Date);
  });

  it("keys each op on the route id and sets every field the directory reads", () => {
    const [op] = routeUpsertOps(
      [
        route({
          agency_id: "TZG",
          route_short_name: "NX1",
          route_color: "#1E90FF",
          route_text_color: "#FFFFFF",
        }),
      ],
      SEEN_AT,
    );
    if (op === undefined) throw new Error("expected one op");
    expect(op.q).toEqual({ _id: "NX1-203" });
    expect(op.u.$set).toMatchObject({
      shortName: "NX1",
      longName: "Northern Express 1",
      mode: mapRouteType(3),
      colour: "1E90FF",
      textColour: "FFFFFF",
      agencyId: "TZG",
    });
  });

  it("stores null for absent optional fields", () => {
    const [op] = routeUpsertOps([route()], SEEN_AT);
    if (op === undefined) throw new Error("expected one op");
    expect(op.u.$set).toMatchObject({ shortName: null, colour: null, textColour: null });
  });

  it("drops routes with no id or no long name", () => {
    const ops = routeUpsertOps(
      [route({ route_id: "" }), route({ route_long_name: "" }), route({ route_id: "OK-1" })],
      SEEN_AT,
    );
    expect(ops.map((o) => o.q._id)).toEqual(["OK-1"]);
  });
});

describe("patternUpsertOps", () => {
  const variant = {
    headsign: "Britomart",
    directionId: 0,
    tripCount: 40,
    stopIds: ["a", "b"],
    shapeId: "s1",
  };

  it("keys each op on the versioned route id and stamps syncedAt as extended JSON", () => {
    const [op] = patternUpsertOps([{ routeId: "70-203", variants: [variant] }], SEEN_AT);
    if (op === undefined) throw new Error("expected one op");
    expect(op.q).toEqual({ _id: "70-203" });
    expect(op.u.$set).toEqual({
      variants: [variant],
      syncedAt: { $date: SEEN_AT.toISOString() },
    });
  });

  it("writes nothing for a route with no usable variant", () => {
    expect(patternUpsertOps([{ routeId: "70-203", variants: [] }], SEEN_AT)).toEqual([]);
  });
});

describe("bulkUpsert", () => {
  /**
   * Upsert ops for distinct ids.
   * @param n - How many.
   * @returns The ops.
   */
  function ops(n: number): UpsertOp[] {
    return Array.from({ length: n }, (_, i) => ({ q: { _id: `r${i}` }, u: { $set: { i } } }));
  }

  beforeEach(() => {
    runCommandRaw.mockReset();
    runCommandRaw.mockResolvedValue({ ok: 1, n: 1 });
  });

  it("writes every batch unordered and passes when no entry failed", async () => {
    await expect(bulkUpsert("Route", ops(501))).resolves.toBeUndefined();
    expect(runCommandRaw).toHaveBeenCalledTimes(2);
    expect(runCommandRaw).toHaveBeenCalledWith(
      expect.objectContaining({ update: "Route", ordered: false }),
    );
  });

  it("throws on per-entry write errors in an ok reply, after running every batch", async () => {
    runCommandRaw.mockResolvedValueOnce({
      ok: 1,
      n: 499,
      writeErrors: [{ index: 3, code: 121, errmsg: "Document failed validation" }],
    });
    await expect(bulkUpsert("Stop", ops(1_200))).rejects.toThrow(
      /Stop upsert partial: 1 of 3 batch\(es\) failed; Stop upsert, batch 1: 1 entry failed/,
    );
    expect(runCommandRaw).toHaveBeenCalledTimes(3);
  });

  it("keeps going past a batch whose command threw, and reports it", async () => {
    runCommandRaw.mockRejectedValueOnce(new Error("socket closed"));
    await expect(bulkUpsert("Shape", ops(600))).rejects.toThrow(
      /1 of 2 batch\(es\) failed; socket closed/,
    );
    expect(runCommandRaw).toHaveBeenCalledTimes(2);
  });
});
