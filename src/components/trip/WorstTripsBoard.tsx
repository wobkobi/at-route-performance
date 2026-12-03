// src/components/trip/WorstTripsBoard.tsx
// Sortable, paged list of a route's worst trips with delay bands. Sort chips
// and the live-only chip reset the list to its first page, and clicking the
// active sort chip toggles its direction, while the page links keep the active
// sort. All are client navigations, so a change swaps the board in place
// instead of reloading the document behind the route skeleton; the page links
// land on the top of the board. Rows arrive already laid out (see
// lib/trip/board.ts): cancelled trips carry a NEVER RAN badge, and on the delay
// sorts a rank and the wait a rider had for the next trip when that is known; a
// run AT also flagged carries its stage (CUT SHORT or REINSTATED), a run whose
// vehicle left its route an OFF ROUTE badge, running trips get a LIVE badge,
// streamed in per row so AT's realtime call never holds up the chips or the
// page links. The section is `min-w-0` because it sits in a grid, where it
// would otherwise grow to its truncating rows' full width on a phone.

import { BadgeKey, type BadgeKeyItem } from "@/components/BadgeKey";
import { ChipLink } from "@/components/Chip";
import { ChevronRight, SortArrow } from "@/components/icons";
import { Badge, CANCELLATION_TONE, CancellationBadge, LiveBadge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { OffScheduleValue } from "@/components/ui/OffScheduleValue";
import { Pager } from "@/components/ui/Pager";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import type { TripSort } from "@/lib/data";
import { formatCount, formatDuration, plural } from "@/lib/format";
import { isMode, MODE_NOUN } from "@/lib/mode";
import { tripHref } from "@/lib/page/hrefs";
import {
  RANK_CLASS,
  TRIP_NAME_CLASS,
  TRIP_NAME_GROUP_CLASS,
  TRIP_ROW_CLASS,
  TRIP_ROW_LINK_CLASS,
} from "@/lib/page/row";
import { nzClockTime } from "@/lib/time/format";
import { afterMidnightNote, isAfterMidnight } from "@/lib/time/service-day";
import {
  CANCELLED_ONLY_PARAM,
  LIVE_ONLY_PARAM,
  TRIP_PAGE_PARAM,
  TRIP_PAGE_SIZE,
  type TripBoardRow,
  tripBoardView,
} from "@/lib/trip/board";
import {
  CANCELLATION_BADGE,
  CANCELLATION_BADGE_MEANING,
  CANCELLATION_STAGES,
  type CancellationStage,
} from "@/lib/trip/cancellation";
import { boundFor } from "@/lib/trip/departure-label";
import { buildHref } from "@/lib/utils";
import { vehicleName } from "@/lib/vehicle/detail";
import Link from "next/link";
import { type JSX, Suspense } from "react";

/**
 * LIVE badge for one row, resolved from the shared live-vehicle set.
 *
 * The set is passed in unresolved and awaited here, one small boundary per row,
 * so the board itself renders from rows that are already in hand. Awaited a
 * level up it would put the sort chips and the page links behind AT's realtime
 * call: every sort or page click is a server navigation, so the controls that
 * triggered it would vanish into a skeleton until AT answered.
 * @param props - Component props.
 * @param props.tripId - The row's trip id.
 * @param props.liveTripIds - Trip ids currently broadcasting a position.
 * @returns The badge, or null when this run is not live.
 */
async function TripLiveBadge({
  tripId,
  liveTripIds,
}: {
  tripId: string;
  liveTripIds: Promise<ReadonlySet<string>>;
}): Promise<JSX.Element | null> {
  const ids = await liveTripIds;
  if (!ids.has(tripId)) return null;
  return <LiveBadge />;
}

/** Props for {@link WorstTripsBoard}. */
export interface WorstTripsBoardProps {
  /** Route the trips belong to (for the per-trip links). */
  routeId: string;
  /** Service day the rows are from, as `YYYY-MM-DD`. Opens the run on that day. */
  serviceDate: string;
  /** This page's rows (running and cancelled trips), in display order. */
  rows: TripBoardRow[];
  /** How many rows the whole board has. */
  total: number;
  /** The 1-based page shown. */
  page: number;
  /** Whether the board lists only the trips running now. */
  liveOnly?: boolean;
  /** Offer the live-only chip: the view covers now. */
  canFilterLive?: boolean;
  /** Whether the board lists only the trips AT flagged as cancelled. */
  cancelledOnly?: boolean;
  /** How many of the day's trips AT flagged as cancelled; the chip shows only when some were. */
  cancelledCount?: number;
  /** Active ordering. */
  sort: TripSort;
  /** Whether the active sort direction is reversed from its default. */
  isReversed?: boolean;
  /** Route mode: heading noun + the mode's early/late colour banding. */
  mode?: string;
  /** Page path the sort and page links point at (the route page). */
  basePath: string;
  /** Query params to preserve on the links (`tsort`, `tlive` and `tpage` are set here). */
  preservedParams: Record<string, string>;
  /**
   * Trip ids currently running live; those rows get a LIVE badge. Passed
   * unresolved so the board does not wait on AT's realtime call - see
   * {@link TripLiveBadge}.
   */
  liveTripIds?: Promise<ReadonlySet<string>>;
  /** Trip ids whose vehicle left its route mid-run; those rows get an OFF ROUTE badge. */
  detouredTripIds?: ReadonlySet<string>;
  /** Fleet register rows by vehicle id, so a row names a vehicle as its own page does. */
  fleet?: ReadonlyMap<string, { label: string | null }>;
}

/**
 * Tooltip for a run's start time when it falls after midnight, naming the
 * service day the run counts towards.
 * @param iso - The run's scheduled start.
 * @param serviceDate - The board's service day.
 * @returns The tooltip, or undefined before midnight.
 */
function lateNightTitle(iso: string, serviceDate: string): string | undefined {
  return isAfterMidnight(new Date(iso)) ? afterMidnightNote(serviceDate) : undefined;
}

/**
 * The badges the shown rows actually carry, for the key under the board.
 * Built from the rows rather than from the props, so the key never names a badge
 * that is not on the page in front of the reader.
 * @param rows - The rows shown.
 * @param detouredTripIds - Trip ids whose vehicle left its route.
 * @returns The key entries, in the order the rows put them.
 */
function badgeKey(
  rows: TripBoardRow[],
  detouredTripIds: ReadonlySet<string> | undefined,
): BadgeKeyItem[] {
  const items: BadgeKeyItem[] = [];
  if (rows.some((r) => r.kind === "run" && detouredTripIds?.has(r.trip.trip_id))) {
    items.push({
      label: "OFF ROUTE",
      tone: "commercial",
      meaning: "GPS put this vehicle well off its route mid-trip",
    });
  }
  const stages = new Set<CancellationStage>(
    rows.flatMap((r) => (r.kind === "cancelled" ? ["before" as const] : (r.cancellation ?? []))),
  );
  for (const stage of CANCELLATION_STAGES) {
    if (!stages.has(stage)) continue;
    items.push({
      label: CANCELLATION_BADGE[stage],
      tone: CANCELLATION_TONE[stage],
      meaning: CANCELLATION_BADGE_MEANING[stage],
    });
  }
  if (rows.some((r) => r.kind === "cancelled" && r.waitSec !== undefined)) {
    items.push({ label: "wait", meaning: "How long a rider waited for the next trip" });
  }
  return items;
}

const SORTS: { key: TripSort; label: string }[] = [
  { key: "off", label: "Most off" },
  { key: "late", label: "Most late" },
  { key: "early", label: "Most early" },
  { key: "departure", label: "By time" },
];

/**
 * What "Most off" actually ranks on, which its chip alone cannot say: it orders
 * by distance from schedule, where "Most late" and "Most early" read the signed
 * average and say so in their names. Worded as the key rather than the
 * direction, so reversing the sort cannot make the line untrue.
 */
const OFF_SORT_NOTE =
  "Ranked on distance from schedule, so a trip 9m early sits beside one 9m late.";

/**
 * Board of a route's runs for the day, ordered by the chosen sort (most
 * off-schedule, most late, most early, or departure time). Each running row shows
 * the scheduled start, vehicle, stop count, and signed average delay, and links
 * to the run's stop-by-stop timeline; a cancelled row shows its scheduled start
 * and destination struck through.
 * @param props - Board props.
 * @param props.routeId - Route the trips belong to.
 * @param props.serviceDate - Service day the rows are from, as `YYYY-MM-DD`.
 * @param props.rows - This page's rows, in display order.
 * @param props.total - How many rows the whole board has.
 * @param props.page - The 1-based page shown.
 * @param props.liveOnly - Whether the board lists only the trips running now.
 * @param props.canFilterLive - Offer the live-only chip.
 * @param props.cancelledOnly - Whether the board lists only the trips flagged as cancelled.
 * @param props.cancelledCount - How many of the day's trips were flagged as cancelled.
 * @param props.sort - The active ordering.
 * @param props.isReversed - Whether the active sort direction is reversed from its default.
 * @param props.mode - Route mode, for the heading noun + colour banding.
 * @param props.basePath - Page path the sort and page links point at.
 * @param props.preservedParams - Query params to keep when changing the sort or page.
 * @param props.liveTripIds - Unresolved set of trip ids currently broadcasting a position.
 * @param props.detouredTripIds - Trip ids whose vehicle left its route mid-run.
 * @param props.fleet - Fleet register rows by vehicle id, for the vehicles' names.
 * @returns The board element.
 */
export function WorstTripsBoard({
  routeId,
  serviceDate,
  rows,
  total,
  page,
  liveOnly = false,
  canFilterLive = false,
  cancelledOnly = false,
  cancelledCount = 0,
  sort,
  isReversed = false,
  mode,
  basePath,
  preservedParams,
  liveTripIds,
  detouredTripIds,
  fleet,
}: WorstTripsBoardProps): JSX.Element {
  const noun = isMode(mode) ? MODE_NOUN[mode] : "Trips";
  // The board as it stands, for a run's link to hand back to this page.
  const tsort = sort === "off" ? undefined : sort;
  const view = tripBoardView({
    ...preservedParams,
    tsort,
    [TRIP_PAGE_PARAM]: page > 1 ? String(page) : undefined,
  });
  const totalPages = Math.ceil(total / TRIP_PAGE_SIZE);
  const first = (page - 1) * TRIP_PAGE_SIZE + 1;
  /**
   * A page of the board, landing on its top rather than where the pager was.
   * @param n - The 1-based page.
   * @returns The href.
   */
  const pageHref = (n: number): string =>
    `${buildHref(basePath, {
      ...preservedParams,
      tsort,
      [TRIP_PAGE_PARAM]: n > 1 ? String(n) : undefined,
    })}#trips`;
  /**
   * A run's trip page, carrying the board's view for the way back.
   * @param tripId - The run's trip id.
   * @param at - The run's instant, or its service day when it has none.
   * @returns The href.
   */
  const runHref = (tripId: string, at: string): string => tripHref(routeId, tripId, at, view);
  return (
    <Panel pad="sm" id="trips" className="min-w-0 scroll-mt-32">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <SectionHeading>{noun} of the day</SectionHeading>
        <div className="flex flex-wrap gap-1">
          {canFilterLive && (
            <ChipLink
              href={buildHref(basePath, {
                ...preservedParams,
                tsort,
                [LIVE_ONLY_PARAM]: liveOnly ? undefined : "1",
              })}
              active={liveOnly}
              className={cn("text-xs", cancelledCount === 0 && !cancelledOnly && "mr-2")}
            >
              Live now
            </ChipLink>
          )}
          {(cancelledCount > 0 || cancelledOnly) && (
            <ChipLink
              href={buildHref(basePath, {
                ...preservedParams,
                tsort,
                [CANCELLED_ONLY_PARAM]: cancelledOnly ? undefined : "1",
              })}
              active={cancelledOnly}
              className="mr-2 text-xs"
            >
              Cancelled
              <span className="ml-1 tabular-nums opacity-70">{cancelledCount}</span>
            </ChipLink>
          )}
          {SORTS.map((s) => {
            const isActive = s.key === sort;
            // Clicking the active chip toggles direction; clicking an inactive
            // chip switches to it at its default direction (no trev).
            const href = buildHref(basePath, {
              ...preservedParams,
              tsort: s.key === "off" ? undefined : s.key,
              trev: isActive && !isReversed ? "1" : undefined,
            });
            return (
              <ChipLink key={s.key} href={href} active={isActive} className="text-xs">
                {s.label}
                {isActive && (
                  <SortArrow dir={isReversed ? "asc" : "desc"} className="ml-1 opacity-60" />
                )}
              </ChipLink>
            );
          })}
        </div>
      </div>
      {rows.length === 0 ? (
        <EmptyState inset>
          {liveOnly
            ? "No trips on this route are live right now."
            : cancelledOnly
              ? "No trips on this route were cancelled on this day."
              : "No trips recorded for this day yet."}
        </EmptyState>
      ) : (
        <>
          {sort === "off" && <p className="mb-2 text-xs text-at-muted">{OFF_SORT_NOTE}</p>}
          <ol className="striped">
            {rows.map((row) => {
              if (row.kind === "cancelled") {
                const c = row.trip;
                return (
                  <li key={`cancelled-${c.trip_id}`} className={TRIP_ROW_CLASS}>
                    {/* Links to the trip page, which lists the stops the trip would have served.
                      A cancellation AT flagged before the timetable loaded has no scheduled
                      start, so the board's own day stands in; without it the trip page falls
                      back to the run's latest day and opens a different day's run. */}
                    <Link
                      href={runHref(c.trip_id, c.scheduled_start ?? serviceDate)}
                      className={TRIP_ROW_LINK_CLASS}
                    >
                      <span className={RANK_CLASS}>{row.rank}</span>
                      <span className={TRIP_NAME_GROUP_CLASS}>
                        <span className={cn(TRIP_NAME_CLASS, "text-at-muted line-through")}>
                          {c.scheduled_start && (
                            <span
                              className="font-semibold tabular-nums"
                              title={lateNightTitle(c.scheduled_start, serviceDate)}
                            >
                              {nzClockTime(c.scheduled_start)}{" "}
                            </span>
                          )}
                          {boundFor(c.headsign, mode ?? "BUS") ?? `Trip ${c.trip_id}`}
                        </span>
                        <CancellationBadge stage="before" />
                      </span>
                      {row.waitSec !== undefined && (
                        <span
                          title="A rider waited this long for the next trip"
                          className="shrink-0 font-semibold text-at-late tabular-nums"
                        >
                          {formatDuration(row.waitSec)} wait
                        </span>
                      )}
                      <ChevronRight className="shrink-0 text-at-muted" />
                    </Link>
                  </li>
                );
              }
              const t = row.trip;
              const bound = boundFor(t.headsign, mode ?? "BUS");
              return (
                <li key={t.trip_id} className={TRIP_ROW_CLASS}>
                  <Link
                    href={runHref(t.trip_id, t.scheduled_start)}
                    className={TRIP_ROW_LINK_CLASS}
                  >
                    <span className={RANK_CLASS}>{row.rank}</span>
                    <span className={TRIP_NAME_GROUP_CLASS}>
                      <span className={TRIP_NAME_CLASS}>
                        <span
                          className="font-semibold text-at-shore tabular-nums"
                          title={lateNightTitle(t.scheduled_start, serviceDate)}
                        >
                          {nzClockTime(t.scheduled_start)}
                        </span>
                        <span className="text-at-muted">
                          {bound ? ` ${bound}` : ""}
                          {t.vehicle_id
                            ? ` · ${vehicleName(fleet?.get(t.vehicle_id)?.label, t.vehicle_id)}`
                            : ""}
                          {t.cars ? ` · ${t.cars} cars` : ""}
                          {" · "}
                          {plural(t.stops, "stop")}
                        </span>
                      </span>
                      {detouredTripIds?.has(t.trip_id) && (
                        <Badge
                          tone="commercial"
                          label="OFF ROUTE"
                          title="GPS put this vehicle well off its route mid-trip"
                        />
                      )}
                      {row.cancellation && <CancellationBadge stage={row.cancellation} />}
                      {liveTripIds && (
                        <Suspense fallback={null}>
                          <TripLiveBadge tripId={t.trip_id} liveTripIds={liveTripIds} />
                        </Suspense>
                      )}
                    </span>
                    <OffScheduleValue
                      signedSec={t.avg_delay_sec}
                      absSec={t.avg_abs_delay_sec}
                      mode={mode ?? "BUS"}
                      className="shrink-0"
                    />
                    <ChevronRight className="shrink-0 text-at-muted" />
                  </Link>
                </li>
              );
            })}
          </ol>
        </>
      )}
      <BadgeKey items={badgeKey(rows, detouredTripIds)} />
      {totalPages > 1 && (
        <>
          <p className="mt-3 text-center text-xs text-at-muted tabular-nums">
            {formatCount(first)} to {formatCount(first + rows.length - 1)} of {formatCount(total)}
          </p>
          <Pager
            page={page}
            totalPages={totalPages}
            hrefOf={pageHref}
            label="Trip pages"
            className="mt-2"
          />
        </>
      )}
    </Panel>
  );
}
