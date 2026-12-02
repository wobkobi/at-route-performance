// src/lib/site-url.ts
// The site's own origin. Share cards, robots.txt and the sitemap all have to
// state absolute URLs rather than infer them from the request.

/**
 * The origin a self-hosted build answers on (`https://at.example.com`), set
 * where no Vercel variables exist. Read at build time as well as at runtime:
 * the sitemap and the root metadata can be prerendered, so a value set only on
 * the running container would leave the build's own origin baked in.
 */
const configuredOrigin = process.env.SITE_URL?.replace(/\/+$/, "") || undefined;

/**
 * The production host Vercel provides. Set on preview deployments too, so a
 * preview's cards and sitemap name production. Unset locally and on a plain build.
 */
const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;

/** Where the dev server answers, when no deployment host is set. */
const DEV_ORIGIN = "http://localhost:3000";

/**
 * The origin every absolute URL is built on: `SITE_URL` when set, production's
 * on Vercel, the dev server's otherwise. Never null, because robots.txt and the
 * sitemap have no relative form, and an unset `metadataBase` makes every local
 * build warn.
 * @returns The origin, without a trailing slash.
 */
export function siteOrigin(): string {
  if (configuredOrigin) return configuredOrigin;
  return productionHost ? `https://${productionHost}` : DEV_ORIGIN;
}

/**
 * Whether this is the production deployment, as opposed to a preview or a local
 * run. Preview deployments answer on their own public URLs, so they need keeping
 * out of an index where they would compete with the real site. Off Vercel there
 * are no previews, so a set `SITE_URL` is what marks a build as the public one.
 * @returns True on the production deployment only.
 */
export function isProductionDeployment(): boolean {
  if (process.env.VERCEL) return process.env.VERCEL_ENV === "production";
  return configuredOrigin !== undefined;
}
