// tests/lib/map/tiles.test.ts
// Unit tests for the CARTO tile URL: when the key goes out, 1x tiles, and the hosts.
import { cartoTileUrl, TILE_ORIGINS } from "@/lib/map/tiles";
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

describe("cartoTileUrl retina", () => {
  it("keeps the retina placeholder by default", () => {
    expect(cartoTileUrl(SITE, undefined)).toContain("{r}");
  });

  it("drops it for 1x tiles, key and all", () => {
    expect(cartoTileUrl(SITE, undefined, false)).not.toContain("{r}");
    expect(cartoTileUrl(SITE, "k", false)).toMatch(/\{y\}\.png\?key=k$/);
  });
});

describe("TILE_ORIGINS", () => {
  it("names one https origin per tile subdomain", () => {
    expect(TILE_ORIGINS).toEqual([
      "https://a.basemaps.cartocdn.com",
      "https://b.basemaps.cartocdn.com",
      "https://c.basemaps.cartocdn.com",
      "https://d.basemaps.cartocdn.com",
    ]);
  });
});
