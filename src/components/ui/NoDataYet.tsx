import { PageHeader } from "@/components/ui/PageHeader";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import Link from "next/link";
import { type JSX, Suspense } from "react";
import { FaBroadcastTower } from "react-icons/fa";

/**
 * Marker on the screen's root, so the smoke test can tell an empty archive from a
 * page that failed to render its data.
 */
export const NO_DATA_MARKER = "data-no-data";

/**
 * The way to the live map, left out when the map would be empty: AT not answering,
 * or nothing running overnight.
 * @returns The link, or null when no vehicle is live.
 */
export async function LiveLink(): Promise<JSX.Element | null> {
  const vehicles = await getLiveVehicles().catch(() => []);
  if (vehicles.length === 0) return null;
  return (
    <Link
      href="/live"
      className="at-card flex items-center gap-3 p-4 transition-colors hover:bg-at-shore-pale"
    >
      <FaBroadcastTower className="h-5 w-5 shrink-0 text-at-shore" aria-hidden />
      <span className="font-semibold text-at-ink">What is running now</span>
    </Link>
  );
}

/**
 * The whole-page screen a data page shows in place of its boards when nothing has
 * been collected at all. Worded without a date, so it stays true whenever the
 * archive is empty. The live map does not need the archive, so it is the one way on
 * that can still have something to show ({@link LiveLink}).
 * @returns The screen.
 */
export function NoDataYet(): JSX.Element {
  return (
    <main className="space-y-6" {...{ [NO_DATA_MARKER]: "" }}>
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <PageHeader
          title="No data yet"
          subtitle="No data has been collected yet. Check back soon."
          className="justify-center"
        />
        <Suspense fallback={null}>
          <LiveLink />
        </Suspense>
      </div>
    </main>
  );
}
