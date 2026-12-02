// tests/lib/map/tiles.test.ts
// Unit tests for choosing when the CARTO key goes out with tile requests.
import { cartoTileUrl } from "@/lib/map/tiles";
import { describe, expect, it } from "vitest";

const SITE = "transit.example.nz";

describe("cartoTileUrl", () => {
  it("sends the key, encoded, from a public host", () => {
    expect(cartoTileUrl(SITE, "k 1")).toMatch(/\{r\}\.png\?key=k%201$/);
  });

  it("leaves the key off loopback, which CARTO cannot allow-list", () => {
    expect(cartoTileUrl("localhost:3000", "k")).not.toContain("key=");
    expect(cartoTileUrl("127.0.0.1:3100", "k")).not.toContain("key=");
    expect(cartoTileUrl("[::1]:3000", "k")).not.toContain("key=");
  });

  it("requests keyless tiles without a key", () => {
    expect(cartoTileUrl(SITE, undefined)).not.toContain("key=");
  });
});
