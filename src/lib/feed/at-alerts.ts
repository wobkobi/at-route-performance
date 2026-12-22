// src/lib/feed/at-alerts.ts
// Types, fetchers and filters for AT's GTFS-RT service-alerts feed:
// fetches and normalises alerts (with retry and backoff), resolves the route a
// single-trip alert is about and the stop pages and modes every alert touches,
// then selects the ones relevant to a given route, a given stop, a given trip,
// a mode, a search or the whole network, and grades how loudly each should be
// presented.
import { FIVE_MINUTE_REVALIDATE } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import {
  foldQuery,
  isCodeQuery,
  searchWords,
  wordsMatch,
  type AlertSuggestion,
} from "@/lib/feed/alert-search";
import { isTripAlert } from "@/lib/feed/alert-type";
import { askOnce, atFetch, refusalReason } from "@/lib/feed/at-calls";
import { mapRouteType } from "@/lib/feed/at-static";
import { unstable_cache } from "@/lib/mem-cache";
import { MODES, modeOrBus, type Mode } from "@/lib/mode";
import { routeDisplayName, routeSlug } from "@/lib/route/slug";
import { STATION_PREFIX, stationId, stationName, type StationParts } from "@/lib/stop/station";
import { SEC_PER_DAY } from "@/lib/time/service-day";
import { isObj, retryDelay, sleep } from "@/lib/utils";

export interface AlertTranslation {
  text: string;
  language: string;
}

export interface AlertText {
  translation: AlertTranslation[];
}

/** Active period for an alert, expressed as Unix epoch seconds. */
export interface ActivePeriod {
  start?: number;
  end?: number;
}

export interface InformedEntity {
  agency_id?: string;
  route_id?: string;
  route_type?: number;
  stop_id?: string;
  /**
   * The one trip a trip-level alert names. AT sends a single-trip cancellation
   * as a trip entity alone, with no route: {@link resolveAlertRoutes} fills the
   * route in from the trip.
   */
  trip_id?: string;
}

/** A stop an alert names, as the page a rider opens: a platform's is its station's. */
export interface AlertStop {
  /** The stop page's id (`station:<parent>` for a platform). */
  id: string;
  /** The stop's name, or its station's for a platform. */
  name: string;
}

export interface ServiceAlert {
  id: string;
  active_period: ActivePeriod[];
  informed_entity: InformedEntity[];
  cause?: string;
  effect?: string;
  header_text?: AlertText;
  description_text?: AlertText;
  url?: AlertText;
  /** The stop pages the alert names ({@link resolveAlertStops}); absent until resolved. */
  stops?: AlertStop[];
  /**
   * The modes the alert touches ({@link alertModes}); empty for one naming no
   * route or mode, which every mode filter keeps. Absent until resolved.
   */
  modes?: Mode[];
  /**
   * For a fold of single-trip alerts ({@link foldTripAlerts}), the period of
   * each trip it stands for, earliest first. Absent on any other alert.
   */
  runs?: ActivePeriod[];
}

export interface AtServiceAlerts {
  header?: { timestamp?: number };
  alerts: ServiceAlert[];
}

/**
 * Returns the English translation from an `AlertText`, falling back to the
 * first available translation. Returns null when the field is absent or empty.
 * @param field - The alert text field to extract from.
 * @returns The English text string, or null when absent or empty.
 */
export function extractText(field?: AlertText): string | null {
  if (!field?.translation?.length) return null;
  const en = field.translation.find((t) => t.language === "en");
  const chosen = en ?? field.translation[0];
  return chosen?.text ?? null;
}

/**
 * Strip AT's verbose schedule-time bracket from alert header or description text.
 * AT appends " [Schedule Start: DD-MM-YYYY HH:MM:SS - Schedule End: ...]" which
 * is redundant when the `active_period` Unix timestamps are shown separately.
 * @param text - Raw alert text from the AT feed.
 * @returns Text with the bracket suffix removed and whitespace trimmed.
 */
export function cleanAlertHeader(text: string): string {
  return text.replace(/\s*\[Schedule Start:.*?\]\s*$/i, "").trim();
}

/** How loudly an alert should be presented. */
export type AlertSeverity = "severe" | "info";

/**
 * The badge each GTFS-RT `effect` gets, in capitals as status badges are.
 * OTHER_EFFECT, UNKNOWN_EFFECT and NO_EFFECT are left out: a badge reading
 * "other" tells a rider nothing the alert's own text does not.
 */
const EFFECT_LABEL: Readonly<Record<string, string>> = {
  NO_SERVICE: "NO SERVICE",
  REDUCED_SERVICE: "REDUCED SERVICE",
  SIGNIFICANT_DELAYS: "MAJOR DELAYS",
  DETOUR: "DETOUR",
  ADDITIONAL_SERVICE: "EXTRA SERVICE",
  MODIFIED_SERVICE: "CHANGED SERVICE",
  STOP_MOVED: "STOP MOVED",
  ACCESSIBILITY_ISSUE: "ACCESSIBILITY",
};

/**
 * An alert effect's badge label.
 * @param effect - AT's raw `effect` value ("NO_SERVICE"), if any.
 * @returns The label, or null for no effect or one that names nothing useful.
 */
export function alertEffectLabel(effect: string | undefined): string | null {
  return effect ? (EFFECT_LABEL[effect] ?? null) : null;
}

/**
 * GTFS-RT `effect` values that stop or substantially reroute a service. These
 * are the ones worth interrupting a reader for; everything else is a notice.
 */
const SEVERE_EFFECTS = new Set([
  "NO_SERVICE",
  "REDUCED_SERVICE",
  "SIGNIFICANT_DELAYS",
  "DETOUR",
  "STOP_MOVED",
]);

/**
 * Alert effects that mean a route is running somewhere other than its usual
 * path, or passing stops it would serve. AT files a skipped stop under any of
 * the first three ("Stop Skipped" alerts come as STOP_MOVED, NO_SERVICE and
 * DETOUR alike), so none of them is read as more specific than the others.
 */
export const REROUTE_EFFECTS: ReadonlySet<string> = new Set([
  "DETOUR",
  "STOP_MOVED",
  "NO_SERVICE",
  "MODIFIED_SERVICE",
]);

/**
 * How loudly to present an alert. The feed mixes line closures with routine
 * notices, and rendering both in the same alarm styling is what teaches people
 * to ignore the bar - so only a service-stopping effect gets the loud treatment.
 * An alert with no `effect` at all is a notice: AT leaves it unset on its
 * general-information entries.
 * @param alert - The alert to classify.
 * @returns "severe" for service-stopping effects, else "info".
 */
export function alertSeverity(alert: ServiceAlert): AlertSeverity {
  return alert.effect && SEVERE_EFFECTS.has(alert.effect) ? "severe" : "info";
}

/**
 * Whether any alert in a set warrants the loud treatment.
 * @param alerts - Alerts to check.
 * @returns True when at least one is severe.
 */
export function hasSevereAlert(alerts: ServiceAlert[]): boolean {
  return alerts.some((a) => alertSeverity(a) === "severe");
}

/**
 * Normalises the raw AT GTFS-RT service alerts response (handles the legacy
 * `response` envelope and maps `entity` > `alert` to typed {@link ServiceAlert} objects).
 * @param raw - Arbitrary JSON from the alerts endpoint.
 * @returns Normalised {@link AtServiceAlerts}.
 */
export function toServiceAlerts(raw: unknown): AtServiceAlerts {
  const root = isObj(raw) && isObj(raw.response) ? raw.response : raw;
  const entities: unknown[] = isObj(root) && Array.isArray(root.entity) ? root.entity : [];

  const alerts: ServiceAlert[] = [];
  for (const e of entities) {
    if (!isObj(e)) continue;
    const a = isObj(e.alert) ? e.alert : null;
    if (!a) continue;

    // Ids are usually strings; numeric ids still convert, but anything else
    // (objects, null) falls back to "" rather than "[object Object]".
    const id = typeof e.id === "string" ? e.id : typeof e.id === "number" ? String(e.id) : "";

    const active_period = Array.isArray(a.active_period)
      ? (a.active_period as unknown[]).filter(isObj).map((p) => ({
          start: typeof p.start === "number" ? p.start : undefined,
          end: typeof p.end === "number" ? p.end : undefined,
        }))
      : [];

    const informed_entity = Array.isArray(a.informed_entity)
      ? (a.informed_entity as unknown[]).filter(isObj).map((ie) => ({
          agency_id: typeof ie.agency_id === "string" ? ie.agency_id : undefined,
          route_id: typeof ie.route_id === "string" ? ie.route_id : undefined,
          route_type: typeof ie.route_type === "number" ? ie.route_type : undefined,
          stop_id: typeof ie.stop_id === "string" ? ie.stop_id : undefined,
          trip_id:
            isObj(ie.trip) && typeof ie.trip.trip_id === "string" ? ie.trip.trip_id : undefined,
        }))
      : [];

    alerts.push({
      id,
      active_period,
      informed_entity,
      cause: typeof a.cause === "string" ? a.cause : undefined,
      effect: typeof a.effect === "string" ? a.effect : undefined,
      header_text: isObj(a.header_text) ? (a.header_text as unknown as AlertText) : undefined,
      description_text: isObj(a.description_text)
        ? (a.description_text as unknown as AlertText)
        : undefined,
      url: isObj(a.url) ? (a.url as unknown as AlertText) : undefined,
    });
  }

  const header =
    isObj(root) && isObj(root.header) ? (root.header as { timestamp?: number }) : undefined;

  return { header, alerts };
}

/**
 * A versioned route id as AT writes it into alert text ("Route 195-203"). Only
 * the machine id form matches: a hyphen straight into digits. Letter-only
 * hyphen segments may come first, for a train line whose short name has its own
 * hyphen ("Route E-W-201"). The prose form ("Route 781 - Cenotaph Road") has
 * spaces round its hyphen, already carries the short name and is left be.
 */
const ROUTE_ID_IN_TEXT = /\bRoute ([A-Za-z0-9]+(?:-[A-Za-z]+)*-\d+)\b/g;

/**
 * The versioned route ids an alert's header and description name.
 * @param alert - The alert.
 * @returns The ids, in order of first mention, without repeats.
 */
export function routeIdsInText(alert: ServiceAlert): string[] {
  const text = [extractText(alert.header_text), extractText(alert.description_text)].join(" ");
  return [...new Set([...text.matchAll(ROUTE_ID_IN_TEXT)].map((m) => m[1] as string))];
}

/**
 * Rewrite every translation of an alert text field so a versioned route id
 * reads as the route's short name.
 * @param field - The text field, or undefined.
 * @param shortNames - Short name by versioned route id.
 * @returns The rewritten field, or undefined.
 */
function withShortNames(
  field: AlertText | undefined,
  shortNames: ReadonlyMap<string, string>,
): AlertText | undefined {
  if (!field?.translation) return field;
  return {
    ...field,
    translation: field.translation.map((t) => ({
      ...t,
      text: t.text.replace(ROUTE_ID_IN_TEXT, (whole, id: string) => {
        const name = shortNames.get(id);
        return name ? `Route ${name}` : whole;
      }),
    })),
  };
}

/**
 * Resolve the routes an alert is about, and name them the way a rider does. A single-trip
 * cancellation arrives as a trip entity with no route, so each takes its route from trip metadata or
 * else the route its header names. The header and description then use every known route's short name.
 * @param alert - The alert as normalised from the feed.
 * @param tripRoutes - Versioned route id by trip id, from trip metadata.
 * @param shortNames - Short name by versioned route id, for every route the alerts mention.
 * @returns The alert with trip entities routed and its text renamed.
 */
export function resolveAlertRoutes(
  alert: ServiceAlert,
  tripRoutes: ReadonlyMap<string, string>,
  shortNames: ReadonlyMap<string, string>,
): ServiceAlert {
  const named = routeIdsInText(alert).find((id) => shortNames.has(id));
  return {
    ...alert,
    informed_entity: alert.informed_entity.map((e) => {
      if (e.route_id || !e.trip_id) return e;
      const route_id = tripRoutes.get(e.trip_id) ?? named;
      return route_id ? { ...e, route_id } : e;
    }),
    header_text: withShortNames(alert.header_text, shortNames),
    description_text: withShortNames(alert.description_text, shortNames),
  };
}

/** A Stop row as the alert lookup reads it. */
export interface AlertStopRow extends StationParts {
  name: string;
  /** The number on the pole, to tell apart two stops an alert names alike. */
  code?: string | null;
}

/**
 * The stop pages an alert names, in the feed's order without repeats. AT names raw platforms, so a
 * platform becomes its station's page and a station's platforms collapse to one link. A stop the Stop
 * table lacks is left out; two stops with one name carry their pole numbers.
 * @param alert - The alert.
 * @param rows - Stop rows by stop id.
 * @param parents - Stop ids that are a station themselves (another stop names them as its parent).
 * @returns The stop pages.
 */
export function resolveAlertStops(
  alert: ServiceAlert,
  rows: ReadonlyMap<string, AlertStopRow>,
  parents: ReadonlySet<string>,
): AlertStop[] {
  const pages = new Map<string, AlertStop & { code?: string | null }>();
  for (const { stop_id } of alert.informed_entity) {
    const row = stop_id ? rows.get(stop_id) : undefined;
    if (!stop_id || !row) continue;
    const parent = parents.has(stop_id);
    const id = parent ? `${STATION_PREFIX}${stop_id}` : stationId(stop_id, row.name, row);
    if (pages.has(id)) continue;
    const own = parent || id === stop_id;
    pages.set(id, {
      id,
      name: own ? row.name : stationName(row.name, row),
      code: own ? row.code : null,
    });
  }
  const named = [...pages.values()];
  return named.map(({ id, name, code }) =>
    code && named.filter((p) => p.name === name).length > 1
      ? { id, name: `${name} (${code})` }
      : { id, name },
  );
}

/**
 * The modes an alert touches: each named route's, each `route_type`'s, and the
 * modes of the routes serving each stop it names. Empty for an alert naming
 * none of these (a network-wide notice, or a stop no stored pattern covers).
 * @param alert - The alert, with trip entities already routed ({@link resolveAlertRoutes}).
 * @param routeModes - Mode by versioned route id.
 * @param stopModes - Modes of the routes serving each stop id; omit to read routes alone.
 * @returns The modes, in {@link MODES} order.
 */
export function alertModes(
  alert: ServiceAlert,
  routeModes: ReadonlyMap<string, Mode>,
  stopModes: ReadonlyMap<string, ReadonlySet<Mode>> = new Map(),
): Mode[] {
  const found = new Set<Mode>();
  for (const e of alert.informed_entity) {
    const mode = e.route_id ? routeModes.get(e.route_id) : undefined;
    if (mode) found.add(mode);
    if (e.route_type != null) found.add(mapRouteType(e.route_type));
    for (const m of stopModes.get(e.stop_id ?? "") ?? []) found.add(m);
  }
  return MODES.filter((m) => found.has(m));
}

/**
 * Fold AT's one-alert-per-run trip alerts into one alert per route. AT files every cancelled run as
 * its own alert with the same header and effect, so a bad afternoon on a line lists as a stack of
 * cards differing only in their times. Trip alerts sharing effect, cleaned header and routes become
 * one: the first one's id and text, every member's entities and periods, and `runs` holding each
 * member's period ({@link alertPeriodToShow}) earliest first. A fold sits where its first member
 * was; a lone trip alert and every other alert pass through untouched.
 * @param alerts - The alerts, already split into running or coming up so a fold never mixes the two.
 * @param now - Point in time each member's period is picked for.
 * @returns The alerts with trip alerts folded.
 */
export function foldTripAlerts(
  alerts: readonly ServiceAlert[],
  now: Date = new Date(),
): ServiceAlert[] {
  const groups = new Map<string, ServiceAlert[]>();
  const order: (ServiceAlert | string)[] = [];
  for (const a of alerts) {
    if (!isTripAlert(a)) {
      order.push(a);
      continue;
    }
    const header = cleanAlertHeader(extractText(a.header_text) ?? "");
    const routes = alertRouteIds(a).map(routeSlug).sort().join(",");
    const key = `${a.effect ?? ""}|${header}|${routes}`;
    const group = groups.get(key);
    if (group) group.push(a);
    else {
      groups.set(key, [a]);
      order.push(key);
    }
  }
  return order.map((entry) => {
    if (typeof entry !== "string") return entry;
    const group = groups.get(entry) ?? [];
    const first = group[0] as ServiceAlert;
    if (group.length === 1) return first;
    const runs = group
      .map((a) => alertPeriodToShow(a, now) ?? {})
      .sort((x, y) => (x.start ?? Infinity) - (y.start ?? Infinity));
    return {
      ...first,
      informed_entity: group.flatMap((a) => a.informed_entity),
      active_period: group.flatMap((a) => a.active_period),
      runs,
    };
  });
}

/**
 * The modes of the routes serving each stop, for {@link alertModes}: a stop's own patterns, or for a
 * station its platforms' patterns. School routes have no stored pattern, so a stop only they serve
 * matches none: if it is a lone pole (no station above or below it) it reads as a bus stop, since
 * every train platform and ferry pier sits under a station. Any other unmatched stop is left out.
 * @param stopIds - The stop ids the alerts name.
 * @param platformsOf - Platform ids by station id, for a named station.
 * @param lonePoles - The named stops with no parent station and no platforms of their own.
 * @param patterns - Each route's stored stopping patterns.
 * @param routeModes - Mode by versioned route id.
 * @returns The modes by stop id.
 */
export function servingModes(
  stopIds: readonly string[],
  platformsOf: ReadonlyMap<string, readonly string[]>,
  lonePoles: ReadonlySet<string>,
  patterns: readonly { id: string; variants: readonly { stopIds: readonly string[] }[] }[],
  routeModes: ReadonlyMap<string, Mode>,
): Map<string, Set<Mode>> {
  const modesAt = new Map<string, Set<Mode>>();
  for (const p of patterns) {
    const mode = routeModes.get(p.id);
    if (!mode) continue;
    for (const v of p.variants) {
      for (const id of v.stopIds) {
        const set = modesAt.get(id) ?? new Set<Mode>();
        set.add(mode);
        modesAt.set(id, set);
      }
    }
  }
  const out = new Map<string, Set<Mode>>();
  for (const id of stopIds) {
    const found = new Set<Mode>();
    for (const s of [id, ...(platformsOf.get(id) ?? [])]) {
      for (const m of modesAt.get(s) ?? []) found.add(m);
    }
    if (found.size === 0 && lonePoles.has(id)) found.add("BUS");
    if (found.size > 0) out.set(id, found);
  }
  return out;
}

/**
 * The lookups every alert needs, run once over the whole feed: the route of each unrouted trip entity
 * ({@link resolveAlertRoutes}), route short names and modes, and the stop rows ({@link resolveAlertStops},
 * {@link alertModes}). Best-effort: a failed lookup leaves the alerts as sent, and a trip-level alert
 * stays off the banner either way ({@link networkWideAlerts}).
 * @param alerts - The alerts to resolve.
 * @returns The alerts, resolved where the lookups allow.
 */
async function resolveFeed(alerts: ServiceAlert[]): Promise<ServiceAlert[]> {
  const tripIds = [
    ...new Set(
      alerts.flatMap((a) =>
        a.informed_entity.flatMap((e) => (e.trip_id && !e.route_id ? [e.trip_id] : [])),
      ),
    ),
  ];
  const stopIds = [
    ...new Set(alerts.flatMap((a) => a.informed_entity.flatMap((e) => e.stop_id ?? []))),
  ];
  try {
    const metas =
      tripIds.length > 0
        ? await prisma.tripMeta.findMany({
            where: { id: { in: tripIds } },
            select: { id: true, routeId: true },
          })
        : [];
    const tripRoutes = new Map(metas.flatMap((m) => (m.routeId ? [[m.id, m.routeId]] : [])));
    // A station's patterns list its platforms, so a named station also looks
    // its platforms up, to tell a train station from a bus stop.
    const [stops, children] = await Promise.all([
      stopIds.length > 0
        ? prisma.stop.findMany({
            where: { id: { in: stopIds } },
            select: { id: true, name: true, code: true, parentStation: true, platformCode: true },
          })
        : [],
      stopIds.length > 0
        ? prisma.stop.findMany({
            where: { parentStation: { in: stopIds } },
            select: { id: true, parentStation: true },
          })
        : [],
    ]);
    const platformsOf = new Map<string, string[]>();
    for (const c of children) {
      if (c.parentStation)
        platformsOf.set(c.parentStation, [...(platformsOf.get(c.parentStation) ?? []), c.id]);
    }
    const patternStops = [...new Set([...stopIds, ...children.map((c) => c.id)])];
    const patterns =
      patternStops.length > 0
        ? await prisma.routePattern.findMany({
            where: { variants: { some: { stopIds: { hasSome: patternStops } } } },
            select: { id: true, variants: { select: { stopIds: true } } },
          })
        : [];
    const mentioned = [
      ...new Set([
        ...tripRoutes.values(),
        ...alerts.flatMap(routeIdsInText),
        ...alerts.flatMap((a) => a.informed_entity.flatMap((e) => e.route_id ?? [])),
        ...patterns.map((p) => p.id),
      ]),
    ];
    const routes =
      mentioned.length > 0
        ? await prisma.route.findMany({
            where: { id: { in: mentioned } },
            select: { id: true, shortName: true, mode: true },
          })
        : [];
    const shortNames = new Map(
      routes.map((r) => [r.id, routeDisplayName({ ...r, routeId: r.id })]),
    );
    const routeModes = new Map(routes.map((r) => [r.id, modeOrBus(r.mode)]));
    const stopRows = new Map(stops.map((s) => [s.id, s]));
    const parents = new Set(platformsOf.keys());
    const lonePoles = new Set(
      stops.filter((s) => !s.parentStation && !platformsOf.has(s.id)).map((s) => s.id),
    );
    const stopModes = servingModes(stopIds, platformsOf, lonePoles, patterns, routeModes);
    return alerts.map((a) => {
      const routed = resolveAlertRoutes(a, tripRoutes, shortNames);
      return {
        ...routed,
        stops: resolveAlertStops(routed, stopRows, parents),
        modes: alertModes(routed, routeModes, stopModes),
      };
    });
  } catch (err) {
    console.warn(
      "[AT-ALERTS] Route and stop lookup failed",
      err instanceof Error ? err.message : err,
    );
    return alerts;
  }
}

/**
 * How long a failed alerts read stands: two tries every ten minutes is the same rate
 * as one every five, so an AT outage costs no more calls than a normal day.
 */
const ALERTS_FAILURE_HOLD_MS = 10 * 60_000;

const DEFAULT_ALERTS_URL = "https://api.at.govt.nz/realtime/legacy/servicealerts";

/**
 * Fetch Auckland Transport GTFS-RT service alerts (JSON) with retry logic for
 * 429s and 5xx errors.
 * @param retries - Number of retry attempts (default: 1).
 * @returns Parsed and normalised alerts feed.
 * @throws {Error} If all retries are exhausted or a non-retryable error occurs.
 */
async function fetchAlerts(retries = 1): Promise<AtServiceAlerts> {
  const url = process.env.AT_ALERTS_URL ?? DEFAULT_ALERTS_URL;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await atFetch(url, "alerts");

      // Retry rate limiting (429) and transient server errors (5xx) with backoff
      if (res.status === 429 || res.status >= 500) {
        const backoffMs = retryDelay(attempt);
        console.warn(
          `[AT-ALERTS] ${res.status} ${res.statusText}. Retrying in ${backoffMs}ms... (attempt ${attempt + 1}/${retries + 1})`,
        );
        if (attempt < retries) {
          await sleep(backoffMs);
          continue;
        }
        throw new Error(`AT Alerts API ${res.status} after ${retries + 1} attempts`);
      }

      if (!res.ok) {
        throw new Error(`AT Alerts API ${res.status} ${res.statusText}${await refusalReason(res)}`);
      }

      const raw: unknown = await res.json();
      return toServiceAlerts(raw);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      // Retry once on timeout or network errors from the first attempt
      if (
        attempt === 0 &&
        (lastError.name === "TimeoutError" || lastError.message.includes("fetch"))
      ) {
        console.warn(`[AT-ALERTS] ${lastError.message}. Retrying once...`);
        await sleep(retryDelay(attempt));
        continue;
      }

      throw lastError;
    }
  }

  throw lastError ?? new Error("AT Alerts fetch failed");
}

/**
 * Returns true when `alert` is active at `now`.
 * An alert with an empty `active_period` array is indefinitely active per the GTFS-RT spec.
 * @param alert - The alert to check.
 * @param now - Point in time to test (defaults to the current time).
 * @returns True when the alert is active at `now`.
 */
export function isAlertActive(alert: ServiceAlert, now: Date = new Date()): boolean {
  if (alert.active_period.length === 0) return true;
  const ts = Math.floor(now.getTime() / 1000);
  return alert.active_period.some((p) => {
    const start = p.start ?? -Infinity;
    const end = p.end ?? Infinity;
    return ts >= start && ts <= end;
  });
}

/**
 * How far ahead an alert counts as coming up. A week reaches the weekend
 * closure AT announces on the Monday, without listing every recurring notice
 * booked months out.
 */
export const UPCOMING_HORIZON_SEC = 7 * SEC_PER_DAY;

/**
 * The next period of an alert that has yet to start at `now`, or null when
 * none does. AT books a recurring disruption (a nightly detour, a weekend stop
 * closure) as one alert with a period per occurrence, so between occurrences
 * the next one is what a rider needs.
 * @param alert - The alert.
 * @param now - Point in time to measure from (defaults to the current time).
 * @returns The earliest future period, or null.
 */
export function nextAlertPeriod(alert: ServiceAlert, now: Date = new Date()): ActivePeriod | null {
  const ts = Math.floor(now.getTime() / 1000);
  let next: ActivePeriod | null = null;
  for (const p of alert.active_period) {
    if (p.start !== undefined && p.start > ts && (next === null || p.start < next.start!)) next = p;
  }
  return next;
}

/**
 * Whether an alert is not running at `now` but has a period starting within
 * {@link UPCOMING_HORIZON_SEC}.
 * @param alert - The alert.
 * @param now - Point in time to test (defaults to the current time).
 * @returns True when the alert is coming up.
 */
export function isAlertUpcoming(alert: ServiceAlert, now: Date = new Date()): boolean {
  if (isAlertActive(alert, now)) return false;
  const next = nextAlertPeriod(alert, now);
  return next !== null && next.start! - now.getTime() / 1000 <= UPCOMING_HORIZON_SEC;
}

/**
 * The period to show for an alert: the one running at `now`, else the next to
 * come, else the first the feed lists. Showing the first outright would date a
 * recurring alert by an occurrence weeks gone.
 * @param alert - The alert.
 * @param now - Point in time to measure from (defaults to the current time).
 * @returns The period, or undefined for an alert with none.
 */
export function alertPeriodToShow(
  alert: ServiceAlert,
  now: Date = new Date(),
): ActivePeriod | undefined {
  const ts = Math.floor(now.getTime() / 1000);
  return (
    alert.active_period.find((p) => ts >= (p.start ?? -Infinity) && ts <= (p.end ?? Infinity)) ??
    nextAlertPeriod(alert, now) ??
    alert.active_period[0]
  );
}

/** The feed split by when: running now, and coming up soonest first. */
interface AlertSnapshot {
  active: ServiceAlert[];
  upcoming: ServiceAlert[];
}

/**
 * Cached snapshot of the alerts running now and coming up (300s TTL), with routes, stop pages and modes
 * resolved ({@link resolveFeed}). The TTL keeps AT calls well within the weekly quota, since alerts are
 * entered manually. One fetch serves both lists.
 * @returns The two lists.
 */
function getAlertSnapshot(): Promise<AlertSnapshot> {
  return unstable_cache(
    async () => {
      const feed = await askOnce("alerts", ALERTS_FAILURE_HOLD_MS, () => fetchAlerts());
      const now = new Date();
      const resolved = await resolveFeed(
        feed.alerts.filter((a) => isAlertActive(a, now) || isAlertUpcoming(a, now)),
      );
      // Fold each list on its own, so a fold never mixes a running trip with one to come.
      const upcoming = foldTripAlerts(
        resolved.filter((a) => !isAlertActive(a, now)),
        now,
      );
      /**
       * When an upcoming alert next starts, for the soonest-first sort.
       * @param a - The alert.
       * @returns Its next start, Unix seconds.
       */
      const startOf = (a: ServiceAlert): number => nextAlertPeriod(a, now)?.start ?? Infinity;
      return {
        active: foldTripAlerts(
          resolved.filter((a) => isAlertActive(a, now)),
          now,
        ),
        upcoming: upcoming.sort((a, b) => startOf(a) - startOf(b)),
      };
    },
    ["service-alerts-v4"],
    { revalidate: FIVE_MINUTE_REVALIDATE },
  )();
}

/**
 * The service alerts running now, from the cached snapshot ({@link getAlertSnapshot}).
 * Checked again here, since a snapshot AT will not refresh can outlast its alerts.
 * @returns Active {@link ServiceAlert} array.
 */
export async function getServiceAlerts(): Promise<ServiceAlert[]> {
  return (await getAlertSnapshot()).active.filter((a) => isAlertActive(a));
}

/**
 * The service alerts coming up within {@link UPCOMING_HORIZON_SEC}, soonest
 * first, from the same cached snapshot as {@link getServiceAlerts}.
 * @returns Upcoming {@link ServiceAlert} array.
 */
export async function getUpcomingAlerts(): Promise<ServiceAlert[]> {
  return (await getAlertSnapshot()).upcoming;
}

/**
 * Returns alerts that affect at least one of the given route ids. The feed's
 * `informed_entity.route_id` carries AT's GTFS feed-version suffix (e.g.
 * "NX1-202409") while callers pass version-stripped slugs, so both sides are
 * normalised through {@link routeSlug} before comparing.
 * @param alerts - Pool of alerts to filter.
 * @param routeIds - Route ids or slugs to match against informed entities.
 * @returns Alerts that affect at least one of the given routes.
 */
export function alertsForRoute(alerts: ServiceAlert[], routeIds: string[]): ServiceAlert[] {
  const set = new Set(routeIds.map(routeSlug));
  return alerts.filter((a) =>
    a.informed_entity.some((e) => e.route_id !== undefined && set.has(routeSlug(e.route_id))),
  );
}

/**
 * Returns alerts that affect any of the given stops. Takes a list because a train station is one page
 * backed by several GTFS stops; the feed names raw platforms, and the station page's own id matches
 * through the stop pages the alert resolved to ({@link resolveAlertStops}).
 * @param alerts - Pool of alerts to filter.
 * @param stopIds - Raw GTFS stop ids and stop page ids to match.
 * @returns Alerts that affect at least one of the given stops.
 */
export function alertsForStop(alerts: ServiceAlert[], stopIds: string[]): ServiceAlert[] {
  const set = new Set(stopIds);
  return alerts.filter(
    (a) =>
      a.informed_entity.some((e) => e.stop_id !== undefined && set.has(e.stop_id)) ||
      (a.stops ?? []).some((s) => set.has(s.id)),
  );
}

/**
 * Returns the alerts that apply to one running trip: a route-level alert on its
 * route, or a trip-level alert naming the trip itself. Another trip's alert on
 * the same route is left out - one cancelled run says nothing about the next.
 * @param alerts - Pool of alerts to filter.
 * @param routeId - The versioned route id the trip runs on.
 * @param tripId - The trip.
 * @returns Alerts that apply to the trip.
 */
export function alertsForTrip(
  alerts: readonly ServiceAlert[],
  routeId: string,
  tripId: string,
): ServiceAlert[] {
  return alerts.filter((a) =>
    a.informed_entity.some(
      (e) => e.route_id === routeId && (e.trip_id === undefined || e.trip_id === tripId),
    ),
  );
}

/**
 * Returns network-wide alerts: those whose informed entities carry no route, stop, trip or route-type
 * constraint. Agency-level entities are allowed. `route_id`, `route_type`, `stop_id` or `trip_id` on
 * ANY entity puts the alert on those pages instead, even when its route could not be resolved.
 * @param alerts - Pool of alerts to filter.
 * @returns Alerts with no route, stop, trip, or route-type constraints.
 */
export function networkWideAlerts(alerts: ServiceAlert[]): ServiceAlert[] {
  return alerts.filter(isNetworkWide);
}

/**
 * Whether an alert names no route, stop, trip or mode ({@link networkWideAlerts}).
 * @param alert - The alert.
 * @returns True for a network-wide alert.
 */
export function isNetworkWide(alert: ServiceAlert): boolean {
  return alert.informed_entity.every(
    (e) => !e.route_id && e.route_type == null && !e.stop_id && !e.trip_id,
  );
}

/**
 * The routes an alert names, one versioned id per route page: two feed versions
 * of a route share a slug and a page, so the first one named stands for both.
 * @param alert - The alert.
 * @returns The route ids, in the feed's order.
 */
export function alertRouteIds(alert: ServiceAlert): string[] {
  const bySlug = new Map<string, string>();
  for (const { route_id } of alert.informed_entity) {
    if (route_id && !bySlug.has(routeSlug(route_id))) bySlug.set(routeSlug(route_id), route_id);
  }
  return [...bySlug.values()];
}

/**
 * The alerts a mode filter keeps: those touching the mode, and those touching
 * no mode at all (a network-wide notice, or stops alone), which concern every
 * rider.
 * @param alerts - The alerts.
 * @param mode - The mode, or null for every alert.
 * @returns The alerts kept, in their order.
 */
export function alertsForMode(alerts: readonly ServiceAlert[], mode: Mode | null): ServiceAlert[] {
  if (!mode) return [...alerts];
  return alerts.filter((a) => !a.modes?.length || a.modes.includes(mode));
}

/**
 * How widely an alert reaches, for {@link rankAlerts}: network-wide first, then
 * a route or stop alert, then one about a single trip (a lone cancellation
 * leaves the trips around it running).
 * @param alert - The alert.
 * @returns 0, 1 or 2, widest first.
 */
function alertScope(alert: ServiceAlert): number {
  if (isNetworkWide(alert)) return 0;
  return alert.informed_entity.every((e) => e.trip_id) ? 2 : 1;
}

/**
 * Alerts in the order a reader should meet them: service-stopping ones first
 * ({@link alertSeverity}), then the widest reaching ({@link alertScope}), then
 * the one naming the most routes. Ties keep the feed's order.
 * @param alerts - The alerts.
 * @returns A sorted copy.
 */
export function rankAlerts(alerts: readonly ServiceAlert[]): ServiceAlert[] {
  return [...alerts].sort(
    (a, b) =>
      Number(alertSeverity(b) === "severe") - Number(alertSeverity(a) === "severe") ||
      alertScope(a) - alertScope(b) ||
      alertRouteIds(b).length - alertRouteIds(a).length,
  );
}

/**
 * Whether an alert matches a search over its header, description, route codes
 * and stop names, each field on its own so a query never runs across two.
 * - A code ("O-W", "25B", "7320"; see {@link isCodeQuery}), or any route code
 *   in `codes` ("OUT", "WEST"), has to be one of the alert's route codes or
 *   whole words in its text, since a short code like "ow" sits inside many
 *   words ("following", "now") and "out" starts "outbound".
 * - Anything else matches from the start of a word and may run on across the
 *   words after it ({@link wordsMatch}), so "victoria st" finds "Victoria
 *   Street", "tamaki" finds "Tāmaki" and "city link" finds "CityLink".
 * @param alert - The alert.
 * @param q - The search text; blank matches every alert.
 * @param codes - Route codes known to the page, folded by {@link foldQuery}, so
 *   a code of letters alone still counts as a code.
 * @returns True when the alert matches.
 */
export function alertMatches(
  alert: ServiceAlert,
  q: string,
  codes: ReadonlySet<string> = new Set(),
): boolean {
  const query = foldQuery(q);
  if (!query) return true;
  const routes = alertRouteIds(alert).map(routeSlug);
  const fields = [
    extractText(alert.header_text) ?? "",
    extractText(alert.description_text) ?? "",
    ...routes,
    ...(alert.stops ?? []).map((s) => s.name),
  ].map(searchWords);
  if (routes.some((r) => foldQuery(r) === query)) return true;
  const code = isCodeQuery(q) || codes.has(query);
  return fields.some((w) => wordsMatch(w, query, code));
}

/**
 * The routes and stops the alerts search box can suggest: every route code and
 * stop name on the alerts given, each counted once per alert that names it.
 * @param alerts - The alerts in view, before any search.
 * @returns The candidates, for the search box to narrow as the reader types.
 */
export function alertSuggestionCandidates(alerts: readonly ServiceAlert[]): AlertSuggestion[] {
  const counts = new Map<string, AlertSuggestion>();
  /**
   * Count one route or stop for one alert.
   * @param kind - Route or stop.
   * @param text - Its code or name.
   */
  const add = (kind: AlertSuggestion["kind"], text: string): void => {
    const key = `${kind}|${text}`;
    const had = counts.get(key);
    if (had) had.count += 1;
    else counts.set(key, { kind, text, count: 1 });
  };
  for (const a of alerts) {
    for (const r of new Set(alertRouteIds(a).map(routeSlug))) add("route", r);
    for (const name of new Set((a.stops ?? []).map((s) => s.name))) add("stop", name);
  }
  return [...counts.values()];
}
