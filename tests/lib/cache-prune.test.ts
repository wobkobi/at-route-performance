// tests/lib/cache-prune.test.ts
// The Data Cache prune: only files past the age, and never a throw on a missing folder.
import { CACHE_PRUNE_AGE_MS, pruneDataCache } from "@/lib/cache-prune";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const NOW = new Date("2026-12-03T13:00:00Z");
let dir: string;
let folder: string;

/**
 * Write a cache file last modified `ageMs` before {@link NOW}.
 * @param name - The file name.
 * @param ageMs - How long before NOW it was written.
 */
async function entry(name: string, ageMs: number): Promise<void> {
  const file = path.join(folder, name);
  await writeFile(file, "{}");
  const at = new Date(NOW.getTime() - ageMs);
  await utimes(file, at, at);
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "prune-"));
  folder = path.join(dir, ".next", "cache", "fetch-cache");
  await mkdir(folder, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("pruneDataCache", () => {
  it("deletes only entries older than the prune age", async () => {
    await entry("old", CACHE_PRUNE_AGE_MS + 60_000);
    await entry("fresh", CACHE_PRUNE_AGE_MS - 60_000);
    await entry("today", 0);

    expect(await pruneDataCache(NOW, dir)).toEqual({ deleted: 1, kept: 2 });
    expect((await readdir(folder)).sort()).toEqual(["fresh", "today"]);
  });

  it("leaves sub-folders alone", async () => {
    await mkdir(path.join(folder, "tags"));
    expect(await pruneDataCache(NOW, dir)).toEqual({ deleted: 0, kept: 1 });
  });

  it("prunes nothing when the folder does not exist", async () => {
    await rm(folder, { recursive: true });
    expect(await pruneDataCache(NOW, dir)).toEqual({ deleted: 0, kept: 0 });
  });
});
