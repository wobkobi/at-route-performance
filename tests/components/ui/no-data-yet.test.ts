// tests/components/ui/no-data-yet.test.ts
// The empty screen only points at the live map when the map has vehicles on it.
import { LiveLink } from "@/components/ui/NoDataYet";
import { getLiveVehicles, type LiveVehicle } from "@/lib/feed/vehicles";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/feed/vehicles", () => ({ getLiveVehicles: vi.fn() }));

describe("LiveLink", () => {
  it("links to the live map while vehicles are running", async () => {
    vi.mocked(getLiveVehicles).mockResolvedValue([{ vehicleId: "1" } as LiveVehicle]);
    expect((await LiveLink())?.props).toMatchObject({ href: "/live" });
  });

  it("is left out when nothing is running or AT does not answer", async () => {
    vi.mocked(getLiveVehicles).mockResolvedValueOnce([]);
    expect(await LiveLink()).toBeNull();
    vi.mocked(getLiveVehicles).mockRejectedValueOnce(new Error("AT vehicle locations 403"));
    expect(await LiveLink()).toBeNull();
  });
});
