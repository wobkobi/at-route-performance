// src/lib/store/live-share.ts
// The live vehicles from the last poll, left in the database for the website.
// The poll reads the same two AT feeds the live map needs, so the map normally
// costs no AT calls of its own.

import { prisma } from "@/lib/db";
import type { LiveVehicle } from "@/lib/feed/vehicles";

/** The setting row the vehicles are kept in, overwritten by every poll. */
const SHARE_ID = "live-vehicles";

/**
 * Oldest a shared read may be and still be used: two polls and a slow third, so
 * one missed poll does not send every reader's request to AT.
 */
export const SHARE_MAX_AGE_MS = 5 * 60_000;

/** The live vehicles with the time their feeds were read. */
export interface SharedVehicles {
  /** When the feeds were read, epoch milliseconds. */
  at: number;
  /** Every live vehicle with a position, finished trips included. */
  list: LiveVehicle[];
}

/**
 * Leave a poll's vehicles for the website.
 * @param shared - The vehicles and when they were read.
 */
export async function shareLiveVehicles(shared: SharedVehicles): Promise<void> {
  const value = JSON.stringify(shared);
  await prisma.setting.upsert({
    where: { id: SHARE_ID },
    update: { value },
    create: { id: SHARE_ID, value },
  });
}

/**
 * The last poll's vehicles, when they are recent enough to show.
 * @param now - The current instant, epoch milliseconds.
 * @returns The vehicles, or null when there are none, they are old or they cannot be read.
 */
export async function readSharedVehicles(now: number = Date.now()): Promise<SharedVehicles | null> {
  try {
    const row = await prisma.setting.findUnique({ where: { id: SHARE_ID } });
    if (!row) return null;
    const shared = JSON.parse(row.value) as SharedVehicles;
    return Array.isArray(shared.list) && now - shared.at <= SHARE_MAX_AGE_MS ? shared : null;
  } catch {
    // The caller asks AT instead, within its own cap.
    return null;
  }
}
