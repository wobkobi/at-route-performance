// backup/worker.ts
// The backup collector: a Cloudflare Worker that stands in for the NAS when it
// stops polling. AT's live feed has no history, so a poll nobody makes is lost
// for good. On the minutes between the NAS's polls it checks the site's health
// page, and when the last poll is missing it reads AT's feeds itself and saves
// them to R2 untouched. The NAS loads them in and deletes them once it is back
// (src/lib/feed/backup-replay.ts).
//
// Bodies are stored and served without being parsed, because the free plan
// allows 10 ms of CPU a run and a feed is megabytes of JSON.
//
// Export only types besides the handler: the runtime refuses to start on an
// exported constant. Config is in wrangler.jsonc. Secrets: AT_API_KEY and BACKUP_TOKEN.

/** The parts of an R2 object this Worker reads. */
interface StoredObject {
  body: ReadableStream;
}

/** The parts of an R2 bucket this Worker uses. */
export interface PollBucket {
  put(key: string, value: ArrayBuffer): Promise<unknown>;
  get(key: string): Promise<StoredObject | null>;
  delete(keys: string[]): Promise<void>;
  list(options: { limit: number }): Promise<{ objects: { key: string }[]; truncated: boolean }>;
}

/** The Worker's bindings, variables and secrets. */
export interface Env {
  POLLS: PollBucket;
  HEALTH_URL: string;
  TRIPS_URL: string;
  VEHICLES_URL: string;
  AT_API_KEY: string;
  BACKUP_TOKEN: string;
}

/** One saved poll as `GET /polls` lists it. */
export interface SavedPoll {
  /** When the feeds were read, as an ISO instant. Also the poll's name. */
  at: string;
  /** Whether the vehicle feed was saved too. */
  vehicles: boolean;
}

/**
 * Oldest a landed poll can be when this runs. The NAS polls on even minutes and
 * this runs on odd ones, so a landed poll reads about 60 seconds old and a
 * missed one about 180.
 */
const MAX_INGEST_AGE_SEC = 90;

/** How long the site gets to answer before it counts as down. */
const HEALTH_TIMEOUT_MS = 10_000;

/** How long AT gets to answer, the same as the NAS allows it. */
const FEED_TIMEOUT_MS = 15_000;

/** The most keys R2 lists in one call. */
const LIST_LIMIT = 1000;

/** Shortest token accepted, as for CRON_SECRET: this address is on the open internet. */
const MIN_TOKEN_LENGTH = 32;

/** "{", the first byte of any real feed. An error page starts with "<". */
const OPEN_BRACE = 0x7b;

/** `/polls/<ISO instant>`, optionally followed by one of its two files. */
const POLL_PATH = /^\/polls\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)(?:\/(trips|vehicles))?$/;

/**
 * Why this run should poll, read from the site's health page. The page answers
 * 503 for problems that do not stop collection, so the body decides, not the
 * status.
 * @param env - The Worker's environment.
 * @returns The reason, or null when the NAS is collecting.
 */
async function outageReason(env: Env): Promise<string | null> {
  let health: unknown;
  try {
    const res = await fetch(env.HEALTH_URL, {
      cache: "no-store",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    health = await res.json();
  } catch {
    return "site unreachable";
  }
  if (typeof health !== "object" || health === null || !("database" in health)) {
    return "site unreachable";
  }
  const { database, lastIngestAgeSec: age } = health as {
    database: unknown;
    lastIngestAgeSec?: unknown;
  };
  if (database !== "up") return "database down";
  if (typeof age !== "number") return "no poll on record";
  return age > MAX_INGEST_AGE_SEC ? `last poll ${age}s ago` : null;
}

/**
 * Read one AT feed.
 * @param url - The feed's address.
 * @param key - The AT API key.
 * @returns The body exactly as AT sent it.
 * @throws {Error} When AT refuses, fails, or answers with something other than JSON.
 */
async function readFeed(url: string, key: string): Promise<ArrayBuffer> {
  const res = await fetch(url, {
    headers: { "Ocp-Apim-Subscription-Key": key, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`AT answered ${res.status}`);
  const body = await res.arrayBuffer();
  if (new Uint8Array(body, 0, Math.min(1, body.byteLength))[0] !== OPEN_BRACE) {
    throw new Error("AT answered with something other than JSON");
  }
  return body;
}

/**
 * Poll AT and save both feeds. Trip updates come first: they are the data, so
 * when AT refuses them (over quota, say) the second call is not spent. A failed
 * vehicle feed only leaves the arrivals without a vehicle, as in a live poll.
 * @param env - The Worker's environment.
 * @param reason - Why this run is polling, for the log.
 */
async function savePoll(env: Env, reason: string): Promise<void> {
  let trips: ArrayBuffer;
  try {
    trips = await readFeed(env.TRIPS_URL, env.AT_API_KEY);
  } catch (err) {
    console.error("[BACKUP] Nothing saved", { reason, error: String(err) });
    return;
  }
  const at = new Date().toISOString();
  const vehicles = await readFeed(env.VEHICLES_URL, env.AT_API_KEY).catch((err: unknown) => {
    console.warn("[BACKUP] Vehicle feed failed", { at, error: String(err) });
    return null;
  });
  // trips.json goes last: a poll is listed only once it exists, so the NAS can
  // never load one that is still being written.
  if (vehicles) await env.POLLS.put(`${at}/vehicles.json`, vehicles);
  await env.POLLS.put(`${at}/trips.json`, trips);
  console.log("[BACKUP] Saved", {
    at,
    reason,
    tripBytes: trips.byteLength,
    vehicleBytes: vehicles?.byteLength ?? 0,
  });
}

/**
 * The saved polls, oldest first. R2 lists keys in order and an ISO instant sorts
 * by time.
 * @param bucket - The bucket.
 * @returns The polls, and whether there are more than one listing shows.
 */
async function listPolls(bucket: PollBucket): Promise<{ polls: SavedPoll[]; more: boolean }> {
  const { objects, truncated } = await bucket.list({ limit: LIST_LIMIT });
  const files = new Map<string, Set<string>>();
  for (const { key } of objects) {
    const slash = key.indexOf("/");
    const at = key.slice(0, slash);
    files.set(at, (files.get(at) ?? new Set()).add(key.slice(slash + 1)));
  }
  const polls = [...files]
    .filter(([, names]) => names.has("trips.json"))
    .map(([at, names]) => ({ at, vehicles: names.has("vehicles.json") }));
  // A listing cut short can end between a poll's two files, which would read as
  // a poll with no vehicles, so the last one waits for the next listing.
  if (truncated) polls.pop();
  return { polls, more: truncated };
}

/**
 * Whether a request carries the token. Both sides are hashed first, so the
 * comparison takes the same time wherever they differ.
 * @param request - The request.
 * @param token - The configured token.
 * @returns True when it matches; always false for a missing or short token.
 */
async function authorised(request: Request, token: string | undefined): Promise<boolean> {
  if (!token || token.length < MIN_TOKEN_LENGTH) return false;
  /**
   * SHA-256 of a string.
   * @param text - The string.
   * @returns The digest's bytes.
   */
  const digest = async (text: string): Promise<Uint8Array> =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [given, wanted] = await Promise.all([
    digest(request.headers.get("authorization") ?? ""),
    digest(`Bearer ${token}`),
  ]);
  return given.reduce((diff, byte, i) => diff | (byte ^ (wanted[i] ?? 0)), 0) === 0;
}

const worker = {
  /**
   * Check on the NAS, and poll in its place when its last poll is missing.
   * @param _controller - The cron event, unused.
   * @param env - The Worker's environment.
   */
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    const reason = await outageReason(env);
    if (reason) await savePoll(env, reason);
  },

  /**
   * Let the NAS collect what was saved: `GET /polls` lists, `GET
   * /polls/<at>/trips` and `/vehicles` read, `DELETE /polls/<at>` removes both.
   * @param request - The request, carrying `Authorization: Bearer <BACKUP_TOKEN>`.
   * @param env - The Worker's environment.
   * @returns The listing, the saved body, or an empty 204, 401 or 404.
   */
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await authorised(request, env.BACKUP_TOKEN))) return new Response(null, { status: 401 });
    // Only the colons in a poll's name arrive encoded.
    const path = new URL(request.url).pathname.replace(/%3A/gi, ":");
    if (request.method === "GET" && path === "/polls") {
      return Response.json(await listPolls(env.POLLS));
    }
    const [, at, file] = POLL_PATH.exec(path) ?? [];
    if (at && file && request.method === "GET") {
      const object = await env.POLLS.get(`${at}/${file}.json`);
      if (object) {
        return new Response(object.body, { headers: { "content-type": "application/json" } });
      }
    }
    if (at && !file && request.method === "DELETE") {
      await env.POLLS.delete([`${at}/trips.json`, `${at}/vehicles.json`]);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  },
};

export default worker;
