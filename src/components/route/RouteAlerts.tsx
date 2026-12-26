// src/components/route/RouteAlerts.tsx
// The route page's one alerts row: the alerts running now and the ones coming
// up, folded behind a single collapsed "Alerts (N)" summary so neither list
// pushes the page's figures down on a phone. Renders nothing when there are none.

import { AlertIcon, AlertItem, ALERTS_HREF } from "@/components/AlertBanner";
import { ChevronDown } from "@/components/icons";
import { badgeClass } from "@/components/ui/Badge";
import { MoreLink } from "@/components/ui/MoreLink";
import { cn } from "@/lib/cn";
import { getRouteNames } from "@/lib/data";
import {
  alertsForRoute,
  getUpcomingAlerts,
  hasSevereAlert,
  type ServiceAlert,
} from "@/lib/feed/at-alerts";
import { formatCount } from "@/lib/format";
import type { LinkQuery } from "@/lib/page/hrefs";
import type { JSX } from "react";

/** Props for {@link RouteAlerts}. */
export interface RouteAlertsProps {
  /** Alerts running now that name the route. */
  running: ServiceAlert[];
  /** Alerts due in the coming week that name the route; empty off the current window. */
  upcoming: ServiceAlert[];
  /** Short names keyed by route id, for the alerts' route chips. */
  routeNames: Record<string, string>;
  /** Whether the page is showing a past day or period, so "running now" needs saying. */
  pastWindow: boolean;
  /** Params the alerts' route and stop chips carry, so they open on the window being read. */
  linkQuery: LinkQuery;
}

/**
 * One collapsed row holding both the route's running and upcoming alerts. The
 * row takes the disruption styling only when a running alert stops service, as
 * the site's other alert banners do; an upcoming one has stopped nothing yet.
 * @param props - Component props.
 * @param props.running - Alerts running now.
 * @param props.upcoming - Alerts coming up.
 * @param props.routeNames - Short names keyed by route id.
 * @param props.pastWindow - Whether the page is showing a past day or period.
 * @param props.linkQuery - Params the chips carry.
 * @returns The row, or null when there are no alerts.
 */
export function RouteAlerts({
  running,
  upcoming,
  routeNames,
  pastWindow,
  linkQuery,
}: RouteAlertsProps): JSX.Element | null {
  const total = running.length + upcoming.length;
  if (total === 0) return null;
  const severe = hasSevereAlert(running);
  const counts = [
    running.length > 0 ? `${formatCount(running.length)} running now` : null,
    upcoming.length > 0 ? `${formatCount(upcoming.length)} coming up` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <details
      className={cn(
        "group border",
        severe ? "border-at-disruption/30 bg-at-disruption/5" : "border-at-border bg-at-surface",
      )}
    >
      <summary className="flex tap-h cursor-pointer list-none items-center gap-2 px-3 py-2 select-none">
        <AlertIcon severe={severe} />
        <span className="flex flex-1 flex-wrap items-baseline gap-x-2 text-sm">
          <span className={cn("font-bold", severe ? "text-at-disruption" : "text-at-ink")}>
            Alerts
          </span>
          <span className="text-at-muted tabular-nums">{counts}</span>
        </span>
        <span className={cn(badgeClass(severe ? "disruption" : "muted"), "tabular-nums")}>
          {total}
        </span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 transition-transform group-open:rotate-180",
            severe ? "text-at-disruption" : "text-at-muted",
          )}
        />
      </summary>

      <div className={cn("divide-y", severe ? "divide-at-disruption/15" : "divide-at-border")}>
        {running.length > 0 && (
          <section>
            <h3 className="at-eyebrow px-3 pt-3 text-at-muted">Running now</h3>
            {pastWindow && (
              <p className="px-3 pt-1 text-xs text-at-muted">
                AT publishes only current and upcoming alerts, so these are the ones running now,
                not a record of what was disrupted in the period shown.
              </p>
            )}
            {running.map((alert, i) => (
              <AlertItem
                key={alert.id || i}
                alert={alert}
                routeNames={routeNames}
                alwaysDate={pastWindow}
                linkQuery={linkQuery}
                className="p-3"
              />
            ))}
          </section>
        )}
        {upcoming.length > 0 && (
          <section>
            <h3 className="at-eyebrow px-3 pt-3 text-at-muted">Coming up</h3>
            {upcoming.map((alert, i) => (
              <AlertItem
                key={alert.id || i}
                alert={alert}
                routeNames={routeNames}
                linkQuery={linkQuery}
                className="p-3"
              />
            ))}
          </section>
        )}
        <p className="p-3">
          <MoreLink href={ALERTS_HREF}>All service alerts</MoreLink>
        </p>
      </div>
    </details>
  );
}

/**
 * The route's alerts row: awaits the shared alerts feed, keeps the alerts
 * informing this route and resolves the names of other routes they mention. On
 * the current day the next week's alerts join them. Awaited rather than
 * streamed, since it sits above the page body and streaming it shoved
 * everything below it down.
 * @param root0 - Props.
 * @param root0.alertsPromise - The in-flight network-wide service-alerts fetch.
 * @param root0.slug - This route's slug, to filter the alerts.
 * @param root0.live - Whether the page is showing the current day or window.
 * @param root0.linkQuery - Params the alerts' route and stop chips carry.
 * @returns The alerts row, or null when there are none.
 */
export async function RouteAlertsSection({
  alertsPromise,
  slug,
  live,
  linkQuery,
}: {
  alertsPromise: Promise<ServiceAlert[]>;
  slug: string;
  live: boolean;
  linkQuery: LinkQuery;
}): Promise<JSX.Element | null> {
  const routeAlerts = alertsForRoute(await alertsPromise, [slug]);
  const upcoming = live
    ? alertsForRoute(await getUpcomingAlerts().catch((): ServiceAlert[] => []), [slug])
    : [];
  const alertRouteIds = [
    ...new Set(
      [...routeAlerts, ...upcoming].flatMap((a) =>
        a.informed_entity.map((e) => e.route_id).filter((id): id is string => !!id),
      ),
    ),
  ];
  const routeNames = await getRouteNames(alertRouteIds);
  return (
    <RouteAlerts
      running={routeAlerts}
      upcoming={upcoming}
      routeNames={routeNames}
      pastWindow={!live}
      linkQuery={linkQuery}
    />
  );
}
