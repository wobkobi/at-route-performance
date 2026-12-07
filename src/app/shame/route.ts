// src/app/shame/route.ts
// /shame names the section, not a page of its own: the three boards under it are
// the whole of it, so a reader arriving here is sent to the trips board with the
// params those boards read.

import { pickParams } from "@/lib/page/filter-params";
import { SHAME_PARAMS } from "@/lib/page/shame";
import { buildHref } from "@/lib/utils";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Send `/shame` to the trips board, keeping only the window, day, period and
 * filter; other params would carry onto a board that does not read them.
 *
 * A route handler rather than a page so the answer is a real 307: a redirect
 * thrown from a page becomes a client navigation, which crawlers index.
 * @param request - The incoming request, read for its query.
 * @returns A redirect to the trips board carrying the boards' own params.
 */
export function GET(request: NextRequest): NextResponse {
  const carried = pickParams(request.nextUrl.searchParams, SHAME_PARAMS);
  // A relative Location, as the page's own redirect emitted, so the destination
  // never depends on reading the deployment's host and scheme back off the request.
  return new NextResponse(null, {
    status: 307,
    headers: { Location: buildHref("/shame/trip", carried) },
  });
}
