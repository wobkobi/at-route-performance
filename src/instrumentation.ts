// src/instrumentation.ts
// Server start-up hook. Next awaits `register` before serving the first request,
// so a CDN purge for a new build lands before the new build can be cached.

/** Run once per server start, on the Node runtime only. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { purgeCdnOnNewBuild } = await import("@/lib/cdn-purge");
  await purgeCdnOnNewBuild();
}
