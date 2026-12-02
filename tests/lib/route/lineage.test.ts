// tests/lib/route/lineage.test.ts
// The CRL train-line succession that redirects a retired line's URL, and the
// next.config redirects that must agree with it.
import { successorSlug } from "@/lib/route/lineage";
import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";

/** Every retired line's URL and the URL it moves to. */
const REDIRECTS = [
  ["/route/STH", "/route/S-C"],
  ["/route/EAST", "/route/E-W"],
  ["/route/WEST", "/route/E-W"],
  ["/route/ONE", "/route/O-W"],
];

describe("successorSlug", () => {
  it("names the line a retired slug moves to", () => {
    expect(successorSlug("STH")).toBe("S-C");
    expect(successorSlug("ONE")).toBe("O-W");
    expect(successorSlug("sth")).toBe("S-C");
  });

  it("sends both merged lines to the same successor", () => {
    expect(successorSlug("EAST")).toBe("E-W");
    expect(successorSlug("WEST")).toBe("E-W");
  });

  it("is null for lines that are not retired", () => {
    expect(successorSlug("S-C")).toBeNull();
    expect(successorSlug("HUIA")).toBeNull();
    expect(successorSlug("NX1")).toBeNull();
  });
});

describe("retired line redirects in next.config", () => {
  it("send every retired line to its successor, and name no other line", async () => {
    const rules = (await nextConfig.redirects!()).filter((r) => !r.source.includes(":"));
    const pairs = rules.map((r) => [r.source, r.destination]);
    expect(pairs.sort()).toEqual([...REDIRECTS].sort());
  });

  it("agree with the succession table", () => {
    for (const [source, destination] of REDIRECTS) {
      expect(`/route/${successorSlug(source!.slice("/route/".length))}`).toBe(destination);
    }
  });
});
