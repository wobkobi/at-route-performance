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

  it("drops a train platform, a loop direction and stray quotes, but keeps a pier", () => {
    expect(headsignEnds("Swanson 1 To Manukau 1 Via Waitemata 1")).toEqual({
      from: "Swanson",
      to: "Manukau",
    });
    expect(headsignEnds('"Newmarket 2 Anti Clockwise To Pukekohe 1 Via NKT 4')).toEqual({
      from: "Newmarket",
      to: "Pukekohe",
    });
    expect(headsignEnds("Manukau 2 Clockwise To Newmarket 2")).toEqual({
      from: "Manukau",
      to: "Newmarket",
    });
    expect(headsignEnds("Half Moon Bay To Downtown Pier 5")?.to).toBe("Downtown Pier 5");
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
