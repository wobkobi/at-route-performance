// src/components/stop/NextDepartures.tsx
// The next few departures from a stop, sized to sit under the worst-routes board
// beside the map. Drawn from the same departures as the schedule table below, so
// the two never disagree about what leaves next.

import { LiveCell } from "@/components/StopSchedule";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import type { ScheduledDeparture } from "@/lib/feed/at-stop-trips";
import { UNKNOWN_VALUE } from "@/lib/format";
import type { Mode } from "@/lib/mode";
import { type LinkQuery, routeHref } from "@/lib/page/hrefs";
import { routeSlug } from "@/lib/route/slug";
import type { LiveDepartureStatus } from "@/lib/stop/live-departures";
import { formatGtfsTime } from "@/lib/time/format";
import { departureLabel } from "@/lib/trip/departure-label";
import Link from "next/link";
import type { JSX } from "react";

/** Props for {@link NextDepartures}. */
export interface NextDeparturesProps {
  /** The departures to list, already cut to the rows the column has room for. */
  departures: readonly ScheduledDeparture[];
  /** Route id to short name, for display. */
  routeNames: ReadonlyMap<string, string | null>;
  /** Route id to its mode, for reading headsigns and the on-time window. */
  routeModes: ReadonlyMap<string, Mode>;
  /** A station's platform id > label; empty for a single stop. */
  platformLabels: ReadonlyMap<string, string>;
  /** What the station calls its platforms ("platform", "stop"). */
  platformNoun: string;
  /** Trip id > realtime status for the next hour. */
  live: ReadonlyMap<string, LiveDepartureStatus>;
  /** Params each route link carries. */
  routeParams: LinkQuery;
  /** Whether more departures follow in the schedule below than are listed here. */
  more: boolean;
}

/**
 * A compact list of what leaves next: time, route, destination, the platform at
 * a station, and the live status when the feed has one. Each row is one line
 * on a wide screen so the list fits the space the board leaves beside the map.
 * @param props - Component props.
 * @param props.departures - The departures to list.
 * @param props.routeNames - Route id to short name.
 * @param props.routeModes - Route id to mode.
 * @param props.platformLabels - A station's platform id > label.
 * @param props.platformNoun - The station's word for its platforms.
 * @param props.live - Trip id > realtime status.
 * @param props.routeParams - Params each route link carries.
 * @param props.more - Whether the schedule holds more than are listed.
 * @returns The list panel.
 */
export function NextDepartures({
  departures,
  routeNames,
  routeModes,
  platformLabels,
  platformNoun,
  live,
  routeParams,
  more,
}: NextDeparturesProps): JSX.Element {
  // Only a station whose listed departures use more than one platform says which.
  const showPlatform =
    new Set(departures.map((d) => platformLabels.get(d.stopId)).filter(Boolean)).size > 1;
  return (
    <Panel pad="sm" aria-labelledby="next-departures">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <SectionHeading id="next-departures">Next departures</SectionHeading>
        <a href="#departures" className="at-link text-sm">
          {more ? "Full schedule" : "Today's schedule"}
        </a>
      </div>
      <ol className="striped">
        {departures.map((dep, i) => {
          const mode = routeModes.get(dep.routeId) ?? "BUS";
          const bound = departureLabel(dep.headsign, dep.stopHeadsign, mode);
          const platform = platformLabels.get(dep.stopId);
          return (
            <li
              key={dep.tripId || i}
              className={cn(
                "flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-sm",
                i > 0 && "border-t border-at-border",
              )}
            >
              <span className="w-16 shrink-0 font-semibold text-at-ink tabular-nums">
                {formatGtfsTime(dep.departureTime) ?? UNKNOWN_VALUE}
              </span>
              <Link
                href={routeHref(dep.routeId, routeParams)}
                className="at-link shrink-0 font-semibold"
              >
                {routeNames.get(dep.routeId) ?? routeSlug(dep.routeId)}
              </Link>
              <span className="min-w-0 flex-1 truncate text-at-ink">
                {bound.destination ? `to ${bound.destination}` : UNKNOWN_VALUE}
              </span>
              {showPlatform && platform && (
                <span className="shrink-0 text-at-muted tabular-nums">
                  {/* A bare code ("2") needs its noun on a line with no column heading. */}
                  {/^\d/.test(platform)
                    ? `${platformNoun.replace(/^./, (c) => c.toUpperCase())} ${platform}`
                    : platform}
                </span>
              )}
              <span className="shrink-0">
                <LiveCell status={live.get(dep.tripId)} mode={mode} />
              </span>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}
