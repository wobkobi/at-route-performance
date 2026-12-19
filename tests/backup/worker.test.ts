// tests/backup/worker.test.ts
// The backup collector: when it polls AT, what it saves, and what it hands back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env, type SavedPoll } from "../../backup/worker";

const TOKEN = "t".repeat(40);
const AT = "2026-12-20T10:03:00.000Z";

/** Answers the fake network gives, by address. */
let answers: Record<string, () => Response | Promise<Response>>;
/** Addresses fetched, in order. */
let fetched: string[];
/** What the fake bucket holds, in insertion order. */
let stored: Map<string, string>;
/** The fewest keys the fake bucket cuts a listing at. */
let listLimit: number;
let env: Env;

/**
 * The site's health page answering with these fields.
 * @param body - Fields over a healthy default.
 * @param status - HTTP status.
 * @returns The answer.
 */
const health =
  (body: Record<string, unknown> = {}, status = 200) =>
  (): Response =>
    Response.json({ ok: true, database: "up", lastIngestAgeSec: 60, ...body }, { status });

/**
 * Run the cron handler once.
 * @returns Resolves when it finishes.
 */
const tick = (): Promise<void> => worker.scheduled(null, env);

/**
 * Send the Worker a request.
 * @param path - The path.
 * @param method - The HTTP method.
 * @param token - The bearer token.
 * @returns The response.
 */
const ask = (path: string, method = "GET", token = TOKEN): Promise<Response> =>
  worker.fetch(
    new Request(`https://backup.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(AT), toFake: ["Date"] });
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  stored = new Map();
  fetched = [];
  listLimit = 1000;
  answers = {
    "https://site.test/health": health({ lastIngestAgeSec: 180 }),
    "https://at.test/trips": vi.fn(() => new Response('{"trips":1}')),
    "https://at.test/vehicles": vi.fn(() => new Response('{"vehicles":1}')),
  };
  vi.stubGlobal("fetch", (url: string) => {
    fetched.push(url);
    return Promise.resolve().then(() => answers[url]!());
  });
  env = {
    HEALTH_URL: "https://site.test/health",
    TRIPS_URL: "https://at.test/trips",
    VEHICLES_URL: "https://at.test/vehicles",
    AT_API_KEY: "key",
    BACKUP_TOKEN: TOKEN,
    POLLS: {
      put: vi.fn((key: string, value: ArrayBuffer) =>
        Promise.resolve(stored.set(key, new TextDecoder().decode(value))),
      ),
      get: vi.fn((key: string) => {
        const text = stored.get(key);
        return Promise.resolve(text === undefined ? null : { body: new Response(text).body! });
      }),
      delete: vi.fn((keys: string[]) => Promise.resolve(keys.forEach((k) => stored.delete(k)))),
      list: vi.fn(() => {
        const keys = [...stored.keys()].sort();
        return Promise.resolve({
          objects: keys.slice(0, listLimit).map((key) => ({ key })),
          truncated: keys.length > listLimit,
        });
      }),
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the two-minute check", () => {
  it.each([
    ["a fresh poll", health()],
    ["a fresh poll on a page that reports another problem", health({ ok: false }, 503)],
    ["a poll exactly at the limit", health({ lastIngestAgeSec: 90 })],
  ])("makes no AT call after %s", async (_name, answer) => {
    answers["https://site.test/health"] = answer;
    await tick();
    expect(fetched).toEqual(["https://site.test/health"]);
    expect(stored.size).toBe(0);
  });

  it.each([
    ["the site cannot be reached", () => Promise.reject(new Error("connect failed"))],
    ["the tunnel answers for the site", () => new Response("<html>530</html>", { status: 530 })],
    ["the answer is JSON but not the health page", () => Response.json({ error: "x" })],
    ["the database is down", health({ database: "down", lastIngestAgeSec: null }, 503)],
    ["no poll is on record", health({ lastIngestAgeSec: null })],
    ["the last poll was missed", health({ lastIngestAgeSec: 180 })],
  ])("saves both feeds untouched when %s", async (_name, answer) => {
    answers["https://site.test/health"] = answer;
    await tick();
    expect([...stored]).toEqual([
      [`${AT}/vehicles.json`, '{"vehicles":1}'],
      [`${AT}/trips.json`, '{"trips":1}'],
    ]);
  });

  it("stores nothing and skips the second call when AT refuses the first", async () => {
    answers["https://at.test/trips"] = vi.fn(
      () => new Response('{"message":"Quota"}', { status: 403 }),
    );
    await tick();
    expect(fetched).not.toContain("https://at.test/vehicles");
    expect(stored.size).toBe(0);
  });

  it.each(["<html>maintenance</html>", ""])("does not save a body of %j", async (body) => {
    answers["https://at.test/trips"] = vi.fn(() => new Response(body));
    await tick();
    expect(stored.size).toBe(0);
  });

  it("keeps the trip updates when only the vehicle feed fails", async () => {
    answers["https://at.test/vehicles"] = vi.fn(() => new Response(null, { status: 500 }));
    await tick();
    expect([...stored.keys()]).toEqual([`${AT}/trips.json`]);
  });
});

describe("collecting what was saved", () => {
  const LATER = "2026-12-20T10:05:00.000Z";
  beforeEach(() => {
    stored.set(`${LATER}/trips.json`, "later");
    stored.set(`${AT}/trips.json`, "trips");
    stored.set(`${AT}/vehicles.json`, "vehicles");
  });

  it("refuses everything without the right token", async () => {
    for (const token of ["", "wrong", `${TOKEN}x`]) {
      expect((await ask("/polls", "GET", token)).status).toBe(401);
      expect((await ask(`/polls/${AT}`, "DELETE", token)).status).toBe(401);
    }
    env.BACKUP_TOKEN = "short";
    expect((await ask("/polls", "GET", "short")).status).toBe(401);
    expect(stored.size).toBe(3);
  });

  it("lists whole polls oldest first", async () => {
    stored.set("2026-12-20T10:07:00.000Z/vehicles.json", "still being written");
    expect(await (await ask("/polls")).json()).toEqual({
      polls: [
        { at: AT, vehicles: true },
        { at: LATER, vehicles: false },
      ],
      more: false,
    });
  });

  it("holds back a poll the listing may have cut in half", async () => {
    stored.set(`${LATER}/vehicles.json`, "later");
    listLimit = 3;
    const body = (await (await ask("/polls")).json()) as { polls: SavedPoll[]; more: boolean };
    expect(body).toEqual({ polls: [{ at: AT, vehicles: true }], more: true });
  });

  it("reads and deletes one poll, with its name encoded or not", async () => {
    expect(await (await ask(`/polls/${encodeURIComponent(AT)}/trips`)).text()).toBe("trips");
    expect(await (await ask(`/polls/${AT}/vehicles`)).text()).toBe("vehicles");
    expect((await ask(`/polls/${LATER}/vehicles`)).status).toBe(404);
    expect((await ask(`/polls/${encodeURIComponent(AT)}`, "DELETE")).status).toBe(204);
    expect([...stored.keys()]).toEqual([`${LATER}/trips.json`]);
  });

  it("answers 404 for anything else", async () => {
    expect((await ask("/")).status).toBe(404);
    expect((await ask("/polls/../secrets")).status).toBe(404);
    expect((await ask("/polls", "DELETE")).status).toBe(404);
    expect((await ask("/polls/%")).status).toBe(404);
  });
});
