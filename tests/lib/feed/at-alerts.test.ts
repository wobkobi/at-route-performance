// tests/lib/feed/at-alerts.test.ts
// Unit tests for the service-alert filters and severity grading in at-alerts.ts.

import { matchAlertSuggestions } from "@/lib/feed/alert-search";
import {
  alertEffectLabel,
  alertMatches,
  alertModes,
  alertPeriodToShow,
  alertRouteIds,
  alertSeverity,
  alertsForMode,
  alertsForRoute,
  alertsForStop,
  alertsForTrip,
  type AlertStopRow,
  alertSuggestionCandidates,
  extractText,
  foldTripAlerts,
  hasSevereAlert,
  isAlertUpcoming,
  networkWideAlerts,
  nextAlertPeriod,
  rankAlerts,
  resolveAlertRoutes,
  resolveAlertStops,
  routeIdsInText,
  type ServiceAlert,
  servingModes,
  toServiceAlerts,
} from "@/lib/feed/at-alerts";
import type { Mode } from "@/lib/mode";
import { describe, expect, it } from "vitest";

/**
 * Build a minimal alert whose informed entities carry the given route ids.
 * @param id - Alert id.
 * @param routeIds - Feed route ids for the informed entities.
 * @returns A minimal {@link ServiceAlert}.
 */
function alert(id: string, routeIds: (string | undefined)[]): ServiceAlert {
  return {
    id,
    active_period: [],
    informed_entity: routeIds.map((route_id) => (route_id === undefined ? {} : { route_id })),
  };
}

describe("upcoming alerts", () => {
  const now = new Date(1_000_000 * 1000);
  const DAY = 86_400;
  /**
   * An alert with the given periods, offsets in seconds from `now`.
   * @param periods - Start and end offsets.
   * @returns A minimal {@link ServiceAlert}.
   */
  const timed = (periods: [number, number][]): ServiceAlert => ({
    ...alert("t", []),
    active_period: periods.map(([s, e]) => ({ start: 1_000_000 + s, end: 1_000_000 + e })),
  });

  it("finds the next occurrence of a recurring alert between occurrences", () => {
    const nightly = timed([
      [-DAY, -DAY + 3600],
      [2 * DAY, 2 * DAY + 3600],
      [DAY, DAY + 3600],
    ]);
    expect(nextAlertPeriod(nightly, now)?.start).toBe(1_000_000 + DAY);
    expect(isAlertUpcoming(nightly, now)).toBe(true);
    expect(alertPeriodToShow(nightly, now)?.start).toBe(1_000_000 + DAY);
  });

  it("shows the running period of an active alert, not the first listed", () => {
    const a = timed([
      [-3 * DAY, -3 * DAY + 60],
      [-60, 60],
    ]);
    expect(isAlertUpcoming(a, now)).toBe(false);
    expect(alertPeriodToShow(a, now)?.start).toBe(1_000_000 - 60);
  });

  it("leaves out an alert past the week ahead, or one already over", () => {
    expect(isAlertUpcoming(timed([[8 * DAY, 9 * DAY]]), now)).toBe(false);
    expect(isAlertUpcoming(timed([[-2 * DAY, -DAY]]), now)).toBe(false);
    expect(nextAlertPeriod(timed([[-2 * DAY, -DAY]]), now)).toBeNull();
  });
});

describe("alertsForRoute", () => {
  const alerts = [
    alert("a1", ["NX1-202409"]),
    alert("a2", ["501-217", "502-217"]),
    alert("a3", [undefined]), // stop-only entity
    alert("a4", ["EAST-201"]),
  ];

  it("matches versioned feed route ids against version-stripped slugs", () => {
    expect(alertsForRoute(alerts, ["NX1"]).map((a) => a.id)).toEqual(["a1"]);
    expect(alertsForRoute(alerts, ["502"]).map((a) => a.id)).toEqual(["a2"]);
  });
  it("matches when the caller passes a full versioned id", () => {
    expect(alertsForRoute(alerts, ["EAST-201"]).map((a) => a.id)).toEqual(["a4"]);
  });
  it("returns nothing for unrelated routes or entities without a route id", () => {
    expect(alertsForRoute(alerts, ["WEST"])).toEqual([]);
  });
});

/**
 * Build a minimal alert whose informed entities carry the given stop ids.
 * @param id - Alert id.
 * @param stopIds - Raw GTFS stop ids for the informed entities.
 * @returns A minimal {@link ServiceAlert}.
 */
function stopAlert(id: string, stopIds: string[]): ServiceAlert {
  return {
    id,
    active_period: [],
    informed_entity: stopIds.map((stop_id) => ({ stop_id })),
  };
}

describe("alertsForStop", () => {
  const alerts = [
    stopAlert("s1", ["9312-e5a780ea"]),
    stopAlert("s2", ["1534-a48bd69a"]),
    alert("s3", ["NX1-202409"]),
  ];

  it("matches a plain stop by its own id", () => {
    expect(alertsForStop(alerts, ["1534-a48bd69a"]).map((a) => a.id)).toEqual(["s2"]);
  });

  it("matches a station through any of its platform ids", () => {
    // The feed only ever names a raw platform, so a station has to be expanded
    // to its members - matching its own "station:" id found nothing at all.
    expect(alertsForStop(alerts, ["9312-e5a780ea", "9313-4b1bb1e7"]).map((a) => a.id)).toEqual([
      "s1",
    ]);
  });

  it("ignores route-only alerts and unknown stops", () => {
    expect(alertsForStop(alerts, ["station:105-474861ff"])).toEqual([]);
    expect(alertsForStop(alerts, [])).toEqual([]);
  });

  it("matches a station page through the stop pages an alert resolved to", () => {
    const named = {
      ...stopAlert("s4", ["105-474861ff"]),
      stops: [{ id: "station:105-474861ff", name: "Newmarket Train Station" }],
    };
    expect(alertsForStop([named], ["station:105-474861ff"]).map((a) => a.id)).toEqual(["s4"]);
  });
});

describe("resolveAlertStops", () => {
  const rows = new Map<string, AlertStopRow>([
    ["2885-a4c2ec2f", { name: "Helvetia Road", code: "2885" }],
    ["2887-e31df04d", { name: "Helvetia Road", code: "2887" }],
    [
      "9312-e5a780ea",
      { name: "Newmarket Train Station 1", parentStation: "105-474861ff", platformCode: "1" },
    ],
    [
      "9313-4b1bb1e7",
      { name: "Newmarket Train Station 2", parentStation: "105-474861ff", platformCode: "2" },
    ],
    ["105-474861ff", { name: "Newmarket Train Station" }],
    ["7344-eedcc095", { name: "Turua Street", code: "7344" }],
  ]);
  const parents = new Set(["105-474861ff"]);

  it("collapses a station's platforms into one link to its page", () => {
    const stops = resolveAlertStops(
      stopAlert("a", ["9312-e5a780ea", "9313-4b1bb1e7"]),
      rows,
      parents,
    );
    expect(stops).toEqual([{ id: "station:105-474861ff", name: "Newmarket Train Station" }]);
  });

  it("links a station the feed names itself to the station page", () => {
    expect(resolveAlertStops(stopAlert("a", ["105-474861ff"]), rows, parents)).toEqual([
      { id: "station:105-474861ff", name: "Newmarket Train Station" },
    ]);
  });

  it("keeps the feed's order, drops unknown stops, and tells same-named stops apart", () => {
    const stops = resolveAlertStops(
      stopAlert("a", ["7344-eedcc095", "2885-a4c2ec2f", "nope", "2887-e31df04d", "2885-a4c2ec2f"]),
      rows,
      parents,
    );
    expect(stops).toEqual([
      { id: "7344-eedcc095", name: "Turua Street" },
      { id: "2885-a4c2ec2f", name: "Helvetia Road (2885)" },
      { id: "2887-e31df04d", name: "Helvetia Road (2887)" },
    ]);
  });
});

describe("alertModes and alertsForMode", () => {
  const routeModes = new Map<string, Mode>([
    ["392-203", "BUS"],
    ["STH-201", "TRAIN"],
  ]);

  it("reads each named route's mode and each route_type", () => {
    expect(alertModes(alert("a", ["STH-201", "392-203", "392-203"]), routeModes)).toEqual([
      "BUS",
      "TRAIN",
    ]);
    expect(
      alertModes({ ...alert("b", []), informed_entity: [{ route_type: 4 }] }, routeModes),
    ).toEqual(["FERRY"]);
    expect(alertModes(stopAlert("c", ["2885-a4c2ec2f"]), routeModes)).toEqual([]);
  });

  it("reads a stop-only alert's mode from the routes serving its stops", () => {
    const stopModes = servingModes(
      ["7320-aaa", "station-1", "school-only", "school-platform"],
      new Map([["station-1", ["9312-plat"]]]),
      new Set(["school-only"]),
      [
        { id: "392-203", variants: [{ stopIds: ["7320-aaa", "7321-bbb"] }] },
        { id: "STH-201", variants: [{ stopIds: ["9312-plat"] }] },
      ],
      routeModes,
    );
    expect(alertModes(stopAlert("bus", ["7320-aaa"]), routeModes, stopModes)).toEqual(["BUS"]);
    expect(alertModes(stopAlert("stn", ["station-1"]), routeModes, stopModes)).toEqual(["TRAIN"]);
    // A lone pole only school routes serve reads as a bus stop; any other
    // unmatched stop stays modeless, so every mode filter keeps it.
    expect(alertModes(stopAlert("sch", ["school-only"]), routeModes, stopModes)).toEqual(["BUS"]);
    expect(alertModes(stopAlert("plt", ["school-platform"]), routeModes, stopModes)).toEqual([]);
    const bus: ServiceAlert = {
      ...stopAlert("bus", ["7320-aaa"]),
      modes: alertModes(stopAlert("bus", ["7320-aaa"]), routeModes, stopModes),
    };
    expect(alertsForMode([bus], "TRAIN")).toEqual([]);
  });

  it("keeps an alert touching no mode under every mode", () => {
    const train: ServiceAlert = { ...alert("t", []), modes: ["TRAIN"] };
    const everywhere: ServiceAlert = { ...alert("n", []), modes: [] };
    const unresolved = alert("u", []);
    /**
     * The ids of the alerts a mode keeps.
     * @param mode - The mode, or null for all.
     * @returns Their ids.
     */
    const ids = (mode: Mode | null): string[] =>
      alertsForMode([train, everywhere, unresolved], mode).map((a) => a.id);
    expect(ids("BUS")).toEqual(["n", "u"]);
    expect(ids("TRAIN")).toEqual(["t", "n", "u"]);
    expect(ids(null)).toEqual(["t", "n", "u"]);
  });
});

describe("alertRouteIds", () => {
  it("lists one id per route page, in the feed's order", () => {
    expect(alertRouteIds(alert("a", ["396-203", "392-203", "396-204", undefined]))).toEqual([
      "396-203",
      "392-203",
    ]);
  });
});

describe("rankAlerts", () => {
  it("puts service-stopping alerts first, then the widest, then the most routes", () => {
    const notice = { ...effectAlert("notice", "OTHER_EFFECT"), informed_entity: [] };
    const oneTrip = tripAlert("trip", "t1");
    const oneRoute = { ...alert("one", ["70-203"]), effect: "DETOUR" };
    const twoRoutes = { ...alert("two", ["70-203", "72-203"]), effect: "DETOUR" };
    const network = effectAlert("network", "NO_SERVICE");
    expect(rankAlerts([notice, oneTrip, oneRoute, twoRoutes, network]).map((a) => a.id)).toEqual([
      "network",
      "two",
      "one",
      "trip",
      "notice",
    ]);
  });
});

describe("alertMatches", () => {
  const detour: ServiceAlert = {
    ...alert("d", ["392-203"]),
    header_text: { translation: [{ text: "Detour: Routes 392 and 396", language: "en" }] },
    description_text: { translation: [{ text: "Works on Tāmaki Drive", language: "en" }] },
    stops: [{ id: "2885-a4c2ec2f", name: "Helvetia Road" }],
  };

  it("matches the text, route codes and stop names, folded", () => {
    expect(alertMatches(detour, "tamaki drive")).toBe(true);
    expect(alertMatches(detour, "392")).toBe(true);
    expect(alertMatches(detour, "helvetia rd")).toBe(false);
    expect(alertMatches(detour, "Helvetia-Road")).toBe(true);
    expect(alertMatches(detour, "  ")).toBe(true);
    expect(alertMatches(detour, "ferry")).toBe(false);
  });

  const closure: ServiceAlert = {
    ...alert("c", ["774-203", "S-C-209"]),
    header_text: {
      translation: [{ text: "Bus Stop Closure 7320 - Kelly Tarltons", language: "en" }],
    },
    description_text: {
      translation: [
        { text: "Use the following stops from Monday to Wednesday at the school", language: "en" },
      ],
    },
    stops: [{ id: "7320-a", name: "Kelly Tarlton's" }],
  };

  it("matches a code only as a whole route code or word", () => {
    // "ow" sits in "following" and across "to Wednesday".
    expect(alertMatches(closure, "O-W")).toBe(false);
    expect(
      alertMatches({ ...closure, informed_entity: alert("o", ["O-W-1"]).informed_entity }, "O-W"),
    ).toBe(true);
    expect(alertMatches(closure, "S-C")).toBe(true);
    // "school" in the text holds "sc" but is not the code.
    expect(alertMatches({ ...closure, informed_entity: [] }, "S-C")).toBe(false);
    expect(alertMatches(closure, "7320")).toBe(true);
    expect(alertMatches(closure, "732")).toBe(false);
    expect(alertMatches(closure, "77")).toBe(false);
  });

  it("treats a known letters-only route code as a code", () => {
    const outbound: ServiceAlert = {
      ...alert("ob", []),
      header_text: { translation: [{ text: "Outbound delays on K Rd", language: "en" }] },
    };
    expect(alertMatches(outbound, "OUT")).toBe(true);
    expect(alertMatches(outbound, "OUT", new Set(["out"]))).toBe(false);
    expect(
      alertMatches(
        { ...outbound, informed_entity: alert("o", ["OUT-3"]).informed_entity },
        "OUT",
        new Set(["out"]),
      ),
    ).toBe(true);
    expect(alertMatches(outbound, "K-Rd")).toBe(true);
    expect(alertMatches(outbound, "K-R")).toBe(false);
  });

  it("matches words from their start only", () => {
    expect(alertMatches(closure, "ow")).toBe(false);
    expect(alertMatches(closure, "kelly tarltons")).toBe(true);
    expect(alertMatches(closure, "tarlton's")).toBe(true);
    expect(alertMatches(closure, "follow")).toBe(true);
    expect(alertMatches(closure, "sch")).toBe(true);
  });
});

describe("alert suggestions", () => {
  const a = alert("a", ["O-W-1", "70-2"]);
  const b = { ...alert("b", ["O-W-1", "705-1"]), stops: [{ id: "1", name: "Ōrākei Station" }] };

  it("counts each route and stop once per alert", () => {
    const c = alertSuggestionCandidates([a, b]);
    expect(c).toContainEqual({ kind: "route", text: "O-W", count: 2 });
    expect(c).toContainEqual({ kind: "stop", text: "Ōrākei Station", count: 1 });
  });

  it("offers routes first, exact before prefix, and stops by word start", () => {
    const c = alertSuggestionCandidates([a, b]);
    expect(matchAlertSuggestions(c, "70").map((s) => s.text)).toEqual(["70", "705"]);
    expect(matchAlertSuggestions(c, "o").map((s) => s.text)).toEqual(["O-W", "Ōrākei Station"]);
    expect(matchAlertSuggestions(c, "station").map((s) => s.text)).toEqual(["Ōrākei Station"]);
    expect(matchAlertSuggestions(c, "  ")).toEqual([]);
  });
});

/**
 * Build a minimal alert with the given GTFS-RT effect.
 * @param id - Alert id.
 * @param effect - GTFS-RT `effect` value, or undefined to omit it.
 * @returns A minimal {@link ServiceAlert}.
 */
function effectAlert(id: string, effect?: string): ServiceAlert {
  return { id, active_period: [], informed_entity: [], effect };
}

describe("alertSeverity", () => {
  it("grades service-stopping effects as severe", () => {
    expect(alertSeverity(effectAlert("a", "NO_SERVICE"))).toBe("severe");
    expect(alertSeverity(effectAlert("b", "SIGNIFICANT_DELAYS"))).toBe("severe");
    expect(alertSeverity(effectAlert("c", "DETOUR"))).toBe("severe");
  });

  it("grades routine notices as info, so they cannot read as an emergency", () => {
    expect(alertSeverity(effectAlert("d", "OTHER_EFFECT"))).toBe("info");
    expect(alertSeverity(effectAlert("e", "MODIFIED_SERVICE"))).toBe("info");
    expect(alertSeverity(effectAlert("f"))).toBe("info");
  });
});

/**
 * Build a single-trip cancellation the way AT sends one: a trip entity alone,
 * headed with the route's versioned id.
 * @param id - Alert id.
 * @param tripId - The cancelled trip.
 * @param header - The header text.
 * @returns A minimal {@link ServiceAlert}.
 */
function tripAlert(
  id: string,
  tripId: string,
  header = "Service Cancellation for Route 195-203",
): ServiceAlert {
  return {
    id,
    active_period: [],
    informed_entity: [{ trip_id: tripId }],
    effect: "NO_SERVICE",
    header_text: { translation: [{ text: header, language: "en" }] },
    description_text: { translation: [{ text: "Trip Cancelled", language: "en" }] },
  };
}

describe("toServiceAlerts", () => {
  it("keeps the trip a trip-level entity names", () => {
    const feed = toServiceAlerts({
      entity: [{ id: "c1", alert: { informed_entity: [{ trip: { trip_id: "1195-20310" } }] } }],
    });
    expect(feed.alerts[0]?.informed_entity).toEqual([
      {
        agency_id: undefined,
        route_id: undefined,
        route_type: undefined,
        stop_id: undefined,
        trip_id: "1195-20310",
      },
    ]);
  });
});

describe("routeIdsInText", () => {
  it("finds the versioned id form and leaves the prose form alone", () => {
    expect(routeIdsInText(tripAlert("c1", "t1"))).toEqual(["195-203"]);
    expect(routeIdsInText(tripAlert("d1", "t1", "Detour: Route 781 - Cenotaph Road"))).toEqual([]);
  });

  it("finds a train line whose short name has its own hyphen", () => {
    expect(routeIdsInText(tripAlert("c1", "t1", "Service Cancellation for Route E-W-201"))).toEqual(
      ["E-W-201"],
    );
    expect(routeIdsInText(tripAlert("c2", "t1", "Route NX1-202409 is late"))).toEqual([
      "NX1-202409",
    ]);
  });
});

describe("resolveAlertRoutes", () => {
  const shortNames = new Map([
    ["195-203", "195"],
    ["MTID-241", "MTIA"],
  ]);

  it("routes a trip entity through the trip's metadata and names the route by its short name", () => {
    const resolved = resolveAlertRoutes(
      tripAlert("c1", "t1", "Service Cancellation for Route MTID-241"),
      new Map([["t1", "MTID-241"]]),
      shortNames,
    );
    expect(resolved.informed_entity).toEqual([{ trip_id: "t1", route_id: "MTID-241" }]);
    expect(extractText(resolved.header_text)).toBe("Service Cancellation for Route MTIA");
    expect(extractText(resolved.description_text)).toBe("Trip Cancelled");
  });

  it("falls back to the route the header names for a trip the metadata has not seen", () => {
    const resolved = resolveAlertRoutes(tripAlert("c1", "unseen"), new Map(), shortNames);
    expect(resolved.informed_entity).toEqual([{ trip_id: "unseen", route_id: "195-203" }]);
    expect(extractText(resolved.header_text)).toBe("Service Cancellation for Route 195");
  });

  it("leaves a trip unrouted, and its text as sent, when nothing names a known route", () => {
    const resolved = resolveAlertRoutes(
      tripAlert("c1", "unseen", "Service Cancellation for Route 999-1"),
      new Map(),
      shortNames,
    );
    expect(resolved.informed_entity).toEqual([{ trip_id: "unseen" }]);
    expect(extractText(resolved.header_text)).toBe("Service Cancellation for Route 999-1");
  });

  it("does not re-route an entity that already names its route", () => {
    const a = alert("r1", ["NX1-202409"]);
    expect(resolveAlertRoutes(a, new Map(), shortNames).informed_entity).toEqual([
      { route_id: "NX1-202409" },
    ]);
  });
});

describe("foldTripAlerts", () => {
  /**
   * A routed E-W trip cancellation starting at the given second.
   * @param id - Alert id.
   * @param start - Period start, Unix seconds.
   * @param route - Versioned route id.
   * @returns The alert.
   */
  const cancel = (id: string, start: number, route = "E-W-201"): ServiceAlert => ({
    ...tripAlert(id, `trip-${id}`, `Service Cancellation for Route ${route}`),
    informed_entity: [{ trip_id: `trip-${id}`, route_id: route }],
    active_period: [{ start, end: start + 3600 }],
  });
  const now = new Date(0);

  it("folds one route's trip cancellations into one alert with each run, earliest first", () => {
    const line = alert("r", ["E-W-201"]);
    const folded = foldTripAlerts(
      [cancel("b", 200), line, cancel("a", 100), cancel("c", 300)],
      now,
    );
    expect(folded.map((a) => a.id)).toEqual(["b", "r"]);
    expect(folded[0]?.runs?.map((r) => r.start)).toEqual([100, 200, 300]);
    expect(folded[0]?.informed_entity.map((e) => e.trip_id)).toEqual([
      "trip-b",
      "trip-a",
      "trip-c",
    ]);
    expect(folded[0]?.active_period).toHaveLength(3);
  });

  it("keeps different routes and effects apart, and a lone cancellation as sent", () => {
    const other = cancel("x", 100, "S-C-201");
    const changed = { ...cancel("y", 100), effect: "MODIFIED_SERVICE" };
    const lone = cancel("z", 100);
    const folded = foldTripAlerts([other, changed, lone], now);
    expect(folded).toEqual([other, changed, lone]);
  });
});

describe("networkWideAlerts", () => {
  it("keeps a trip-level alert off the network banner, routed or not", () => {
    const unrouted = tripAlert("c1", "t1");
    const routed = resolveAlertRoutes(unrouted, new Map([["t1", "195-203"]]), new Map());
    const agency: ServiceAlert = {
      id: "n1",
      active_period: [],
      informed_entity: [{ agency_id: "AT" }],
    };
    expect(networkWideAlerts([unrouted, routed, agency]).map((a) => a.id)).toEqual(["n1"]);
  });
});

describe("alertsForTrip", () => {
  const routeWide = alert("r1", ["195-203"]);
  const thisRun = {
    ...tripAlert("c1", "t1"),
    informed_entity: [{ trip_id: "t1", route_id: "195-203" }],
  };
  const otherRun = {
    ...tripAlert("c2", "t2"),
    informed_entity: [{ trip_id: "t2", route_id: "195-203" }],
  };

  it("takes the route's own alerts and the trip's, but not another run's", () => {
    expect(alertsForTrip([routeWide, thisRun, otherRun], "195-203", "t1").map((a) => a.id)).toEqual(
      ["r1", "c1"],
    );
  });

  it("finds a cancelled run's alert on its route page", () => {
    expect(alertsForRoute([thisRun, otherRun], ["195"]).map((a) => a.id)).toEqual(["c1", "c2"]);
  });
});

describe("hasSevereAlert", () => {
  it("is true when any alert in the set is severe", () => {
    expect(hasSevereAlert([effectAlert("a", "OTHER_EFFECT"), effectAlert("b", "NO_SERVICE")])).toBe(
      true,
    );
  });

  it("is false for an all-notice set, and for an empty one", () => {
    expect(hasSevereAlert([effectAlert("a", "OTHER_EFFECT")])).toBe(false);
    expect(hasSevereAlert([])).toBe(false);
  });
});

describe("alertEffectLabel", () => {
  it("names the effects a rider can act on, and nothing else", () => {
    expect(alertEffectLabel("NO_SERVICE")).toBe("NO SERVICE");
    expect(alertEffectLabel("SIGNIFICANT_DELAYS")).toBe("MAJOR DELAYS");
    expect(alertEffectLabel("OTHER_EFFECT")).toBeNull();
    expect(alertEffectLabel("SOMETHING_NEW")).toBeNull();
    expect(alertEffectLabel(undefined)).toBeNull();
  });
});
