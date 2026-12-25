// tests/lib/data/network-lines.test.ts
// Tests how the live map's route lines are stored and handed back: a build with nothing to draw
// must not replace good lines, and the website must never build them itself.
import {
  getNetworkLinesJson,
  NETWORK_LINES_SETTING,
  storeNetworkLines,
} from "@/lib/data/network-lines";
import type { NetworkLine } from "@/types/api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { aggregateRows, readDirectoryRoutes, readAllShapes, getSetting, setSetting } = vi.hoisted(
  () => ({
    aggregateRows: vi.fn(),
    readDirectoryRoutes: vi.fn(),
    readAllShapes: vi.fn(),
    getSetting: vi.fn(),
    setSetting: vi.fn(),
  }),
);
vi.mock("@/lib/data/raw", () => ({ aggregateRows }));
vi.mock("@/lib/data/routes", () => ({ readDirectoryRoutes }));
vi.mock("@/lib/data/shapes", () => ({ readAllShapes }));
vi.mock("@/lib/feed/gtfs-settings", () => ({ getSetting, setSetting }));
vi.mock("@/lib/mem-cache", () => ({
  /**
   * Run the read each time, holding nothing.
   * @param cb - The read.
   * @returns The read itself.
   */
  unstable_cache: (cb: () => unknown) => cb,
}));

beforeEach(() => {
  vi.resetAllMocks();
  aggregateRows.mockResolvedValue([{ _id: { routeId: "70-201", shapeId: "a" }, trips: 5 }]);
  readDirectoryRoutes.mockResolvedValue([
    { routeId: "70-201", shortName: "70", longName: "Botany", mode: "BUS", colour: null },
  ]);
  readAllShapes.mockResolvedValue([
    {
      id: "a",
      points: [
        [174.76, -36.85],
        [174.78, -36.87],
      ],
    },
  ]);
});

describe("storeNetworkLines", () => {
  it("stores the built lines as JSON", async () => {
    expect(await storeNetworkLines()).toBe(1);
    const [key, value] = setSetting.mock.calls[0] as [string, string];
    expect(key).toBe(NETWORK_LINES_SETTING);
    const [line] = JSON.parse(value) as NetworkLine[];
    expect(line).toMatchObject({ slug: "70", name: "Botany", mode: "BUS" });
    expect(line?.runs[0]?.path.slice(0, 2)).toEqual([-36.85, 174.76]);
  });

  it("keeps the stored lines when there is nothing to draw", async () => {
    readAllShapes.mockResolvedValue([]);
    await expect(storeNetworkLines()).rejects.toThrow("no route has a line");
    expect(setSetting).not.toHaveBeenCalled();
  });
});

describe("getNetworkLinesJson", () => {
  it("returns the stored JSON without building anything", async () => {
    getSetting.mockResolvedValue("[]");
    expect(await getNetworkLinesJson()).toBe("[]");
    expect(readAllShapes).not.toHaveBeenCalled();
  });

  it("looks again when the held answer is that nothing is stored", async () => {
    getSetting.mockResolvedValueOnce(null).mockResolvedValueOnce("[1]");
    expect(await getNetworkLinesJson()).toBe("[1]");
  });
});
