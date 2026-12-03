// src/lib/cdn-purge.ts
// Empties the Cloudflare cache the first time a new build starts. The prerendered
// shells and prefetches go out with `s-maxage=31536000`, and Cloudflare keys them
// on the URL alone - the `_rsc` hash carries no build identity - so without a
// purge the edge would keep serving the previous build's shells for a year.
// No-op unless CF_ZONE_ID, CF_API_TOKEN and SITE_URL are set.
//
// The purge is by hostname, never the whole zone: wobkobi.com also fronts
// Jellyfin and other sites, whose caches a deploy of this one must not empty.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** Long enough for Cloudflare's API, short enough not to hold up a restart. */
const PURGE_TIMEOUT_MS = 10_000;

/**
 * Purge this site's hostname if this build has not purged it yet. The build last
 * purged for is recorded in the persistent cache volume, so a plain restart of
 * the same image purges nothing. Never throws: a failed purge is logged and
 * retried on the next start, and the deployment ID still makes a client that
 * meets a stale prefetch reload rather than mix builds.
 * @param dir - The app root holding `.next`; the working directory by default.
 * @returns True when a purge was made.
 */
export async function purgeCdnOnNewBuild(dir: string = process.cwd()): Promise<boolean> {
  const zone = process.env.CF_ZONE_ID;
  const token = process.env.CF_API_TOKEN;
  const host = process.env.SITE_URL ? URL.parse(process.env.SITE_URL)?.hostname : undefined;
  // Each skip is logged, so a purge that never runs shows in the start-up log.
  if (!zone || !token || !host) {
    console.log("[CDN] Purge off", { zone: Boolean(zone), token: Boolean(token), host });
    return false;
  }

  const marker = path.join(dir, ".next", "cache", "cdn-purged-build");
  try {
    const buildId = (await readFile(path.join(dir, ".next", "BUILD_ID"), "utf8")).trim();
    const last = await readFile(marker, "utf8").catch(() => "");
    if (last.trim() === buildId) {
      console.log("[CDN] Build already purged", { buildId });
      return false;
    }

    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ hosts: [host] }),
      signal: AbortSignal.timeout(PURGE_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { success?: boolean } | null;
    if (!res.ok || !body?.success) {
      console.error("[CDN] Purge refused", { status: res.status, body });
      return false;
    }
    await writeFile(marker, buildId);
    console.log("[CDN] Purged Cloudflare cache", { host, buildId });
    return true;
  } catch (err) {
    console.error("[CDN] Purge failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
