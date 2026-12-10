// src/components/AlertBanner.tsx
// Region listing service alerts, running now or coming up, rendering nothing when
// there are none. Built to inform without getting in the way: it stays
// collapsed, and it only takes the loud disruption styling when something is
// actually stopping - a feed where a line closure and a routine notice look
// identical is a feed people learn to ignore. Each alert renders through
// AlertItem, which the Alerts page shares; AlertsLine is the one-line link to
// that page on the home page.
import { ChevronDown, ChevronRight } from "@/components/icons";
import { Badge, badgeClass } from "@/components/ui/Badge";
import { MoreLink } from "@/components/ui/MoreLink";
import { cn } from "@/lib/cn";
import {
  alertEffectLabel,
  alertPeriodToShow,
  alertRouteIds,
  alertSeverity,
  cleanAlertHeader,
  extractText,
  hasSevereAlert,
  type ServiceAlert,
} from "@/lib/feed/at-alerts";
import { formatCount } from "@/lib/format";
import { routeHref, stopHref, type LinkQuery } from "@/lib/page/hrefs";
import { routeSlug } from "@/lib/route/slug";
import { NZ_DATE, nzClockWithDate } from "@/lib/time/format";
import Link from "next/link";
import type { JSX } from "react";

/** Props for {@link AlertBanner}. */
export interface AlertBannerProps {
  /** Alerts to display. Renders nothing when the array is empty. */
  alerts: ServiceAlert[];
  /** Accessible heading for the alert region. Defaults to "Service alerts". */
  heading?: string;
  /** Short names keyed by route id; falls back to the raw id when absent. */
  routeNames?: Record<string, string>;
  /**
   * Start expanded. Set where the list is short and is what a reader came to
   * check: a stop's own alerts, rather than a route's run of them.
   */
  defaultOpen?: boolean;
  /**
   * Whether the page is showing a past day or period. AT publishes only the
   * alerts running at this moment, so a past window has none of its own; this
   * labels them as current and dates every active period, because today is not
   * the day being read and a bare time there names nothing.
   */
  pastWindow?: boolean;
  /**
   * Whether these are alerts coming up rather than running now. The banner then
   * stays muted whatever their effect, since nothing is stopped yet, and each
   * alert shows its next period.
   */
  upcoming?: boolean;
}

/** Where the "all alerts" link under every banner leads. */
export const ALERTS_HREF = "/alerts";

/**
 * Whether an instant falls on today's Auckland-local calendar date.
 * @param unix - Seconds since epoch.
 * @returns True when it is today in Auckland.
 */
function isToday(unix: number): boolean {
  return NZ_DATE.format(new Date(unix * 1000)) === NZ_DATE.format(new Date());
}

/**
 * Describe an alert's active period, dating any bound that isn't today so a
 * long-running notice can't masquerade as tonight's disruption.
 * @param start - Period start, Unix seconds.
 * @param end - Period end, Unix seconds.
 * @param alwaysDate - Date both bounds whatever they are. Set on a page showing
 * a past window, where today is not the day being read.
 * @returns A period line, or null when the alert carries no bounds.
 */
function periodLabel(start?: number, end?: number, alwaysDate = false): string | null {
  // Date both ends together, so the two halves of a range stay comparable.
  const dated =
    alwaysDate || (start !== undefined && !isToday(start)) || (end !== undefined && !isToday(end));

  if (start !== undefined && end !== undefined) {
    return `${nzClockWithDate(new Date(start * 1000), dated)} to ${nzClockWithDate(new Date(end * 1000), dated)}`;
  }
  if (start !== undefined) return `From ${nzClockWithDate(new Date(start * 1000), dated)}`;
  if (end !== undefined) return `Until ${nzClockWithDate(new Date(end * 1000), dated)}`;
  return null;
}

/**
 * Collapsible service-disruption banner using `<details>`/`<summary>`, so no
 * client JS. Closed on load unless `defaultOpen` is set. It takes the
 * disruption styling only when an alert is service-stopping ({@link
 * alertSeverity}); each row is tinted by its own severity. Returns null when no
 * alerts are present.
 * @param props - Component props.
 * @param props.alerts - Alerts to display.
 * @param props.heading - Accessible region label (defaults to "Service alerts").
 * @param props.routeNames - Map of route id to display name for the informed-entity badges.
 * @param props.defaultOpen - Whether the banner starts expanded.
 * @param props.pastWindow - Whether the page is showing a past day or period.
 * @param props.upcoming - Whether the alerts are coming up rather than running now.
 * @returns Collapsible alert banner, or null when the list is empty.
 */
export function AlertBanner({
  alerts,
  heading = "Service alerts",
  routeNames,
  defaultOpen = false,
  pastWindow = false,
  upcoming = false,
}: AlertBannerProps): JSX.Element | null {
  if (!alerts.length) return null;
  const severe = !upcoming && hasSevereAlert(alerts);

  return (
    <details
      open={defaultOpen}
      className={cn(
        "group border",
        severe ? "border-at-disruption/30 bg-at-disruption/5" : "border-at-border bg-at-surface",
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 p-3 select-none">
        <AlertIcon severe={severe} />
        <span
          className={cn(
            "flex-1 text-sm font-bold",
            severe ? "text-at-disruption" : "text-at-muted",
          )}
        >
          {heading}
          {pastWindow && <span className="font-normal"> · running now</span>}
        </span>
        <span className={cn(badgeClass(severe ? "disruption" : "muted"), "tabular-nums")}>
          {alerts.length}
        </span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 transition-transform group-open:rotate-180",
            severe ? "text-at-disruption" : "text-at-muted",
          )}
        />
      </summary>

      <div className={cn("divide-y", severe ? "divide-at-disruption/15" : "divide-at-border")}>
        {pastWindow && (
          <p className="p-3 text-xs text-at-muted">
            AT publishes only current and upcoming alerts, so these are the ones running now, not a
            record of what was disrupted in the period shown.
          </p>
        )}
        {alerts.map((alert, i) => (
          <AlertItem
            key={alert.id || i}
            alert={alert}
            routeNames={routeNames}
            alwaysDate={pastWindow}
            className="p-3"
          />
        ))}
        <p className="p-3">
          <MoreLink href={ALERTS_HREF}>All service alerts</MoreLink>
        </p>
      </div>
    </details>
  );
}

/**
 * The warning triangle that leads an alert banner or line.
 * @param props - Component props.
 * @param props.severe - Whether something is stopping, which turns it red.
 * @returns The icon, hidden from assistive tech.
 */
export function AlertIcon({ severe }: { severe: boolean }): JSX.Element {
  return (
    <svg
      aria-hidden
      className={cn("size-4 shrink-0", severe ? "text-at-disruption" : "text-at-muted")}
      viewBox="0 0 20 20"
      fill="currentColor"
    >
      <path
        fillRule="evenodd"
        d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z"
      />
    </svg>
  );
}

/**
 * One line linking to the Alerts page with how many alerts are running and
 * coming up, styled as the banner's closed summary so it reads as the same
 * thing: red when one running is service-stopping, muted otherwise.
 * @param props - Component props.
 * @param props.href - The Alerts page, with any filter carried.
 * @param props.running - Alerts running now.
 * @param props.upcoming - Alerts coming up this week.
 * @param props.severe - Whether one running now is service-stopping.
 * @returns The line, or null when there are no alerts at all.
 */
export function AlertsLine({
  href,
  running,
  upcoming,
  severe,
}: {
  href: string;
  running: number;
  upcoming: number;
  severe: boolean;
}): JSX.Element | null {
  if (running === 0 && upcoming === 0) return null;
  const counts = [
    running > 0 ? `${formatCount(running)} running now` : "None running now",
    upcoming > 0 ? `${formatCount(upcoming)} coming up` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Link
      href={href}
      className={cn(
        "group flex items-center gap-2 border p-3 text-sm",
        severe ? "border-at-disruption/30 bg-at-disruption/5" : "border-at-border bg-at-surface",
      )}
    >
      <AlertIcon severe={severe} />
      <span className="flex flex-1 flex-wrap gap-x-2">
        <span
          className={cn(
            "font-bold group-hover:underline",
            severe ? "text-at-disruption" : "text-at-ink",
          )}
        >
          Show service alerts
        </span>
        <span className="text-at-muted tabular-nums">{counts}</span>
      </span>
      <ChevronRight
        aria-hidden
        className={cn("size-4 shrink-0", severe ? "text-at-disruption" : "text-at-muted")}
      />
    </Link>
  );
}

/** A description longer than this many characters starts clamped to two lines on a phone. */
const LONG_DESC = 160;

/**
 * The same on a wider screen, where two lines hold about this much: below it
 * the clamp would cut nothing, and a "More" that opens nothing is noise.
 */
const LONG_DESC_WIDE = 400;

/** AT's whole description on a single-trip cancellation, which a fold's trip list already says. */
const TRIP_CANCELLED = /^trip cancell?ed\.?$/i;

/**
 * The start times of a folded alert's trips, as one line.
 * @param runs - Each trip's period, earliest first.
 * @param alwaysDate - Date every time whatever day it falls on.
 * @returns "8 trips: 2:48 pm, 3:31 pm, ...".
 */
function runsLabel(runs: readonly { start?: number }[], alwaysDate: boolean): string {
  const starts = runs.flatMap((r) => (r.start === undefined ? [] : [r.start]));
  const dated = alwaysDate || starts.some((s) => !isToday(s));
  const times = starts.map((s) => nzClockWithDate(new Date(s * 1000), dated)).join(", ");
  return `${formatCount(runs.length)} trips${times ? `: ${times}` : ""}`;
}

/**
 * An alert's description: whole when short, else clamped to two lines with a
 * native toggle that opens the rest, so a long roadworks notice doesn't push
 * the next alert off the screen.
 * @param props - Component props.
 * @param props.text - The cleaned description.
 * @returns The description block.
 */
function AlertDescription({ text }: { text: string }): JSX.Element {
  const className = "text-sm leading-snug text-at-muted";
  if (text.length <= LONG_DESC) return <p className={className}>{text}</p>;
  // Between the two lengths, only a phone clamps; a wider screen shows it whole.
  const phoneOnly = text.length <= LONG_DESC_WIDE;
  return (
    <details className="group/desc">
      <summary className={cn(className, "cursor-pointer list-none", phoneOnly && "sm:cursor-auto")}>
        <span
          className={cn(
            "line-clamp-2 group-open/desc:line-clamp-none",
            phoneOnly && "sm:line-clamp-none",
          )}
        >
          {text}
        </span>
        <span
          className={cn(
            "text-xs font-semibold text-at-shore group-open/desc:hidden",
            phoneOnly && "sm:hidden",
          )}
        >
          More
        </span>
        <span
          className={cn(
            "hidden text-xs font-semibold text-at-shore group-open/desc:inline",
            phoneOnly && "sm:group-open/desc:hidden",
          )}
        >
          Less
        </span>
      </summary>
    </details>
  );
}

/**
 * One service alert, laid out to scan down a list: a stripe on the left edge
 * coloured by severity, then a top row of the effect badge, the route chips and
 * the period (for a fold of single-trip alerts, the span of its trips), then the
 * cleaned header (AT's schedule-time bracket stripped, linked to AT's page when
 * it gives one), a fold's trip times, the description and the stops. Stops are
 * shown whole, however many: AT names at most a dozen, and a closure's stops are
 * what a rider scans for their own.
 * @param props - Component props.
 * @param props.alert - The alert.
 * @param props.routeNames - Display name by route id; falls back to the route's slug.
 * @param props.alwaysDate - Date the period whatever day it falls on (a past window's view).
 * @param props.linkQuery - Params the route and stop chips carry, such as the window being read.
 * @param props.className - Extra classes (padding, a card's border).
 * @returns The alert's block.
 */
export function AlertItem({
  alert,
  routeNames,
  alwaysDate = false,
  linkQuery,
  className,
}: {
  alert: ServiceAlert;
  routeNames?: Record<string, string>;
  alwaysDate?: boolean;
  linkQuery?: LinkQuery;
  className?: string;
}): JSX.Element {
  const rawHeader = extractText(alert.header_text);
  const headerText = rawHeader ? cleanAlertHeader(rawHeader) : null;
  const rawDesc = extractText(alert.description_text);
  const runs = alert.runs && alert.runs.length > 1 ? alert.runs : null;
  const cleanDesc = rawDesc ? cleanAlertHeader(rawDesc) : null;
  const desc = runs && cleanDesc && TRIP_CANCELLED.test(cleanDesc) ? null : cleanDesc;
  const urlText = extractText(alert.url);
  const routeIds = alertRouteIds(alert);
  const stops = alert.stops ?? [];
  const period = alertPeriodToShow(alert);
  // A fold spans its first trip's start to its last trip's end; its trips line lists each start.
  const periodText = runs
    ? periodLabel(runs[0]?.start, Math.max(...runs.map((r) => r.end ?? 0)) || undefined, alwaysDate)
    : periodLabel(period?.start, period?.end, alwaysDate);
  const effectLabel = alertEffectLabel(alert.effect);
  const severe = alertSeverity(alert) === "severe";

  return (
    <div
      // The stripe goes last, so a card's own border never overrides its left edge.
      className={cn(
        "space-y-1.5",
        className,
        "border-l-4",
        severe ? "border-l-at-disruption" : "border-l-at-muted/40",
      )}
    >
      {(effectLabel || routeIds.length > 0 || periodText) && (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {effectLabel && <Badge tone={severe ? "disruption" : "muted"} label={effectLabel} />}
          {routeIds.length > 0 && (
            <span className="sr-only">{routeIds.length === 1 ? "Route" : "Routes"}</span>
          )}
          {routeIds.map((id) => (
            <Link
              key={id}
              href={routeHref(id, linkQuery)}
              className={cn(badgeClass("pale"), "hover:underline")}
            >
              {routeNames?.[id] ?? routeSlug(id)}
            </Link>
          ))}
          {periodText && (
            <span className="ml-auto pl-2 text-xs text-at-muted tabular-nums">{periodText}</span>
          )}
        </div>
      )}
      {headerText && (
        <p className="text-sm font-semibold text-at-ink">
          {urlText ? (
            <a
              href={urlText}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:no-underline"
            >
              {headerText}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          ) : (
            headerText
          )}
        </p>
      )}
      {runs && <p className="text-xs text-at-muted tabular-nums">{runsLabel(runs, alwaysDate)}</p>}
      {desc && <AlertDescription text={desc} />}
      {stops.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          <span className="mr-1 text-xs text-at-muted">
            {stops.length === 1 ? "Stop" : "Stops"}
          </span>
          {stops.map((s) => (
            <Link
              key={s.id}
              href={stopHref(s.id, linkQuery)}
              className={cn(badgeClass("muted"), "hover:underline")}
            >
              {s.name}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
