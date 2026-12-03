// tests/lib/cdn-purge.test.ts
// The start-up Cloudflare purge: once per build, never without credentials, and
// never a thrown error that would stop the server from starting.
import { purgeCdnOnNewBuild } from "@/lib/cdn-purge";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dir: string;
const fetchMock = vi.fn<typeof fetch>();

/**
 * A Cloudflare API answer.
 * @param success - The API's own success flag.
 * @param status - The HTTP status.
 * @returns The response.
 */
function cf(success: boolean, status = 200): Response {
  return new Response(JSON.stringify({ success }), { status });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "cdn-"));
  await mkdir(path.join(dir, ".next", "cache"), { recursive: true });
  await writeFile(path.join(dir, ".next", "BUILD_ID"), "build-2\n");
  process.env.CF_ZONE_ID = "zone";
  process.env.CF_API_TOKEN = "token";
  process.env.SITE_URL = "https://at.example.test";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  delete process.env.CF_ZONE_ID;
  delete process.env.CF_API_TOKEN;
  delete process.env.SITE_URL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/**
 * The recorded build marker.
 * @returns Its contents; rejects when none was written.
 */
const marker = (): Promise<string> =>
  readFile(path.join(dir, ".next", "cache", "cdn-purged-build"), "utf8");

describe("purgeCdnOnNewBuild", () => {
  it("purges this site's host for a build it has not seen, and records the build", async () => {
    fetchMock.mockResolvedValue(cf(true));
    expect(await purgeCdnOnNewBuild(dir)).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone/purge_cache");
    // Never purge_everything: the zone also fronts other sites.
    expect(init?.body).toBe(JSON.stringify({ hosts: ["at.example.test"] }));
    expect(await marker()).toBe("build-2");
  });

  it("leaves the cache alone on a restart of the same build", async () => {
    await writeFile(path.join(dir, ".next", "cache", "cdn-purged-build"), "build-2");
    expect(await purgeCdnOnNewBuild(dir)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    // Logged, so a build ID that never changes shows in the start-up log.
    expect(console.log).toHaveBeenCalledWith("[CDN] Build already purged", { buildId: "build-2" });
  });

  it("purges again when the build ID changes", async () => {
    await writeFile(path.join(dir, ".next", "cache", "cdn-purged-build"), "build-1");
    fetchMock.mockResolvedValue(cf(true));
    expect(await purgeCdnOnNewBuild(dir)).toBe(true);
    expect(await marker()).toBe("build-2");
  });

  it("does nothing without a SITE_URL to name the host", async () => {
    delete process.env.SITE_URL;
    expect(await purgeCdnOnNewBuild(dir)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing without credentials, as in local development", async () => {
    delete process.env.CF_API_TOKEN;
    expect(await purgeCdnOnNewBuild(dir)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith("[CDN] Purge off", {
      zone: true,
      token: false,
      host: "at.example.test",
    });
  });

  it("records nothing when Cloudflare refuses, so the next start tries again", async () => {
    fetchMock.mockResolvedValue(cf(false, 403));
    expect(await purgeCdnOnNewBuild(dir)).toBe(false);
    await expect(marker()).rejects.toThrow();
  });

  it("swallows a network failure rather than stopping the server", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    await expect(purgeCdnOnNewBuild(dir)).resolves.toBe(false);
  });
});
