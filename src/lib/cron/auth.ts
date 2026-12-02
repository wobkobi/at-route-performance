// src/lib/cron/auth.ts
// Bearer-token guard for ingest endpoints. Compares the supplied
// Authorization header against CRON_SECRET in constant time so the secret cannot
// be recovered by timing the response. A missing or short secret is a 500
// (server misconfiguration, fail closed rather than open); a mismatch is a
// logged 401.

import { apiError } from "@/lib/api-error";
import type { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";

/**
 * Shortest CRON_SECRET accepted. A bearer this endpoint takes from the open
 * internet must not be guessable; 32 characters of random text is well past
 * that, and `openssl rand -base64 32` (the usual way to make one) gives 44.
 */
export const MIN_CRON_SECRET_LENGTH = 32;

/**
 * Guard an ingest endpoint with a constant-time CRON_SECRET bearer check.
 * Compares in constant time to avoid leaking the secret via response timing.
 * @param req - Incoming request.
 * @returns A 500 (secret missing or shorter than {@link MIN_CRON_SECRET_LENGTH}) or
 *   401 response to return early, or null when the request is authorised.
 */
export function requireCronAuth(req: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[AUTH] CRON_SECRET not configured");
    return apiError(500, "misconfigured", "Server misconfiguration.");
  }
  if (secret.length < MIN_CRON_SECRET_LENGTH) {
    console.error(`[AUTH] CRON_SECRET is shorter than ${MIN_CRON_SECRET_LENGTH} characters`);
    return apiError(500, "misconfigured", "Server misconfiguration.");
  }

  const provided = Buffer.from(req.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  const ok = provided.length === expected.length && timingSafeEqual(provided, expected);

  if (!ok) {
    // Cloudflare's own header first: the tunnel sets it to the real client,
    // where x-forwarded-for is whatever the client chose to send plus the hops.
    console.warn("[AUTH] Unauthorised ingest attempt", {
      ip:
        req.headers.get("cf-connecting-ip") ||
        req.headers.get("x-forwarded-for") ||
        req.headers.get("x-real-ip"),
    });
    return apiError(401, "unauthorized", "Unauthorized.");
  }
  return null;
}
