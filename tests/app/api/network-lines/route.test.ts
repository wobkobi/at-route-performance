// tests/app/api/network-lines/route.test.ts
// Tests the live map's lines response, whose body is stored JSON passed on as text.
import { GET } from "@/app/api/network-lines/route";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getNetworkLinesJson } = vi.hoisted(() => ({ getNetworkLinesJson: vi.fn() }));
vi.mock("@/lib/data", () => ({ getNetworkLinesJson }));

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GET /api/network-lines", () => {
  it("sends the stored lines, cached for a day", async () => {
    const lines = [{ slug: "70", name: null, mode: "BUS", colour: "#0073bd", runs: [] }];
    getNetworkLinesJson.mockResolvedValue(JSON.stringify(lines));
    const res = await GET();
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toContain("max-age=86400");
    expect(await res.json()).toEqual({ lines });
  });

  it("sends an empty list nobody may cache before any are stored", async () => {
    getNetworkLinesJson.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ lines: [] });
  });

  it("answers an error with an empty list when the read fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    getNetworkLinesJson.mockRejectedValue(new Error("read failed"));
    const res = await GET();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ lines: [] });
  });
});
