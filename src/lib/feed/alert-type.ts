// The kinds of service alert a rider tells apart, read from AT's GTFS-RT
// `effect`. Kept apart from at-alerts.ts, which reaches the database, so the
// client-side Type filter can import the list.

/** One alert kind, as the Type filter offers it and its `type` param spells it. */
export type AlertType =
  | "cancelled"
  | "closed"
  | "detour"
  | "stop-moved"
  | "delays"
  | "changed"
  | "accessibility"
  | "other";

/** Each kind's label in the Type filter, in the order the filter lists them. */
export const ALERT_TYPE_NAME: Readonly<Record<AlertType, string>> = {
  cancelled: "Trips cancelled",
  closed: "No service",
  detour: "Detours",
  "stop-moved": "Stops moved",
  delays: "Delays",
  changed: "Changed service",
  accessibility: "Accessibility",
  other: "Other notices",
};

/** Every kind, in filter order. */
export const ALERT_TYPES = Object.keys(ALERT_TYPE_NAME) as AlertType[];

/** The kind each GTFS-RT effect files under; an effect not listed is "other". */
const TYPE_OF_EFFECT: Readonly<Record<string, AlertType>> = {
  NO_SERVICE: "closed",
  DETOUR: "detour",
  STOP_MOVED: "stop-moved",
  SIGNIFICANT_DELAYS: "delays",
  REDUCED_SERVICE: "delays",
  MODIFIED_SERVICE: "changed",
  ADDITIONAL_SERVICE: "changed",
  ACCESSIBILITY_ISSUE: "accessibility",
};

/** The fields {@link alertType} reads, so this module needs no alert type from at-alerts.ts. */
interface TypedAlert {
  effect?: string;
  informed_entity: readonly { trip_id?: string }[];
}

/**
 * Whether every entity of an alert names one trip: AT's single-run
 * cancellation, which it files once per run.
 * @param alert - The alert.
 * @returns True for a trip-level alert.
 */
export function isTripAlert(alert: TypedAlert): boolean {
  return alert.informed_entity.length > 0 && alert.informed_entity.every((e) => e.trip_id);
}

/**
 * The kind an alert is. A trip-level alert is a cancelled trip whatever its
 * effect, since AT files those as NO_SERVICE alongside whole-stop closures and
 * a rider reads the two very differently.
 * @param alert - The alert.
 * @returns Its kind.
 */
export function alertType(alert: TypedAlert): AlertType {
  if (isTripAlert(alert)) return "cancelled";
  return (alert.effect && TYPE_OF_EFFECT[alert.effect]) || "other";
}

/**
 * Read the `type` param.
 * @param value - The raw param.
 * @returns The kind, or null for any other value (every kind).
 */
export function parseAlertType(value: string | null | undefined): AlertType | null {
  return ALERT_TYPES.find((t) => t === value) ?? null;
}
