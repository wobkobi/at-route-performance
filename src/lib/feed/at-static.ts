// src/lib/feed/at-static.ts
// Client for AT's GTFS v3 JSON:API static feed (routes, stops,
// trips, stoptimes). Wraps the JSON:API envelope with a fetcher that retries
// 429/5xx and network/timeout errors on exponential backoff, follows
// `links.next` to flatten paginated collections (with a hard guard against a
// runaway pager), and maps GTFS `route_type` onto the project's mode enum.

import { atFetch, type AtCallSource } from "@/lib/feed/at-calls";
import type { Mode } from "@/lib/mode";
import { retryDelay, sleep } from "@/lib/utils";

// Base URL for AT GTFS v3 JSON:API.
const AT_V3 = "https://api.at.govt.nz/gtfs/v3";

const MAX_ATTEMPTS = 4;

// JSON:API envelope.
export interface JsonApi<T> {
  data: Array<{ id: string; type: string; attributes: T }>;
  links?: { next?: string | null };
}

// GTFS route attributes (subset).
export interface RouteAttr {
  route_id: string;
  /** The operator's code in AT's agency list: "NZB", "RTH". */
  agency_id?: string | null;
  route_short_name?: string | null;
  route_long_name: string;
  route_type: number;
  route_color?: string | null;
  route_text_color?: string | null;
}

// GTFS stop attributes (subset).
export interface StopAttr {
  stop_id: string;
  stop_code?: string | null;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
  /** GTFS location_type: 0 (or absent) is a boardable stop, 1 a parent station. */
  location_type?: number | null;
  /** The parent station's stop_id, on a platform or bus/ferry pole. */
  parent_station?: string | null;
  /** The platform or pole label at that station: "1", "2B", "A". */
  platform_code?: string | null;
}

/**
 * An AT v3 response that was not OK, carrying the status so a caller can branch
 * on the code. The message holds the request URL for the log, and a URL can
 * contain digits that read as a status - a stop id of "1404", a trip id with
 * "500" in it - so testing the message for a code is not safe.
 */
export class AtHttpError extends Error {
  readonly status: number;

  /**
   * Build the error for one failed AT response.
   * @param status - Status AT answered with.
   * @param url - Request URL, kept in the message.
   */
  constructor(status: number, url: string) {
    super(`AT v3 ${status} ${url}`);
    this.name = "AtHttpError";
    this.status = status;
  }
}

/**
 * Fetch an absolute AT v3 URL as JSON:API, retrying 429/5xx and network/timeout
 * errors with exponential backoff (1s, 2s, 4s; capped at 60s).
 * @template T - Payload attribute type.
 * @param url - Absolute request URL.
 * @param source - What the call is for.
 * @returns Parsed JSON:API response.
 * @throws {AtHttpError} On a non-retryable status or once attempts are exhausted.
 */
async function fetchJson<T>(url: string, source: AtCallSource): Promise<JsonApi<T>> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const res = await atFetch(url, source, "application/vnd.api+json");

      if (res.status === 429 || res.status >= 500) {
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(retryDelay(attempt));
          continue;
        }
        throw new AtHttpError(res.status, url);
      }
      if (!res.ok) throw new AtHttpError(res.status, url);
      return (await res.json()) as JsonApi<T>;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const retryable = lastError.name === "TimeoutError" || lastError.message.includes("fetch");
      if (retryable && attempt < MAX_ATTEMPTS - 1) {
        await sleep(retryDelay(attempt));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError ?? new Error("AT v3 fetch failed");
}

/**
 * GET helper for AT v3 JSON:API.
 * @template T - Payload attribute type.
 * @param path - Resource path, e.g. "/routes".
 * @param qs - Optional query params.
 * @param source - What the call is for: a page unless the nightly sync asks.
 * @returns Parsed JSON:API response.
 */
export async function getJson<T>(
  path: string,
  qs?: Record<string, string | number | undefined>,
  source: AtCallSource = "timetable",
): Promise<JsonApi<T>> {
  const q = new URLSearchParams();
  if (qs) for (const [k, v] of Object.entries(qs)) if (v !== undefined) q.set(k, String(v));
  return fetchJson<T>(`${AT_V3}${path}${q.size ? `?${q}` : ""}`, source);
}

/**
 * Fetch every page of a JSON:API collection by following `links.next`.
 * @template T - Payload attribute type.
 * @param path - Resource path, e.g. "/routes".
 * @param qs - Optional query params for the first request.
 * @param source - What the calls are for: a page unless the nightly sync asks.
 * @returns Flattened attributes from all pages.
 */
export async function fetchAll<T>(
  path: string,
  qs?: Record<string, string | number | undefined>,
  source: AtCallSource = "timetable",
): Promise<T[]> {
  const out: T[] = [];
  let page = await getJson<T>(path, qs, source);
  out.push(...page.data.map((d) => d.attributes));

  let next = page.links?.next ?? null;
  let guard = 0;
  while (next && guard++ < 1000) {
    const url = next.startsWith("http") ? next : `${AT_V3}${next}`;
    page = await fetchJson<T>(url, source);
    out.push(...page.data.map((d) => d.attributes));
    next = page.links?.next ?? null;
  }
  return out;
}

/**
 * Fetch all routes (following pagination).
 * @returns Route attributes array.
 */
export async function fetchRoutes(): Promise<RouteAttr[]> {
  return fetchAll<RouteAttr>("/routes", undefined, "sync");
}

/**
 * Fetch all stops for a service date (following pagination).
 * @param date - Service date YYYY-MM-DD. Defaults to the API default.
 * @returns Stop attributes array.
 */
export async function fetchStops(date?: string): Promise<StopAttr[]> {
  return fetchAll<StopAttr>("/stops", { "filter[date]": date }, "sync");
}

/**
 * Map GTFS route_type to project mode enum.
 * 2 > TRAIN, 3 > BUS, 4 > FERRY, else BUS.
 * @param routeType - GTFS route_type.
 * @returns Mapped mode.
 */
export function mapRouteType(routeType: number): Mode {
  if (routeType === 2) return "TRAIN";
  if (routeType === 4) return "FERRY";
  return "BUS";
}
