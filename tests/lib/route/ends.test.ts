// tests/lib/route/ends.test.ts
import { headsignEnds, routeEnds } from "@/lib/route/ends";
import { describe, expect, it } from "vitest";

describe("headsignEnds", () => {
  it("drops the via tail, however many words it runs to", () => {
    expect(headsignEnds("Britomart To Waikowhai Via Mt Eden Rd And Hillsborough Rd")).toEqual({
      from: "Britomart",
      to: "Waikowhai",
    });
  });

  it("keeps a multi-word origin whole", () => {
    expect(headsignEnds("Half Moon Bay To Downtown Pier 5")).toEqual({
      from: "Half Moon Bay",
      to: "Downtown Pier 5",
    });
  });

  it("names nothing for a loop or a round trip", () => {
    expect(headsignEnds("Royal Heights Loop")).toBeNull();
    expect(headsignEnds("Britomart To Britomart")).toBeNull();
    expect(headsignEnds(null)).toBeNull();
  });
});

describe("routeEnds", () => {
  it("reads the busiest pattern that names two places", () => {
    expect(
      routeEnds([
        { headsign: "Panmure To Britomart Via Ellerslie", tripCount: 5 },
        { headsign: "Royal Heights Loop", tripCount: 400 },
        { headsign: "Britomart To Botany Via Panmure", tripCount: 292 },
      ]),
    ).toBe("Britomart - Botany");
  });

  it("is null when no headsign names two places", () => {
    expect(routeEnds([{ headsign: "Royal Heights Loop", tripCount: 3 }])).toBeNull();
    expect(routeEnds([])).toBeNull();
  });
});
