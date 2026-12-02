// src/lib/site-url.ts
// The site's own origin. Share cards, robots.txt and the sitemap all have to
// state absolute URLs rather than infer them from the request.

/**
 * The origin the public build answers on (`https://at.example.com`). Read at
 * build time as well as at runtime: the sitemap and the root metadata can be
 * prerendered, so a value set only on the running container would leave the
 * build's own origin baked in.
 */
const configuredOrigin = process.env.SITE_URL?.replace(/\/+$/, "") || undefined;

/** Where the dev server answers, when no `SITE_URL` is set. */
const DEV_ORIGIN = "http://localhost:3000";

/**
 * The origin every absolute URL is built on: `SITE_URL` when set, the dev
 * server's otherwise. Never null, because robots.txt and the sitemap have no
 * relative form, and an unset `metadataBase` makes every local build warn.
 * @returns The origin, without a trailing slash.
 */
export function siteOrigin(): string {
  return configuredOrigin ?? DEV_ORIGIN;
}

/**
 * Whether this is the public build, as opposed to a local run or the CI smoke.
 * A set `SITE_URL` is what marks it: only the published image is built with one,
 * and anything else should stay out of search indexes.
 * @returns True on the public build only.
 */
export function isProductionDeployment(): boolean {
  return configuredOrigin !== undefined;
}
