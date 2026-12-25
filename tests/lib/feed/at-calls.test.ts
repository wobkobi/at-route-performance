// tests/lib/feed/at-calls.test.ts
// Guards the rule the archive depends on: page views run out of AT calls before
// recording does, and recording is never held back.
import { beforeEach, describe, expect, it, vi } from "vitest";

const runCommandRaw = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({
  prisma: { $runCommandRaw: runCommandRaw },
  /**
   * The real helper without its retry.
   * @param fn - The command.
   * @returns Its result.
   */
  runCommand: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

const URL = "https://api.at.govt.nz/x";
const REFUSAL = {
  statusCode: 403,
  message: "Out of call volume quota. Quota will be replenished in 17:50:10.",
};
const fetchMock = vi.fn<() => Promise<Response>>();

/**
 * A fresh copy of the module, since it remembers refusals and its own counts.
 * @returns The module.
 */
async function load(): Promise<typeof import("@/lib/feed/at-calls")> {
  vi.resetModules();
  return import("@/lib/feed/at-calls");
}

/**
 * Have the shared count answer with a number.
 * @param asked - Calls asked for, the current one included.
 */
function countIs(asked: number): void {
  runCommandRaw.mockResolvedValue({ value: { asked } });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-24T00:00:00Z"), toFake: ["Date"] });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(Response.json({})));
  runCommandRaw.mockReset();
  countIs(1);
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  };
});

describe("atFetch", () => {
  it("sends a page's call up to the cap and holds the next one", async () => {
    const { atFetch, AtCallHeldError, DAILY_CAPS } = await load();
    countIs(DAILY_CAPS.live!);
    await atFetch(URL, "live");
    countIs(DAILY_CAPS.live! + 1);
    await expect(atFetch(URL, "live")).rejects.toBeInstanceOf(AtCallHeldError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops counting a source past its cap until the next service day", async () => {
    const { atFetch, DAILY_CAPS } = await load();
    countIs(DAILY_CAPS.timetable! + 1);
    await expect(atFetch(URL, "timetable")).rejects.toThrow(/calls are used/);
    await expect(atFetch(URL, "timetable")).rejects.toThrow(/calls are used/);
    expect(runCommandRaw).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.parse("2026-12-25T00:00:00Z"));
    countIs(1);
    await atFetch(URL, "timetable");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never holds a poll, whatever the count", async () => {
    const { atFetch } = await load();
    countIs(1_000_000);
    await atFetch(URL, "poll");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not wait on the database before a poll", async () => {
    const { atFetch } = await load();
    runCommandRaw.mockReturnValue(new Promise(() => {}));
    await atFetch(URL, "poll");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up on a hung database before a retry, and goes by its own count", async () => {
    const { atFetch } = await load();
    runCommandRaw.mockReturnValue(new Promise(() => {}));
    await atFetch(URL, "retry");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds pages but not polls once the quota is spent, until AT says it is back", async () => {
    const { atFetch, AtCallHeldError } = await load();
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(REFUSAL, { status: 403 })));
    expect((await atFetch(URL, "alerts")).status).toBe(403);
    await expect(atFetch(URL, "live")).rejects.toBeInstanceOf(AtCallHeldError);
    expect((await atFetch(URL, "poll")).status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + (17 * 3600 + 50 * 60 + 11) * 1000);
    await atFetch(URL, "live");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("lets pages ask again as soon as a poll gets through", async () => {
    const { atFetch } = await load();
    fetchMock.mockResolvedValueOnce(Response.json(REFUSAL, { status: 403 }));
    await atFetch(URL, "poll");
    await atFetch(URL, "poll");
    await atFetch(URL, "live");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not take a bad key for a spent quota", async () => {
    const { atFetch } = await load();
    fetchMock.mockResolvedValueOnce(Response.json({ message: "Access denied" }, { status: 403 }));
    await atFetch(URL, "live");
    await atFetch(URL, "live");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("counts for itself when the database cannot", async () => {
    const { atFetch, AtCallHeldError, DAILY_CAPS } = await load();
    runCommandRaw.mockRejectedValue(new Error("no database"));
    for (let i = 0; i < DAILY_CAPS.timetable!; i++) await atFetch(URL, "timetable");
    await expect(atFetch(URL, "timetable")).rejects.toBeInstanceOf(AtCallHeldError);
    expect(fetchMock).toHaveBeenCalledTimes(DAILY_CAPS.timetable!);
  });

  it("cannot spend the week's allowance with every source at its cap", async () => {
    const { DAILY_CAPS, POLL_CALLS_A_DAY, WEEKLY_ALLOWANCE } = await load();
    const capped = Object.values(DAILY_CAPS).reduce((sum, cap) => sum + cap, 0);
    // Eight days of caps, since AT's week does not start at 4am, and twice the
    // polling, since the backup collector may be running alongside the NAS.
    expect(8 * capped + 7 * 2 * POLL_CALLS_A_DAY).toBeLessThan(WEEKLY_ALLOWANCE);
  });
});

describe("askOnce", () => {
  it("shares one read between callers, and one failure until its hold is over", async () => {
    const { askOnce } = await load();
    const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("503"));
    const both = [askOnce("k", 60_000, read), askOnce("k", 60_000, read)];
    await expect(both[0]).rejects.toThrow("503");
    await expect(both[1]).rejects.toThrow("503");
    await expect(askOnce("k", 60_000, read)).rejects.toThrow("503");
    expect(read).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 60_000);
    read.mockResolvedValue("ok");
    expect(await askOnce("k", 60_000, read)).toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("refusals", () => {
  it("reads the wait, with or without days", async () => {
    const { quotaWaitMs } = await load();
    expect(quotaWaitMs(REFUSAL.message)).toBe(64_210_000);
    expect(quotaWaitMs("Quota will be replenished in 6.03:10:00.")).toBe(529_800_000);
    expect(quotaWaitMs("Access denied")).toBeNull();
  });

  it("gives AT's own words, or nothing", async () => {
    const { refusalReason } = await load();
    expect(await refusalReason(Response.json(REFUSAL))).toBe(`: ${REFUSAL.message}`);
    expect(await refusalReason(new Response("<h1>Down</h1>"))).toBe(": <h1>Down</h1>");
    expect(await refusalReason(new Response(null))).toBe("");
  });
});
