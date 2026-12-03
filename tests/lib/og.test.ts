// tests/lib/og.test.ts
// Unit tests for the shared-link card definitions.
import {
  cardCacheControl,
  cardFilterLabel,
  cardPath,
  cardWhenSuffix,
  defaultShareCard,
  homeCardPath,
  homeCardTitle,
  listCardTitle,
  listShareCard,
  pageMetadata,
  parseCardQuery,
  parseHomeCard,
  parseHomeCardQuery,
  parseListCard,
  parseRouteCard,
  parseShameCard,
  parseStopCard,
  parseTripCard,
  shameHeading,
} from "@/lib/og";
import { describe, expect, it } from "vitest";

describe("homeCardPath", () => {
  it("keeps a past day and the filters", () => {
    expect(homeCardPath({ day: "2026-09-20", mode: "TRAIN", school: "1" })).toBe(
      "/api/og?card=home&day=2026-09-20&mode=TRAIN&school=1",
    );
  });

  it("drops what the page would ignore, so one view has one card", () => {
    // A day on a week window, an impossible date, an unknown mode.
    expect(homeCardPath({ window: "week", day: "2026-09-20" })).toBe(
      "/api/og?card=home&window=week",
    );
    expect(homeCardPath({ day: "2026-02-31" })).toBe("/api/og?card=home");
    expect(homeCardPath({ mode: "TRAM" })).toBe("/api/og?card=home");
  });

  it("carries a month's period", () => {
    expect(homeCardPath({ window: "month", period: "2026-09" })).toBe(
      "/api/og?card=home&window=month&period=2026-09",
    );
  });

  it("round-trips through the handler's parse", () => {
    const sp = { window: "week", period: "2026-09-14", mode: "BUS" };
    const url = new URL(homeCardPath(sp), "https://example.test");
    expect(parseHomeCardQuery(url.searchParams)).toEqual(parseHomeCard(sp));
  });
});

describe("homeCardTitle", () => {
  it("names the day, week or month the link is for", () => {
    expect(homeCardTitle(parseHomeCard({}))).toBe("How bad is it today?");
    expect(homeCardTitle(parseHomeCard({ day: "2026-09-20" }))).toBe(
      "How bad was it on Sun 20 Sep?",
    );
    expect(homeCardTitle(parseHomeCard({ window: "week", period: "2026-09-14" }))).toBe(
      "How bad was it over 14 to 20 Sep?",
    );
    expect(homeCardTitle(parseHomeCard({ window: "month", period: "2026-09" }))).toBe(
      "How bad was it in September 2026?",
    );
  });

  it("names the filter, and the rolling week as the last 7 days", () => {
    expect(homeCardTitle(parseHomeCard({ window: "week", mode: "TRAIN" }))).toBe(
      "How bad has it been over the last 7 days? (Trains)",
    );
  });
});

describe("cardFilterLabel", () => {
  it("is null for the whole network", () => {
    expect(cardFilterLabel(null, "exclude")).toBeNull();
  });

  it("says when school services are in", () => {
    expect(cardFilterLabel("BUS", "include")).toBe("Buses incl. school");
    expect(cardFilterLabel(null, "include")).toBe("Incl. school services");
  });

  it("names school buses alone", () => {
    expect(cardFilterLabel(null, "only")).toBe("School buses");
  });
});

describe("cardCacheControl", () => {
  it("keeps a finished card far longer than a live one", () => {
    expect(cardCacheControl(true)).toContain("s-maxage=604800");
    expect(cardCacheControl(false)).toContain("s-maxage=300");
  });
});

/**
 * Parse a card path back through the handler's parser.
 * @param path - A path from a card builder.
 * @returns The parsed card.
 */
function reparse(path: string): ReturnType<typeof parseCardQuery> {
  return parseCardQuery(new URL(path, "https://example.test").searchParams);
}

describe("route cards", () => {
  it("strips the feed version and keeps a valid day", () => {
    const card = parseRouteCard("501-217", { day: "2026-09-20" });
    expect(cardPath(card)).toBe("/api/og?card=route&id=501&day=2026-09-20");
  });

  it("reads any window but the day as the week, dropping the day", () => {
    const card = parseRouteCard("20", { window: "month", day: "2026-09-20", period: "2026-09" });
    // A month key is not a week's Monday, so the week falls back to the last 7 days.
    expect(card).toMatchObject({ window: "week", day: null, period: null });
    expect(cardWhenSuffix(card)).toBe(", last 7 days");
    expect(cardWhenSuffix(parseRouteCard("20", { window: "week", period: "2026-09-14" }))).toBe(
      ", 14 to 20 Sep",
    );
  });

  it("round-trips through the handler's parse", () => {
    const card = parseRouteCard("NX1", { window: "week", period: "2026-09-14" });
    expect(reparse(cardPath(card))).toEqual(card);
  });
});

describe("trip cards", () => {
  it("keeps the run's service day, not its instant", () => {
    // 07:45 NZST on the 20th.
    const card = parseTripCard("152-203", "1152-20310-27900-2-a1b2", "2026-09-19T19:45:00Z");
    expect(card.day).toBe("2026-09-20");
    expect(reparse(cardPath(card))).toEqual(card);
  });

  it("leaves the day to the handler when the instant is bad", () => {
    expect(parseTripCard("152", "t1", "not-a-date").day).toBeNull();
    expect(cardWhenSuffix(parseTripCard("152", "t1", undefined))).toBe("");
  });
});

describe("stop cards", () => {
  it("round-trips an id with characters that need encoding", () => {
    const card = parseStopCard("station:133-a1", { day: "2026-09-20" });
    expect(reparse(cardPath(card))).toEqual(card);
    expect(cardWhenSuffix(card)).toBe(", Sun 20 Sep");
  });

  it("keeps a week or month window, dropping the day it does not read", () => {
    const card = parseStopCard("133-a1", { window: "week", period: "2026-09-14", day: "x" });
    expect(card).toMatchObject({ window: "week", period: "2026-09-14", day: null });
    expect(reparse(cardPath(card))).toEqual(card);
  });
});

describe("parseCardQuery", () => {
  it("falls back to the home card without an id", () => {
    expect(reparse("/api/og?card=route").kind).toBe("home");
    expect(reparse("/api/og?card=trip&id=20").kind).toBe("home");
    expect(reparse(`/api/og?card=stop&id=${"x".repeat(200)}`).kind).toBe("home");
  });
});

describe("shame cards", () => {
  it("reads a board's day and filter", () => {
    const card = parseShameCard("trip", { day: "2026-09-20", mode: "TRAIN" });
    expect(card).toMatchObject({ window: "day", day: "2026-09-20", period: null, mode: "TRAIN" });
    expect(listCardTitle(card)).toBe("Worst trips of the day, Sun 20 Sep (Trains)");
  });

  it("reads a board's week and month, and titles them", () => {
    const week = parseShameCard("route", { window: "week", period: "2026-09-14" });
    expect(listCardTitle(week)).toBe("Worst routes of the week, 14 to 20 Sep");
    const month = parseShameCard("stop", { window: "month", period: "2026-09", school: "1" });
    expect(listCardTitle(month)).toBe(
      "Worst stops of the month, September 2026 (Incl. school services)",
    );
    // The current period is the page's default, so it names no date.
    expect(listCardTitle(parseShameCard("trip", { window: "week" }))).toBe(
      "Worst trips of the week",
    );
  });

  it("round-trips through the handler's parse", () => {
    const card = parseShameCard("trip", { window: "month", period: "2026-09", mode: "BUS" });
    expect(reparse(cardPath(card))).toEqual(card);
  });

  it("falls back to the home card on an unknown board", () => {
    expect(reparse("/api/og?card=shame&board=bogus").kind).toBe("home");
  });
});

describe("list cards", () => {
  it("round-trips both pages with their filters", () => {
    const routes = parseListCard("routes", { window: "week", period: "2026-09-14", mode: "TRAIN" });
    expect(reparse(cardPath(routes))).toEqual(routes);
    const cancelled = parseListCard("cancellations", { day: "2026-09-20", school: "1" });
    expect(reparse(cardPath(cancelled))).toEqual(cancelled);
    expect(listCardTitle(cancelled)).toBe("Cancellations, Sun 20 Sep (Incl. school services)");
  });

  it("falls back to the home card on an unknown page", () => {
    expect(reparse("/api/og?card=list&page=stops").kind).toBe("home");
  });
});

describe("share cards", () => {
  it("names a shame board's plain heading for its window", () => {
    expect(shameHeading("route", "week")).toBe("Worst routes of the week");
    expect(shameHeading("stop", "day")).toBe("Worst stops of the day");
  });

  it("gives a list page its own card path and title", () => {
    const card = parseListCard("routes", { day: "2026-09-20", mode: "TRAIN" });
    expect(listShareCard(card)).toEqual({ title: listCardTitle(card), path: cardPath(card) });
  });

  it("falls back to the home card for a page with none", () => {
    expect(defaultShareCard()).toEqual({
      title: homeCardTitle(parseHomeCard({})),
      path: "/api/og?card=home",
    });
  });
});

describe("pageMetadata", () => {
  it("keeps the tab title plain and shares the card's own title", () => {
    const card = { title: "Worst trips of the day, Sun 20 Sep", path: "/api/og?card=shame" };
    const meta = pageMetadata({ title: "Worst trips", description: "D.", card });
    expect(meta.title).toBe("Worst trips");
    expect(meta.openGraph).toMatchObject({
      title: card.title,
      description: "D.",
      images: [{ url: card.path, width: 1200, height: 630, alt: card.title }],
    });
    expect(meta.twitter).toMatchObject({ card: "summary_large_image", title: card.title });
  });

  it("shares the default card under the page's own title when it has none", () => {
    const meta = pageMetadata({ title: "Days", description: "D." });
    const fallback = defaultShareCard();
    expect(meta.openGraph).toMatchObject({
      title: "Days",
      images: [{ url: fallback.path, alt: fallback.title }],
    });
  });

  it("leaves the title key out so the layout's default applies", () => {
    expect("title" in pageMetadata({ description: "D." })).toBe(false);
  });

  it("names the canonical path when given one", () => {
    const meta = pageMetadata({ title: "Route 70", description: "D.", path: "/route/70" });
    expect(meta.alternates).toEqual({ canonical: "/route/70" });
  });

  it("names no canonical without a path, so the layout's fallback sets none", () => {
    expect("alternates" in pageMetadata({ description: "D." })).toBe(false);
  });
});
