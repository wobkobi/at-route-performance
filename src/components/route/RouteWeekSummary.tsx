// src/components/route/RouteWeekSummary.tsx
// Render a route's per-day on-time summary for a week window.
import { CELL_CLASS, DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { EmptyState } from "@/components/ui/EmptyState";
import { OffScheduleValue } from "@/components/ui/OffScheduleValue";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import { formatCount, formatPct } from "@/lib/format";
import { measuredArrivals } from "@/lib/rider-wait";
import { serviceDayLabel } from "@/lib/time/service-day";
import type { RouteDay } from "@/types/api";
import Link from "next/link";
import type { JSX, ReactNode } from "react";

/**
 * Compact per-day history table for a single route: each service day's event
 * count, average delay and on-time percentage, the current day included. When
 * the window holds no arrivals the section stays, with a line saying so, so the
 * week view never shows a bare heading over nothing.
 * @param props - Component props.
 * @param props.days - Per-day stats, newest first (from `getRouteDailyStats`).
 * @param props.mode - Route mode for the per-mode delay colour banding.
 * @param props.label - Section heading (defaults to "Last 7 days").
 * @param props.dayHref - The route's own page for one of the days.
 * @param props.empty - What to show in place of the table when no day has an
 *   arrival; a plain "none recorded" line when omitted.
 * @returns The summary table, or the empty-state section.
 */
export function RouteWeekSummary({
  days,
  mode,
  label = "Last 7 days",
  dayHref,
  empty,
}: {
  days: RouteDay[];
  mode: string;
  label?: string;
  dayHref: (date: string) => string;
  empty?: ReactNode;
}): JSX.Element {
  if (days.length === 0) {
    return (
      <Panel>
        <SectionHeading className="border-b border-at-border px-4 py-3">{label}</SectionHeading>
        {empty ?? (
          <EmptyState inset className="px-4 py-6">
            No arrivals were recorded for this route in this period.
          </EmptyState>
        )}
      </Panel>
    );
  }

  return (
    <Panel>
      <SectionHeading className="border-b border-at-border px-4 py-3">{label}</SectionHeading>
      <DataTable caption={`${label}, day by day`} framed={false}>
        <thead>
          <tr className="at-th-row">
            <th scope="col" className={CELL_CLASS}>
              Date
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              Arrivals
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              Early or late
            </th>
            <th scope="col" className={cn(CELL_CLASS, "text-right")}>
              On time
            </th>
          </tr>
        </thead>
        <tbody>
          {days.map((day) => (
            <tr key={day.date} className={ROW_CLASS}>
              <th scope="row" className={cn(CELL_CLASS, "text-left font-normal tabular-nums")}>
                <Link href={dayHref(day.date)} className="at-link">
                  {serviceDayLabel(day.date)}
                </Link>
              </th>
              <td className={cn(CELL_CLASS, "text-right tabular-nums")}>
                {formatCount(measuredArrivals(day))}
              </td>
              <td className={cn(CELL_CLASS, "text-right tabular-nums")}>
                <OffScheduleValue signedSec={day.avg_delay_sec} absSec={null} mode={mode} />
              </td>
              <td className={cn(CELL_CLASS, "text-right tabular-nums")}>
                {formatPct(day.on_time_pct)}
              </td>
            </tr>
          ))}
        </tbody>
      </DataTable>
    </Panel>
  );
}
