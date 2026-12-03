// Removes Data Cache entries nothing has rewritten in a fortnight. Next's file
// cache under `.next/cache/fetch-cache` never deletes an entry, and on the NAS
// that folder is a persistent volume, so keys for routes, stops or windows that
// stop being asked for would otherwise stay on disk for good.

import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * Age past which an entry is pruned. The longest revalidate is a week (a
 * completed day), so an entry still in use is rewritten before this; one past it
 * is only recomputed on its next request.
 */
export const CACHE_PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Delete files in the Data Cache folder last written more than
 * {@link CACHE_PRUNE_AGE_MS} before `now`. Never throws: a missing folder (a
 * fresh install, or dev) prunes nothing, and a file that fails to stat or
 * delete is skipped and left for the next run.
 * @param now - The instant to measure age from.
 * @param dir - The app root holding `.next`; the working directory by default.
 * @returns How many files were deleted and how many were kept.
 */
export async function pruneDataCache(
  now: Date,
  dir: string = process.cwd(),
): Promise<{ deleted: number; kept: number }> {
  const folder = path.join(dir, ".next", "cache", "fetch-cache");
  const names = await readdir(folder).catch(() => [] as string[]);
  const cutoff = now.getTime() - CACHE_PRUNE_AGE_MS;
  let deleted = 0;
  let kept = 0;
  for (const name of names) {
    const file = path.join(folder, name);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.mtimeMs >= cutoff) {
        kept++;
        continue;
      }
      await unlink(file);
      deleted++;
    } catch {
      kept++;
    }
  }
  return { deleted, kept };
}
