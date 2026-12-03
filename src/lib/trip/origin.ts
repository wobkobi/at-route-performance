// The lists a trip page can be opened from besides its route's board, named by
// the `from` param on the trip link so the page's back link returns there
// rather than to the route. The destination path is fixed per origin and only
// whitelisted, pattern-checked params ride along, so `from` cannot be turned
// into a redirect to anywhere else.

import { buildHref } from "@/lib/utils";

/** Where each origin's back link goes and how it reads after "Back to". */
export const TRIP_ORIGINS = {
  cancellations: { path: "/cancellations", label: "cancellations" },
  shame: { path: "/shame/trip", label: "worst trips" },
} as const;

/** A list a trip page can be opened from. */
export type TripOrigin = keyof typeof TRIP_ORIGINS;

/** The param naming the origin on a trip link. */
export const TRIP_ORIGIN_PARAM = "from";

/**
 * The origin list's own params a trip link carries so the way back lands on the
 * list as it was left: its window and its filters. None of them is a param the
 * trip page reads for itself (it reads its day as `d`).
 */
const ORIGIN_VIEW_PARAMS = ["window", "day", "period", "route", "mode", "school", "stage"] as const;

/**
 * Origin params the trip page reads for itself, carried under a name of their
 * own and renamed back for the way back: a plain `hours` would also narrow the
 * trip page's route board.
 */
const RENAMED_ORIGIN_PARAMS = { hours: "ohours" } as const;

/** What an origin param value may look like: a date, a slug, a mode or a short keyword. */
const SAFE_VALUE = /^[A-Za-z0-9_.,:-]{1,40}$/;

/**
 * The params a trip link from an origin list carries.
 * @param origin - The list the link is on.
 * @param view - That list's window and filter params; unset ones are left out.
 * @returns The params, for the trip link builder.
 */
export function tripOriginParams(
  origin: TripOrigin,
  view: Readonly<Record<string, string | null | undefined>> = {},
): Record<string, string> {
  const out: Record<string, string> = { [TRIP_ORIGIN_PARAM]: origin };
  for (const key of ORIGIN_VIEW_PARAMS) {
    const value = view[key];
    if (typeof value === "string" && SAFE_VALUE.test(value)) out[key] = value;
  }
  for (const [key, carried] of Object.entries(RENAMED_ORIGIN_PARAMS)) {
    const value = view[key];
    if (typeof value === "string" && SAFE_VALUE.test(value)) out[carried] = value;
  }
  return out;
}

/**
 * Read a trip page's `from` param into the back link it asks for.
 * @param params - The trip page's query params.
 * @returns The back link's href and label, or null when `from` is absent or not a known origin.
 */
export function tripOriginBack(
  params: Readonly<Record<string, string | string[] | undefined>>,
): { href: string; label: string } | null {
  const raw = params[TRIP_ORIGIN_PARAM];
  if (typeof raw !== "string" || !Object.hasOwn(TRIP_ORIGINS, raw)) return null;
  const origin = TRIP_ORIGINS[raw as TripOrigin];
  const query: Record<string, string> = {};
  for (const key of ORIGIN_VIEW_PARAMS) {
    const value = params[key];
    if (typeof value === "string" && SAFE_VALUE.test(value)) query[key] = value;
  }
  for (const [key, carried] of Object.entries(RENAMED_ORIGIN_PARAMS)) {
    const value = params[carried];
    if (typeof value === "string" && SAFE_VALUE.test(value)) query[key] = value;
  }
  return { href: buildHref(origin.path, query), label: origin.label };
}
