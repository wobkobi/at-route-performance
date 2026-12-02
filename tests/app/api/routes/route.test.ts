// tests/app/api/routes/route.test.ts
// Handler test for GET /api/routes: the shared cache stays short, so a GTFS
// sync that retires a line reaches readers within ten minutes.
import { GET } from "@/app/api/routes/route";
import { getDirectoryRoutes } from "@/lib/data";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/data", () => ({ getDirectoryRoutes: vi.fn() }));

const mockedDirectory = vi.mocked(getDirectoryRoutes);

/** Longest a shared cache may hold the directory after a sync, in seconds. */
const MAX_SHARED_SEC = 600;

describe("GET /api/routes", () => {
  afterEach(() => {
    mockedDirectory.mockReset();
  });

  it("keeps the shared cache short enough to show a sync within ten minutes", async () => {
    // At the CRL cutover a longer s-maxage would list a retired line beside the
    // one replacing it.
    mockedDirectory.mockResolvedValue([]);
    const res = await GET();

    expect(res.status).toBe(200);
    const sMaxAge = /s-maxage=(\d+)/.exec(res.headers.get("Cache-Control") ?? "")?.[1];
    expect(sMaxAge).toBeDefined();
    expect(Number(sMaxAge)).toBeLessThanOrEqual(MAX_SHARED_SEC);
  });

  it("keeps the browser off its own copy, so the trim is never cached per reader", async () => {
    mockedDirectory.mockResolvedValue([]);
    const res = await GET();
    expect(res.headers.get("Cache-Control")).toContain("max-age=0");
  });
});
