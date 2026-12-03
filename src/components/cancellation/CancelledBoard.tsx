// src/components/cancellation/CancelledBoard.tsx
// Board listing the routes that cancelled the most trips in a
// window. A cancelled trip records no arrival, so the other boards only see it
// as the wait for the next trip (lib/rider-wait.ts); this one counts the trips
// themselves. Each row opens the Cancellations list narrowed to its route.

import { ModeIcon } from "@/components/ModeIcon";
import { EmptyState } from "@/components/ui/EmptyState";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import type { CancelledRouteRow } from "@/lib/data";
import { plural } from "@/lib/format";
import { RANK_CLASS, ROUTE_NAME_CLASS } from "@/lib/page/row";
import { routeDisplayName, routeSubtitle } from "@/lib/route/slug";
import Link from "next/link";
import type { JSX } from "react";

/** Props for {@link CancelledBoard}. */
export interface CancelledBoardProps {
  /** Routes with cancellations, most first. Renders an empty state when none. */
  rows: CancelledRouteRow[];
  /** Total cancellations in the window, including routes below the cut. */
  total: number;
  /** A row's link: the Cancellations list narrowed to that route, in the window being viewed. */
  hrefOf: (slug: string) => string;
  /** The route the page is narrowed to, marked on its row; null for none. */
  activeSlug?: string | null;
}

/**
 * Routes ranked by trips cancelled in the window.
 * @param props - Component props.
 * @param props.rows - Routes with cancellations, most first.
 * @param props.total - Total cancellations in the window.
 * @param props.hrefOf - A row's link, by route slug.
 * @param props.activeSlug - The route the page is narrowed to, if any.
 * @returns The board element.
 */
export function CancelledBoard({
  rows,
  total,
  hrefOf,
  activeSlug = null,
}: CancelledBoardProps): JSX.Element {
  return (
    <Panel>
      <header className="flex items-baseline justify-between gap-3 border-b border-at-border px-4 py-3">
        <SectionHeading>Most cancelled</SectionHeading>
        <p className="text-sm text-at-muted tabular-nums">{plural(total, "trip")}</p>
      </header>

      {rows.length === 0 ? (
        <EmptyState inset className="px-4 py-6">
          No cancellations recorded. Only trips AT flagged as cancelled in the realtime feed are
          counted, and only from when capture began.
        </EmptyState>
      ) : (
        <ol className="striped divide-y divide-at-border">
          {rows.map((r, i) => {
            const label = routeDisplayName(r);
            const subtitle = routeSubtitle(r);
            return (
              <li key={r.slug}>
                <Link
                  href={hrefOf(r.slug)}
                  scroll={false}
                  aria-current={r.slug === activeSlug ? "true" : undefined}
                  className={cn(
                    "group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-at-shore-pale",
                    r.slug === activeSlug && "bg-at-shore-pale",
                  )}
                >
                  <span className={RANK_CLASS}>{i + 1}</span>
                  <ModeIcon
                    mode={r.mode}
                    shortName={r.shortName}
                    longName={r.longName}
                    colour={r.colour}
                  />
                  <span className="min-w-0 flex-1">
                    <span className={cn("block", ROUTE_NAME_CLASS)}>{label}</span>
                    {subtitle && <span className="block text-xs text-at-muted">{subtitle}</span>}
                  </span>
                  <span className="shrink-0 font-ultra tracking-zero text-at-late tabular-nums">
                    {r.cancelled}
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}
