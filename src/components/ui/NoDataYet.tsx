import { PageHeader } from "@/components/ui/PageHeader";
import Link from "next/link";
import type { JSX } from "react";
import { FaBroadcastTower } from "react-icons/fa";

/**
 * Marker on the screen's root, so the smoke test can tell an empty archive from a
 * page that failed to render its data.
 */
export const NO_DATA_MARKER = "data-no-data";

/**
 * The whole-page screen a data page shows in place of its boards when nothing has
 * been collected at all. Worded without a date, so it stays true whenever the
 * archive is empty. The live map reads AT's feed directly, so it is the one way on
 * that still has something to show.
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
        <Link
          href="/live"
          className="at-card flex items-center gap-3 p-4 transition-colors hover:bg-at-shore-pale"
        >
          <FaBroadcastTower className="h-5 w-5 shrink-0 text-at-shore" aria-hidden />
          <span className="font-semibold text-at-ink">What is running now</span>
        </Link>
      </div>
    </main>
  );
}
