// tests/lib/feed/alert-type.test.ts
// Unit tests for the alert kinds the alerts page's Type filter offers.

import { alertType, parseAlertType } from "@/lib/feed/alert-type";
import { describe, expect, it } from "vitest";

describe("alertType", () => {
  it("files a trip-level alert as a cancelled trip whatever its effect", () => {
    expect(alertType({ effect: "NO_SERVICE", informed_entity: [{ trip_id: "t1" }] })).toBe(
      "cancelled",
    );
  });

  it("reads every other alert's kind from its effect", () => {
    /**
     *
     * @param effect
     */
    /**
     * The kind of a route-level alert with the given effect.
     * @param effect - AT's raw effect, if any.
     * @returns The kind.
     */
    const at = (effect?: string): string => alertType({ effect, informed_entity: [{}] });
    expect(at("NO_SERVICE")).toBe("closed");
    expect(at("DETOUR")).toBe("detour");
    expect(at("STOP_MOVED")).toBe("stop-moved");
    expect(at("REDUCED_SERVICE")).toBe("delays");
    expect(at("MODIFIED_SERVICE")).toBe("changed");
    expect(at("ACCESSIBILITY_ISSUE")).toBe("accessibility");
    expect(at("UNKNOWN_EFFECT")).toBe("other");
    expect(at(undefined)).toBe("other");
  });
});

describe("parseAlertType", () => {
  it("keeps a known kind and drops anything else", () => {
    expect(parseAlertType("detour")).toBe("detour");
    expect(parseAlertType("DETOUR")).toBeNull();
    expect(parseAlertType(undefined)).toBeNull();
  });
});
