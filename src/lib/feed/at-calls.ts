// src/lib/feed/at-calls.ts
// Every request this app makes with the AT key goes through here. AT allows the
// key 35,000 calls a week and refuses everything once they are spent, recording
// included, and a poll nobody makes is lost for good. So calls are counted per
// day by what asked for them, and everything but the poll itself is capped, at
// numbers that keep the worst possible week under the allowance: a busy day costs
// readers some detail instead of costing the archive its data.
//
// The count is in the database because the website and the collector are separate
// processes sharing one key, as is a dev server.

import { prisma, runCommand } from "@/lib/db";
import { nzServiceDayString } from "@/lib/time/service-day";

/**
 * What a call is for. `poll` is the recording itself and is never held back; the
 * rest are capped by {@link DAILY_CAPS}. `retry` is a poll's second and later tries.
 */
export type AtCallSource = "poll" | "retry" | "sync" | "live" | "alerts" | "timetable";

/** Calls AT allows the key in a week. */
export const WEEKLY_ALLOWANCE = 35_000;

/**
 * Calls a day the polling takes: two feeds every two minutes. The backup collector
 * (backup/worker.ts) makes as many when it runs, and is not counted here.
 */
export const POLL_CALLS_A_DAY = 1_440;

/**
 * The most calls a day each source gets, across every process. These reset at 4am
 * and AT's week starts at some other hour, so one AT week can touch eight of these
 * days and use every one of their caps. Even then, with the polling and the backup
 * collector both running flat out, it comes to 34,560 calls: eight days of caps and
 * seven of polling. The unit test holds that sum.
 *
 * - `live` is only for when no poll has shared its vehicles, over three hours' worth.
 * - `alerts` is every five minutes from both the website and the collector (576).
 * - `sync` is one for each route AT's timetable zip leaves out, an estimated 350 a night.
 * - `timetable` grows with the number of different pages opened.
 */
export const DAILY_CAPS: Partial<Record<AtCallSource, number>> = {
  retry: 150,
  sync: 450,
  live: 200,
  alerts: 600,
  timetable: 400,
};

/** How long AT gets to answer. */
const TIMEOUT_MS = 15_000;

/** How long a call waits for the shared count before going by this process's own. */
const COUNT_WAIT_MS = 1_000;

/** How long pages hold off after a quota refusal that does not say when it ends. */
const UNKNOWN_HOLD_MS = 10 * 60_000;

/** Longest part of AT's own message kept in an error. */
const MAX_REASON_LEN = 200;

/** A call was not made, to keep the rest of the allowance for recording. */
export class AtCallHeldError extends Error {
  /**
   * Build the error for one call that was not made.
   * @param source - What the call was for.
   * @param reason - Why it was held.
   */
  constructor(source: AtCallSource, reason: string) {
    super(`AT call held (${source}): ${reason}`);
    this.name = "AtCallHeldError";
  }
}

// Epoch ms until which AT is known to be refusing the key, 0 when it is not.
let quotaOutUntil = 0;

// The service day each source was last found to be past its cap.
const spentOn = new Map<AtCallSource, string>();

// This process's own counts, used when the database cannot give the shared one.
const local = new Map<string, number>();

/**
 * Count one call against its source for the day. A database that hangs would hold up
 * a poll's retry, so the shared count gets {@link COUNT_WAIT_MS} to answer.
 * @param source - What the call is for.
 * @returns Calls asked for today by this source, this one included.
 */
async function countCall(source: AtCallSource): Promise<number> {
  const day = nzServiceDayString();
  const id = `${day}|${source}`;
  const own = (local.get(id) ?? 0) + 1;
  // Only today's keys are ever read again.
  for (const key of local.keys()) if (!key.startsWith(day)) local.delete(key);
  local.set(id, own);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), COUNT_WAIT_MS);
  });
  try {
    // One atomic step, so two processes cannot both take the last call.
    const counted = runCommand(() =>
      prisma.$runCommandRaw({
        findAndModify: "AtCallDay",
        query: { _id: id },
        update: { $inc: { asked: 1 }, $setOnInsert: { day, source } },
        upsert: true,
        new: true,
      }),
    );
    const reply = (await Promise.race([counted, late])) as {
      value?: { asked?: unknown } | null;
    } | null;
    const asked = Number(reply?.value?.asked ?? NaN);
    return Number.isFinite(asked) ? asked : own;
  } catch {
    return own;
  } finally {
    clearTimeout(timer);
  }
}

// Reads running now and reads that failed lately, by name.
const running = new Map<string, Promise<unknown>>();
const failed = new Map<string, { error: unknown; until: number }>();

/**
 * Run a read once however many callers want it, and after a failure give them that
 * same failure for a while. Failures are not cached, so without this every page
 * view during an AT outage would spend calls asking again.
 * @param key - The read's name.
 * @param holdMs - How long a failure stands.
 * @param fn - The read.
 * @returns The read's result.
 */
export async function askOnce<T>(key: string, holdMs: number, fn: () => Promise<T>): Promise<T> {
  const last = failed.get(key);
  if (last && Date.now() < last.until) throw last.error;
  const already = running.get(key) as Promise<T> | undefined;
  if (already) return already;
  const read = fn()
    .then((value) => {
      failed.delete(key);
      return value;
    })
    .catch((error: unknown) => {
      failed.set(key, { error, until: Date.now() + holdMs });
      throw error;
    })
    .finally(() => running.delete(key));
  running.set(key, read);
  return read;
}

/**
 * When AT says a spent allowance comes back, from "Quota will be replenished in
 * 17:50:10." A wait of a day or more leads with the days: "6.03:10:00".
 * @param message - AT's refusal message.
 * @returns The wait in milliseconds, or null when the message gives none.
 */
export function quotaWaitMs(message: string): number | null {
  const m = /replenished in (?:(\d+)\.)?(\d+):(\d{2}):(\d{2})/i.exec(message);
  if (!m) return null;
  const [days, hours, minutes, seconds] = m.slice(1).map((part) => Number(part ?? 0));
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000;
}

/**
 * AT's own words for a refusal, for the end of an error message. The status alone
 * reads "403 Quota Exceeded", while the body says when the quota comes back.
 * @param res - The refused response; its body is read here.
 * @returns ": " and the message, or an empty string when there is none.
 */
export async function refusalReason(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  let message = text;
  try {
    const body = JSON.parse(text) as { message?: unknown } | null;
    if (typeof body?.message === "string") message = body.message;
  } catch {
    // Not JSON: the text itself is the best there is.
  }
  message = message.trim().slice(0, MAX_REASON_LEN);
  return message ? `: ${message}` : "";
}

/**
 * Make one request with the AT key. A poll always goes ahead, even while AT is
 * refusing the key, so the first one after the quota returns gets through. Any other
 * call is held when its source has used its day's cap or the key is known to be
 * refused, since nobody gains from asking again.
 * @param url - The full address.
 * @param source - What the call is for.
 * @param accept - The `Accept` header.
 * @returns AT's response, whatever its status.
 * @throws {AtCallHeldError} When the call is held.
 */
export async function atFetch(
  url: string,
  source: AtCallSource,
  accept = "application/json",
): Promise<Response> {
  const cap = DAILY_CAPS[source];
  if (cap === undefined) {
    // Not awaited: a slow database must not delay a poll.
    void countCall(source);
  } else {
    if (Date.now() < quotaOutUntil) {
      throw new AtCallHeldError(
        source,
        `the key is out of quota until ${new Date(quotaOutUntil).toISOString()}`,
      );
    }
    // Once past the cap, the rest of the day is refused without counting: a busy day asks
    // thousands of times, and each count is a database write.
    const day = nzServiceDayString();
    if (spentOn.get(source) === day) {
      throw new AtCallHeldError(source, `the day's ${cap} calls are used`);
    }
    const asked = await countCall(source);
    // Logged once a day, by whichever process asks for the first call past the cap.
    if (asked === cap + 1) console.warn("[AT-CALLS] Daily cap reached", { source, cap });
    if (asked > cap) {
      spentOn.set(source, day);
      throw new AtCallHeldError(source, `the day's ${cap} calls are used`);
    }
  }

  const res = await fetch(url, {
    headers: { "Ocp-Apim-Subscription-Key": process.env.AT_API_KEY ?? "", Accept: accept },
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.ok) quotaOutUntil = 0;
  else if (res.status === 403) {
    const reason = await refusalReason(res.clone());
    // A 403 can also be a bad key, which no wait fixes.
    if (/quota/i.test(`${res.statusText} ${reason}`)) {
      quotaOutUntil = Date.now() + (quotaWaitMs(reason) ?? UNKNOWN_HOLD_MS);
    }
  }
  return res;
}

/**
 * Today's calls by source, for the health page. A capped source can read past its
 * cap by a few: each process counts the first call it was refused, then stops counting.
 * @returns Source > calls asked for since 4am.
 */
export async function atCallsToday(): Promise<Record<string, number>> {
  const rows = await prisma.atCallDay.findMany({
    where: { day: nzServiceDayString() },
    select: { source: true, asked: true },
  });
  return Object.fromEntries(rows.map((r) => [r.source, r.asked]));
}
