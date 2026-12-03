import { tripOriginBack, tripOriginParams } from "@/lib/trip/origin";
import { describe, expect, it } from "vitest";

describe("tripOriginParams", () => {
  it("names the origin and carries the list's view", () => {
    expect(
      tripOriginParams("cancellations", { window: "week", route: "70", mode: undefined }),
    ).toEqual({ from: "cancellations", window: "week", route: "70" });
  });

  it("drops a value outside the safe shape", () => {
    expect(tripOriginParams("shame", { route: "//evil.example" })).toEqual({ from: "shame" });
  });
});

describe("tripOriginBack", () => {
  it("returns the origin list with its view", () => {
    expect(
      tripOriginBack({ from: "cancellations", day: "2026-11-30", route: "NX1", d: "x" }),
    ).toEqual({
      href: "/cancellations?day=2026-11-30&route=NX1",
      label: "cancellations",
    });
    expect(tripOriginBack({ from: "shame" })).toEqual({
      href: "/shame/trip",
      label: "worst trips",
    });
  });

  it("carries the board's hours under their own name, so the trip page's route board ignores them", () => {
    const params = tripOriginParams("shame", { day: "2026-12-03", hours: "7-9" });
    expect(params).toEqual({ from: "shame", day: "2026-12-03", ohours: "7-9" });
    expect(tripOriginBack(params)?.href).toBe("/shame/trip?day=2026-12-03&hours=7-9");
  });

  it("ignores an unknown or inherited origin", () => {
    expect(tripOriginBack({ from: "https://evil.example" })).toBeNull();
    expect(tripOriginBack({ from: "toString" })).toBeNull();
    expect(tripOriginBack({ from: ["cancellations"] })).toBeNull();
    expect(tripOriginBack({})).toBeNull();
  });
});
