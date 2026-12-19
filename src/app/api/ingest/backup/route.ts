// src/app/api/ingest/backup/route.ts
// Cron-only POST that loads the polls the backup collector saved while this
// server was down (see lib/feed/backup-replay.ts). Does nothing on a server
// without BACKUP_URL and BACKUP_TOKEN.

import { apiError } from "@/lib/api-error";
import { requireCronAuth } from "@/lib/cron/auth";
import { backupSource, replayBackup, summariseDays } from "@/lib/feed/backup-replay";
import { after, NextResponse } from "next/server";

/**
 * Load saved polls, then redo the affected days' summaries once none are left.
 * The summaries run after the response, since one can outlast the scheduler's
 * request.
 * @param request - The request, carrying the CRON_SECRET bearer.
 * @returns JSON counts; `{ skipped }` when no backup is set up; 502 when the
 *   backup collector or the database fails.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const denied = requireCronAuth(request);
  if (denied) return denied;
  const source = backupSource();
  if (!source) return NextResponse.json({ skipped: "No backup is set up." });
  try {
    const result = await replayBackup(source);
    if (!result.more) after(() => summariseDays());
    return NextResponse.json(result);
  } catch (err) {
    console.error("[BACKUP] Failed", { error: err instanceof Error ? err.message : String(err) });
    return apiError(502, "upstream_failed", "The backup replay failed.");
  }
}
