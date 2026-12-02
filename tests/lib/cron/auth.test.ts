// tests/lib/cron/auth.test.ts
// Unit tests for the cron bearer-token guard.
import { MIN_CRON_SECRET_LENGTH, requireCronAuth } from "@/lib/cron/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A request to an ingest endpoint carrying the given Authorization header.
 * @param authorization - Header value, or undefined for none.
 * @returns The request.
 */
function request(authorization?: string): Request {
  return new Request("http://x/api/ingest/at", {
    method: "POST",
    headers: authorization ? { authorization } : {},
  });
}

/** A secret exactly long enough to be accepted. */
const SECRET = "s".repeat(MIN_CRON_SECRET_LENGTH);

/**
 * A request carrying a client address header.
 * @param headers - The headers to send with a wrong token.
 * @returns The request.
 */
function fromClient(headers: Record<string, string>): Request {
  return new Request("http://x/api/ingest/at", {
    method: "POST",
    headers: { authorization: "Bearer nope", ...headers },
  });
}

describe("requireCronAuth", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CRON_SECRET;
  });

  it("fails closed with a 500 when no secret is configured", async () => {
    delete process.env.CRON_SECRET;
    const res = requireCronAuth(request("Bearer anything"));
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({
      error: "misconfigured",
      message: "Server misconfiguration.",
    });
  });

  it("fails closed with a 500 when the secret is too short to trust", async () => {
    process.env.CRON_SECRET = SECRET.slice(1);
    const res = requireCronAuth(request(`Bearer ${SECRET.slice(1)}`));
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({
      error: "misconfigured",
      message: "Server misconfiguration.",
    });
  });

  it("answers 401 to a missing or wrong token", async () => {
    process.env.CRON_SECRET = SECRET;
    expect(requireCronAuth(request())?.status).toBe(401);
    expect(requireCronAuth(request("Bearer nope"))?.status).toBe(401);
    expect(requireCronAuth(request(`Bearer ${SECRET.slice(1)}`))?.status).toBe(401);
    expect(await requireCronAuth(request(SECRET))?.json()).toEqual({
      error: "unauthorized",
      message: "Unauthorized.",
    });
  });

  it("lets the right token through", () => {
    process.env.CRON_SECRET = SECRET;
    expect(requireCronAuth(request(`Bearer ${SECRET}`))).toBeNull();
  });

  it("logs Cloudflare's client address ahead of a forwarded one", () => {
    process.env.CRON_SECRET = SECRET;
    const warn = vi.mocked(console.warn);
    requireCronAuth(
      fromClient({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4" }),
    );
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), { ip: "203.0.113.9" });
    requireCronAuth(fromClient({ "x-forwarded-for": "1.2.3.4" }));
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), { ip: "1.2.3.4" });
  });
});
