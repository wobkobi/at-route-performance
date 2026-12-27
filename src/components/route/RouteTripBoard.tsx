// src/components/route/RouteTripBoard.tsx
// One page of the route page's trip board, streamed in once the live vehicles are known.

import { WorstTripsBoard } from "@/components/trip/WorstTripsBoard";
import { readFallback } from "@/lib/db";
import { getFleet, type FleetVehicle } from "@/lib/store/fleet";
import { isCancelledRow, parseTripPage, TRIP_PAGE_SIZE, type TripBoardRow } from "@/lib/trip/board";
import type { ComponentProps, JSX } from "react";

/** Props for {@link TripBoardSection}. */
export interface TripBoardSectionProps {
  /** Every row of the day's board, in display order. */
  rows: TripBoardRow[];
  /** List only the trips running now. */
  liveOnly: boolean;
  /** List only the trips AT flagged as cancelled. */
  cancelledOnly: boolean;
  /** Trip ids running now, from AT's realtime feed. */
  liveTripIds: Promise<ReadonlySet<string>>;
  /** The raw `tpage` param. */
  page: string | undefined;
  /** Everything else the board takes. */
  board: Omit<
    ComponentProps<typeof WorstTripsBoard>,
    "rows" | "total" | "page" | "liveOnly" | "cancelledOnly" | "fleet"
  >;
}

/**
 * One page of the trip board: narrowed to the trips running now and to the
 * cancelled trips when asked, then cut to the page, with the page's vehicles
 * named from the fleet register.
 * @param props - See {@link TripBoardSectionProps}.
 * @param props.rows - Every row of the day's board.
 * @param props.liveOnly - List only the trips running now.
 * @param props.cancelledOnly - List only the trips flagged as cancelled.
 * @param props.liveTripIds - Trip ids running now.
 * @param props.page - The raw page param.
 * @param props.board - The board's other props.
 * @returns The board.
 */
export async function TripBoardSection({
  rows,
  liveOnly,
  cancelledOnly,
  liveTripIds,
  page: rawPage,
  board,
}: TripBoardSectionProps): Promise<JSX.Element> {
  const live = liveOnly ? await liveTripIds : null;
  const flagged = cancelledOnly ? rows.filter(isCancelledRow) : rows;
  const listed = live
    ? flagged.filter((r) => r.kind === "run" && live.has(r.trip.trip_id))
    : flagged;
  const page = parseTripPage(rawPage, Math.ceil(listed.length / TRIP_PAGE_SIZE));
  const pageRows = listed.slice((page - 1) * TRIP_PAGE_SIZE, page * TRIP_PAGE_SIZE);
  // The page's fleet labels, so a row names a vehicle as its own page does.
  const fleet = await getFleet([
    ...new Set(
      pageRows.flatMap((r) => (r.kind === "run" && r.trip.vehicle_id ? [r.trip.vehicle_id] : [])),
    ),
  ]).catch(readFallback("route-fleet", new Map<string, FleetVehicle>()));
  return (
    <WorstTripsBoard
      {...board}
      rows={pageRows}
      total={listed.length}
      page={page}
      liveOnly={liveOnly}
      cancelledOnly={cancelledOnly}
      fleet={fleet}
    />
  );
}
