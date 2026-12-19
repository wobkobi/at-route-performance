// scripts/scheduler.ts
// The ingest scheduler: POSTs each ingest endpoint on its schedule, in Auckland
// local time, with the CRON_SECRET bearer. Runs as its own container from the
// app image (`node scheduler.ts`, Node strips the types), and its requests
// never leave the NAS. Ingest jobs go to the collector, a copy of the app in a
// separate TrueNAS app from the website that the tunnel cannot reach, so the
// public site going down never stops collection. Only the cache warm goes to
// the site, through its host port.
// Node builtins only: the runtime image has no node_modules for it to import.
//
// Env: APP_URL (collector, default http://collector:3000), WARM_URL (public
// site, default http://10.0.0.53:3010, the NAS's LAN address and the site's
// published port), CRON_SECRET (required).

import { pathToFileURL } from "node:url";

// Not NZ_TZ from src/lib/time: this file runs alone in the container, with no src to import.
// eslint-disable-next-line no-restricted-syntax
const TZ = "Pacific/Auckland";
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** One scheduled endpoint: every `every` minutes, or daily at `at` local time. */
export interface Job {
  path: string;
  /** Fires every this many minutes of the local hour, starting at `offset`. */
  every?: number;
  /** Minutes past the hour the `every` count starts from, default 0. */
  offset?: number;
  /** Fires once a day at this Auckland wall-clock time, "HH:MM". */
  at?: string;
  /**
   * Sent to the public site instead of the collector. Only the cache warm: it
   * fills the Data Cache of whichever server answers, and readers hit the site.
   */
  site?: true;
}

/**
 * The schedule, documented in docs/cron-setup.md. The daily jobs are listed in
 * the order they must run: cleanup deletes what the aggregate reads, so it has
 * to follow it.
 */
export const JOBS: readonly Job[] = [
  { path: "/api/ingest/at", every: 2 },
  // Between the live polls, which it shares a lease with.
  { path: "/api/ingest/backup", every: 2, offset: 1 },
  { path: "/api/ingest/gtfs/sync", at: "02:00" },
  { path: "/api/ingest/gtfs/shapes", at: "02:10" },
  { path: "/api/ingest/aggregate", at: "02:30" },
  { path: "/api/ingest/cleanup", at: "03:00" },
  { path: "/api/warm", at: "04:10", site: true },
];

/**
 * How late a daily job may still fire. Covers a container restart across a
 * job's minute; a scheduler down for longer leaves the job to the next night
 * rather than firing it at some arbitrary hour. A restart can also repeat a job
 * that ran just before it, since the fired set lives in memory; every daily job
 * upserts or is version-gated, so a second run costs time and nothing else.
 */
const CATCH_UP_MS = 30 * MINUTE_MS;

/**
 * How long to wait on a response. The realtime poll holds its writes at 80s
 * (POLL_BUDGET_MS) and finishes soon after; the slow jobs answer 202 at once.
 */
const TIMEOUT_MS = 150_000;

const clockFormat = new Intl.DateTimeFormat("en-NZ", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const offsetFormat = new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, timeZoneName: "longOffset" });

/** Auckland's wall clock at one instant. */
export interface LocalClock {
  /** "YYYY-MM-DD". */
  day: string;
  /** "HH:MM", 24-hour. */
  hhmm: string;
  minute: number;
}

/**
 * Auckland's wall clock at `instant`.
 * @param instant - Epoch ms.
 * @returns The local date, time and minute.
 */
export function localClock(instant: number): LocalClock {
  const p = Object.fromEntries(
    clockFormat.formatToParts(new Date(instant)).map((x) => [x.type, x.value]),
  );
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    hhmm: `${p.hour}:${p.minute}`,
    minute: Number(p.minute),
  };
}

/**
 * Auckland's UTC offset at `instant`, read from the "GMT+13:00" form Intl gives.
 * @param instant - Epoch ms.
 * @returns The offset in minutes east of UTC.
 */
function offsetMinutes(instant: number): number {
  const name = offsetFormat.formatToParts(new Date(instant)).find((x) => x.type === "timeZoneName");
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name?.value ?? "");
  if (!m) return 0; // Bare "GMT": the zone is on UTC.
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * The instant Auckland's clock reads `hhmm` on `day`. When clocks go back, the repeated
 * hour takes its first occurrence ({@link dueJobs} dedupes a second firing); when they go
 * forward, the skipped hour uses the pre-change offset, so 02:30 becomes 03:30.
 * Candidate offsets come from a day either side, the only two around any transition.
 * @param day - Local date, "YYYY-MM-DD".
 * @param hhmm - Local time, "HH:MM".
 * @returns Epoch ms.
 */
export function wallToInstant(day: string, hhmm: string): number {
  const [y, mo, d] = day.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  // The wall time read as if it were UTC; subtracting the offset gives the instant.
  const naive = Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0);
  const before = offsetMinutes(naive - DAY_MS);
  const after = offsetMinutes(naive + DAY_MS);
  const matches = [...new Set([before, after])]
    .map((off) => naive - off * MINUTE_MS)
    .filter((t) => {
      const c = localClock(t);
      return c.day === day && c.hhmm === hhmm;
    });
  return matches.length > 0 ? Math.min(...matches) : naive - before * MINUTE_MS;
}

/**
 * Minutes past midnight for an "HH:MM" string.
 * @param hhmm - The time.
 * @returns Its minute of the day.
 */
function minuteOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * When each daily job is due on `day`: its own wall-clock time, but never sooner after the
 * job before it than the schedule spaces them. On the day clocks go forward this keeps
 * the order, so cleanup moves with the jobs shifted out of the skipped 02:00-02:59.
 * @param day - Local date, "YYYY-MM-DD".
 * @returns Epoch ms each daily job is due, by path.
 */
export function dailyDue(day: string): Map<string, number> {
  const due = new Map<string, number>();
  let prev: { at: string; due: number } | null = null;
  for (const job of JOBS) {
    if (job.at === undefined) continue;
    let t = wallToInstant(day, job.at);
    if (prev) t = Math.max(t, prev.due + (minuteOfDay(job.at) - minuteOfDay(prev.at)) * MINUTE_MS);
    due.set(job.path, t);
    prev = { at: job.at, due: t };
  }
  return due;
}

/**
 * The jobs to fire on the tick at `now`, marking daily ones in `fired` so a repeated hour or
 * second tick in the same minute cannot refire them. A daily job also waits its scheduled gap
 * behind the job before it, counted from when that one fired, so a restart cannot run shapes and
 * the aggregate on one tick and exceed the memory limit. Fire times are floored to the minute.
 * @param now - Epoch ms of the tick.
 * @param fired - Epoch ms each daily job fired, keyed "path@day"; updated in place.
 * @returns The paths to POST.
 */
export function dueJobs(now: number, fired: Map<string, number>): string[] {
  const { day, minute } = localClock(now);
  const due = dailyDue(day);
  const out: string[] = [];
  let prev: { at: string; firedAt: number | undefined } | null = null;
  for (const job of JOBS) {
    if (job.every !== undefined) {
      if (minute % job.every === (job.offset ?? 0)) out.push(job.path);
      continue;
    }
    const key = `${job.path}@${day}`;
    let at = due.get(job.path);
    if (at === undefined || job.at === undefined) continue;
    if (prev?.firedAt !== undefined) {
      const gap = (minuteOfDay(job.at) - minuteOfDay(prev.at)) * MINUTE_MS;
      at = Math.max(at, Math.floor(prev.firedAt / MINUTE_MS) * MINUTE_MS + gap);
    }
    if (!fired.has(key) && now >= at && now - at < CATCH_UP_MS) {
      fired.set(key, now);
      out.push(job.path);
    }
    prev = { at: job.at, firedAt: fired.get(key) };
  }
  // Earlier days' keys are never read again.
  for (const key of fired.keys()) if (!key.endsWith(`@${day}`)) fired.delete(key);
  return out;
}

/** Where the scheduler sends jobs: the collector, and the public site. */
export interface Origins {
  collector: string;
  site: string;
}

/**
 * The origin a job is POSTed to: the site for a job marked `site`, the collector
 * for everything else, including a path not in {@link JOBS}.
 * @param path - The endpoint path.
 * @param origins - The collector and site origins.
 * @returns The origin, without a trailing slash.
 */
export function jobOrigin(path: string, origins: Origins): string {
  return JOBS.find((j) => j.path === path)?.site ? origins.site : origins.collector;
}

/**
 * Read an origin from the environment, falling back to `fallback`, with any
 * trailing slashes stripped so the path joins cleanly.
 * @param value - The environment value, if set.
 * @param fallback - The compose-network default.
 * @returns The origin.
 */
function origin(value: string | undefined, fallback: string): string {
  return (value || fallback).replace(/\/+$/, "");
}

/**
 * The warning line for a 200 that still held writes back. A poll that finds the
 * database down spools its rows and answers 200, so the status line alone reads
 * as healthy through a whole outage; the body's `held` count is what says
 * otherwise. Anything that is not JSON, or holds nothing, gets no warning.
 * @param path - The endpoint path.
 * @param body - The response body as text.
 * @returns The line to log, or null when the run held nothing.
 */
export function heldWarning(path: string, body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { held, spooled } = parsed as { held?: unknown; spooled?: unknown };
  if (typeof held !== "number" || held <= 0) return null;
  const where = spooled === true ? "spooled for replay" : "NOT spooled, rows lost";
  return `WARN ${path} held ${held} write${held === 1 ? "" : "s"} (database unreachable or too slow), ${where}`;
}

/**
 * POST one endpoint and log how it went. Never throws: a failed job is a log
 * line, and the loop carries on.
 * @param appUrl - The origin of the server that runs the job.
 * @param secret - The CRON_SECRET bearer.
 * @param path - The endpoint path.
 */
async function fire(appUrl: string, secret: string, path: string): Promise<void> {
  const started = Date.now();
  try {
    const res = await fetch(`${appUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const line = `${res.status} ${path} ${Date.now() - started}ms`;
    const body = await res.text();
    if (res.ok) {
      console.log(line);
      const warning = heldWarning(path, body);
      if (warning) console.warn(warning);
    } else console.error(`${line} ${body.slice(0, 300)}`);
  } catch (err) {
    console.error(
      `ERR ${path} ${Date.now() - started}ms ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Run the loop: on each minute, fire what is due without awaiting it, so a slow
 * poll never delays the next tick.
 */
function main(): void {
  const origins: Origins = {
    collector: origin(process.env.APP_URL, "http://collector:3000"),
    site: origin(process.env.WARM_URL, "http://10.0.0.53:3010"),
  };
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("CRON_SECRET is not set; refusing to start.");
    process.exit(1);
  }
  const fired = new Map<string, number>();
  /**
   * Delay to 500ms past the next minute boundary, so a timer that fires a hair
   * early still lands in the new minute rather than re-reading the old one.
   * @returns Milliseconds to wait.
   */
  const untilNextMinute = (): number => MINUTE_MS - (Date.now() % MINUTE_MS) + 500;
  /** Fire what is due, then schedule the next tick. */
  const tick = (): void => {
    for (const path of dueJobs(Date.now(), fired))
      void fire(jobOrigin(path, origins), secret, path);
    setTimeout(tick, untilNextMinute());
  };
  console.log(
    `Scheduler up: ${JOBS.length} jobs, ingest to ${origins.collector}, warm to ${origins.site}, ${TZ} time.`,
  );
  setTimeout(tick, untilNextMinute());
  process.on("SIGTERM", () => process.exit(0));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
