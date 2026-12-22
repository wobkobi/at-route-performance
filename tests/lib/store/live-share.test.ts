// tests/lib/store/live-share.test.ts
// The website shows the last poll's vehicles, but only while they are recent.
import { readSharedVehicles, SHARE_MAX_AGE_MS, shareLiveVehicles } from "@/lib/store/live-share";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, upsert } = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { setting: { findUnique, upsert } } }));

const AT = 1_800_000_000_000;
const shared = { at: AT, list: [] };

describe("live-share", () => {
  beforeEach(() => {
    findUnique.mockReset();
    upsert.mockReset().mockResolvedValue({});
  });

  it("reads back what a poll shared, until it is too old", async () => {
    await shareLiveVehicles(shared);
    const { value } = (upsert.mock.calls[0]![0] as { create: { value: string } }).create;
    findUnique.mockResolvedValue({ value });
    expect(await readSharedVehicles(AT + SHARE_MAX_AGE_MS)).toEqual(shared);
    expect(await readSharedVehicles(AT + SHARE_MAX_AGE_MS + 1)).toBeNull();
  });

  it("gives nothing when no poll has shared, the value is damaged or the database is down", async () => {
    findUnique.mockResolvedValueOnce(null);
    expect(await readSharedVehicles(AT)).toBeNull();
    findUnique.mockResolvedValueOnce({ value: "{" });
    expect(await readSharedVehicles(AT)).toBeNull();
    findUnique.mockRejectedValueOnce(new Error("down"));
    expect(await readSharedVehicles(AT)).toBeNull();
  });
});
