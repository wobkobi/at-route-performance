import { boundFor, departureLabel } from "@/lib/trip/departure-label";
import { describe, expect, it } from "vitest";

describe("departureLabel", () => {
  it("drops the origin and splits the via", () => {
    expect(departureLabel("City Centre To New Lynn Via Great North Rd", "NEW LYNN", "BUS")).toEqual(
      {
        destination: "New Lynn",
        via: "Great North Rd",
      },
    );
  });

  it("reads the same headsign in lower case", () => {
    expect(departureLabel("Lincoln Rd to New Lynn via Henderson", "NEW LYNN", "BUS")).toEqual({
      destination: "New Lynn",
      via: "Henderson",
    });
  });

  it("keeps a compound origin out of the destination", () => {
    expect(
      departureLabel(
        "New Lynn And Blockhouse Bay To City Centre Via Sandringham R",
        "CITY CENTRE",
        "BUS",
      ),
    ).toEqual({ destination: "City Centre", via: "Sandringham R" });
  });

  it("names a headsign with no via", () => {
    expect(departureLabel("Britomart To Onehunga", "ONEHUNGA", "BUS")).toEqual({
      destination: "Onehunga",
      via: null,
    });
  });

  it("strips a train's platform numbers before splitting", () => {
    expect(
      departureLabel(
        "Henderson 1 To Manukau 1 Via Waitemata 1",
        "Manukau via City Centre",
        "TRAIN",
      ),
    ).toEqual({ destination: "Manukau", via: "Waitemata" });
  });

  it("leaves a bus headsign's numbers alone", () => {
    expect(departureLabel("Botany To Highland Park 2 Via Pakuranga", null, "BUS")).toEqual({
      destination: "Highland Park 2",
      via: "Pakuranga",
    });
  });

  // Measured at Freemans Bay School on 25 Sep 2026: all 37 departures carry this
  // pair, and "Britomart" is the only one of the two a waiting rider can use.
  it("answers a loop from the stop's own headsign", () => {
    expect(departureLabel("Freemans Bay Loop", "BRITOMART", "BUS")).toEqual({
      destination: "Britomart",
      via: null,
    });
  });

  it("answers a Link the same way", () => {
    expect(departureLabel("Inner Link Clockwise", "INNER LINK", "BUS")).toEqual({
      destination: "Inner Link",
      via: null,
    });
  });

  it("keeps a plainly written headsign as it is", () => {
    expect(departureLabel("South Lynn Loop", "Onehunga via Grafton", "TRAIN")).toEqual({
      destination: "Onehunga via Grafton",
      via: null,
    });
  });

  it("falls back to the trip headsign when the stop names nothing", () => {
    expect(departureLabel("Royal Heights Loop", null, "BUS")).toEqual({
      destination: "Royal Heights Loop",
      via: null,
    });
  });

  it("says nothing rather than empty when AT names neither", () => {
    expect(departureLabel(null, null, "BUS")).toEqual({ destination: null, via: null });
  });

  it("does not read a place name as the word to", () => {
    expect(departureLabel("Papatoetoe To Otahuhu", null, "BUS")).toEqual({
      destination: "Otahuhu",
      via: null,
    });
  });
});

describe("boundFor", () => {
  it("names where the run is going, not where it started", () => {
    expect(boundFor("Lincoln Rd to New Lynn via Henderson", "BUS")).toBe(
      "to New Lynn via Henderson",
    );
    expect(boundFor("New Lynn To Lincoln Rd Via Henderson", "BUS")).toBe(
      "to Lincoln Rd via Henderson",
    );
  });

  it("drops a train's platform numbers", () => {
    expect(boundFor("Henderson 1 To Manukau 1 Via Waitemata 1", "TRAIN")).toBe(
      "to Manukau via Waitemata",
    );
  });

  it("drops a train's via when it only names platforms by code", () => {
    expect(boundFor("Pukekohe 3 Clockwise To Newmarket 2 Via NKT1, PPK 3", "TRAIN")).toBe(
      "to Newmarket",
    );
    expect(boundFor("Newmarket 2 Anti Clockwise To Puhinui 2 Via NKT 4", "TRAIN")).toBe(
      "to Puhinui",
    );
    expect(boundFor("Newmarket 2 To Manukau 1 Via CRL", "TRAIN")).toBe("to Manukau via Crl");
  });

  it("keeps a headsign with no origin whole", () => {
    expect(boundFor("Freemans Bay Loop", "BUS")).toBe("to Freemans Bay Loop");
  });

  it("names nothing for a missing or number-only headsign", () => {
    expect(boundFor(null, "BUS")).toBeNull();
    expect(boundFor("", "BUS")).toBeNull();
    expect(boundFor("123", "BUS")).toBeNull();
  });
});
