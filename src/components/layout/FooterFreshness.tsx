// src/components/layout/FooterFreshness.tsx
// Async server component that fetches data freshness and renders the footer line.

import { DataFreshness } from "@/components/layout/DataFreshness";
import { INGEST_INTERVAL_SEC } from "@/lib/data";
import { readFallback } from "@/lib/db";
import { getDataFreshness } from "@/lib/feed/ingest-run";
import { connection } from "next/server";
import type { JSX } from "react";

/**
 * Async server component: fetches data freshness and renders the footer line,
 * wrapped in `<Suspense>` in the root layout. Swallows its own errors, since a
 * throw in the root layout sends every page to `global-error`, unstyled.
 * @returns Freshness display, a fallback before the first ingest, or one for a
 *   figure that could not be read.
 */
export async function FooterFreshness(): Promise<JSX.Element> {
  // "Updated N minutes ago" is true only of the moment it is read, so this line
  // is held out of the prerendered shell rather than baked into it. Every page
  // carries this footer, so without it no route on the site could prerender.
  await connection();
  // undefined is the read failing, null is a database with nothing in it yet.
  // Telling a reader "awaiting first data" during an outage would be a lie.
  const freshness = await getDataFreshness().catch(readFallback("data-freshness", undefined));
  if (freshness === undefined) {
    return <p className="text-xs text-white/50">Last update unknown.</p>;
  }
  if (!freshness) {
    return <p className="text-xs text-white/50">Awaiting first data.</p>;
  }
  return (
    <DataFreshness
      lastUpdatedIso={freshness.lastUpdated.toISOString()}
      nextUpdateIso={freshness.nextUpdate.toISOString()}
      source={freshness.source}
      intervalSec={INGEST_INTERVAL_SEC}
    />
  );
}
