import { Panel } from "@/components/ui/Panel";
import { cn } from "@/lib/cn";
import type { RangeNav } from "@/lib/page/range";
import { DATA_START_LABEL, isEarlyArchive } from "@/lib/time/data-start";
import type { DateRange } from "@/lib/time/service-day";
import Link from "next/link";
import type { JSX, ReactNode } from "react";

/** A way on from an empty view. */
export interface EmptyLink {
  href: string;
  label: string;
}

/** Props for {@link EmptyState}. */
export interface EmptyStateProps {
  /**
   * Inside a panel that already has its heading: drop the box and keep only the
   * text, so a board keeps its frame and says why it is empty.
   */
  inset?: boolean;
  /** Extra classes. */
  className?: string;
  /** Where to go instead, shown after the message. */
  links?: readonly EmptyLink[];
  /** What is missing, as "No {thing} recorded {window}." */
  children: ReactNode;
}

/**
 * The line shown in place of a board, table or list with nothing to show.
 * @param props - Component props.
 * @param props.inset - Render the text alone, inside an existing panel.
 * @param props.className - Extra classes.
 * @param props.links - Where to go instead.
 * @param props.children - The message.
 * @returns The message, boxed unless inset.
 */
export function EmptyState({
  inset = false,
  className,
  links,
  children,
}: EmptyStateProps): JSX.Element {
  const body = (
    <>
      {children}
      {links && links.length > 0 && (
        <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="at-link font-semibold">
              {l.label}
            </Link>
          ))}
        </span>
      )}
    </>
  );
  if (inset) return <p className={cn("text-sm text-at-muted", className)}>{body}</p>;
  return (
    <Panel as="p" pad="lg" className={cn("text-sm text-at-muted", className)}>
      {body}
    </Panel>
  );
}

/** Props for {@link NoRecords}. */
export interface NoRecordsProps {
  /** The window shown, to tell an archive that has barely begun from a gap in it. */
  range: DateRange;
  /** The page's window controls, which say whether today is shown and has opened. */
  nav: RangeNav;
  /** The page's own path and filters with no window params, which opens on today. */
  todayHref: string;
  /** As {@link EmptyStateProps.inset}. */
  inset?: boolean;
  /** Extra classes. */
  className?: string;
  /** What is missing, as "No operators recorded yesterday." */
  children: ReactNode;
}

/**
 * An empty window that says why and where to go next. In the archive's first
 * week (or before it) the cause is that records have only just begun, so it
 * says when they start; either way it offers the live page, which never
 * depends on the archive, and today so far when a past day is shown and today
 * has opened. Before today opens its bare URL falls back to an earlier day, so
 * the link would not lead to today; on a week or month it is left off too, as
 * the page's own Day tab already goes there.
 * @param props - Component props.
 * @param props.range - The window shown.
 * @param props.nav - The page's window controls.
 * @param props.todayHref - The page's path for today.
 * @param props.inset - Render the text alone, inside an existing panel.
 * @param props.className - Extra classes.
 * @param props.children - The message.
 * @returns The empty state.
 */
export function NoRecords({
  range,
  nav,
  todayHref,
  inset = false,
  className,
  children,
}: NoRecordsProps): JSX.Element {
  const links: EmptyLink[] = [
    ...(nav.window === "day" && !nav.isToday && !nav.nextPending
      ? [{ href: todayHref, label: "Today so far" }]
      : []),
    { href: "/live", label: "What is running now" },
  ];
  return (
    <EmptyState inset={inset} className={className} links={links}>
      {children}
      {isEarlyArchive(range) &&
        ` Records start ${DATA_START_LABEL}, so there is little to show yet.`}
    </EmptyState>
  );
}
