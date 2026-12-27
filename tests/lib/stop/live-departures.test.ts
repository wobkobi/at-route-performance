import type { ScheduledDeparture } from "@/lib/feed/at-stop-trips";
import {
  departuresWithinHorizon,
  liveStatusText,
  mergeLiveStatus,
  nextDeparturesCount,
  platformCellLabel,
} from "@/lib/stop/live-departures";
import { describe, expect, it } from "vitest";

/**
 * A departure at a GTFS time, with the fields the filter does not read left bare.
 * @param departureTime - The GTFS `HH:MM:SS`, or null for a row AT gave no time.
 * @returns The departure.
 */
function dep(departureTime: string | null): ScheduledDeparture {
  return {
    tripId: `t-${departureTime}`,
    routeId: "r",
    stopId: "s",
    headsign: null,
    stopHeadsign: null,
    directionId: null,
    departureTime,
  };
}

describe("departuresWithinHorizon", () => {
  const noon = 12 * 3600;
  it("keeps departures from now to an hour out, and drops untimed rows", () => {
    const rows = [
      dep("11:59:00"),
      dep("12:00:00"),
      dep("12:45:00"),
      dep("13:00:00"),
      dep("13:01:00"),
      dep(null),
    ];
    expect(departuresWithinHorizon(rows, noon).map((d) => d.departureTime)).toEqual([
      "12:00:00",
      "12:45:00",
      "13:00:00",
    ]);
  });
});

describe("mergeLiveStatus", () => {
  it("puts a cancellation first, then the stop's own prediction, then the vehicle", () => {
    const out = mergeLiveStatus(["a", "b", "c", "d"], {
      cancelled: new Set(["a"]),
      atStop: new Map([
        ["a", 60],
        ["b", 120],
      ]),
      vehicle: new Map([
        ["b", 600],
        ["c", -90],
      ]),
    });
    expect(out.get("a")).toEqual({ kind: "cancelled" });
    expect(out.get("b")).toEqual({ kind: "delay", delaySec: 120 });
    expect(out.get("c")).toEqual({ kind: "delay", delaySec: -90 });
    expect(out.has("d")).toBe(false);
  });
});

describe("liveStatusText", () => {
  it("words a run by whole minutes", () => {
    expect(liveStatusText({ kind: "cancelled" }, "BUS")).toEqual({
      text: "Cancelled",
      tone: "cancelled",
    });
    expect(liveStatusText({ kind: "delay", delaySec: 20 }, "BUS").text).toBe("On time");
    expect(liveStatusText({ kind: "delay", delaySec: 180 }, "BUS").text).toBe("3 min late");
    expect(liveStatusText({ kind: "delay", delaySec: -120 }, "BUS").text).toBe("2 min early");
  });

  it("never words an on-time run as reaching the limit", () => {
    /**
     * The words and colour for a bus this far off.
     * @param delaySec - Seconds late, negative for early.
     * @returns The text and tone.
     */
    const at = (delaySec: number): object => liveStatusText({ kind: "delay", delaySec }, "BUS");
    expect(at(299)).toEqual({ text: "4 min late", tone: "ontime" });
    expect(at(300)).toEqual({ text: "5 min late", tone: "late" });
    expect(at(-59)).toEqual({ text: "On time", tone: "ontime" });
    expect(at(-60)).toEqual({ text: "1 min early", tone: "early" });
  });

  it("colours a delay inside the on-time window as on time", () => {
    expect(liveStatusText({ kind: "delay", delaySec: 180 }, "BUS").tone).toBe("ontime");
    expect(liveStatusText({ kind: "delay", delaySec: 600 }, "BUS").tone).toBe("late");
  });
});

describe("nextDeparturesCount", () => {
  it("shrinks as the board grows and hides once it fills the column", () => {
    expect(nextDeparturesCount(0)).toBe(5);
    expect(nextDeparturesCount(2)).toBe(4);
    expect(nextDeparturesCount(4)).toBe(2);
    expect(nextDeparturesCount(5)).toBe(0);
    expect(nextDeparturesCount(12)).toBe(0);
  });
});

describe("platformCellLabel", () => {
  it("drops the noun the column already names", () => {
    expect(platformCellLabel("Platform 2", "platform")).toBe("2");
    expect(platformCellLabel("Stop D", "stop")).toBe("D");
    expect(platformCellLabel("2", "platform")).toBe("2");
    expect(platformCellLabel("Pier 1", "platform")).toBe("Pier 1");
  });
});
