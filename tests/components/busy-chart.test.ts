// tests/components/busy-chart.test.ts
import { BusyChart, type BusyHour } from "@/components/BusyChart";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

/**
 * Render the chart for a counted 8am and one other hour.
 * @param other - The other hour.
 * @returns The chart's markup.
 */
function render(other: BusyHour): string {
  const counted: BusyHour = { hour: 8, started: true, vehicles: 900, onTimePct: 60 };
  return renderToStaticMarkup(
    createElement(BusyChart, { hours: [counted, other], showOnTime: true }),
  );
}

describe("BusyChart", () => {
  it("says an hour under way that the count has not reached is not counted yet", () => {
    const html = render({ hour: 15, started: true, vehicles: null, onTimePct: 71.5 });
    expect(html).toContain("3pm: not counted yet, 71.5% on time");
    expect(html).not.toMatch(/still to come/i);
  });

  it("says an hour that has not started is still to come", () => {
    const html = render({ hour: 15, started: false, vehicles: null, onTimePct: null });
    expect(html).toContain("3pm: still to come");
    expect(html).not.toMatch(/not counted yet/i);
  });
});
