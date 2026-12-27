// tests/lib/hover-tip.test.ts
// Unit tests for a hover card's content and position.
import { hoverTip, placeTip, readTip } from "@/lib/hover-tip";
import { describe, expect, it } from "vitest";

describe("hoverTip", () => {
  it("round trips a card, and takes a sentence as its note", () => {
    const tip = { title: "8pm", rows: [{ label: "On time", value: "68.3%" }] };
    expect(readTip(hoverTip(tip)["data-tip"] ?? null)).toEqual(tip);
    expect(readTip(hoverTip('Say "hi"')["data-tip"] ?? null)).toEqual({ note: 'Say "hi"' });
  });

  it("gives no attribute without a tip", () => {
    expect(hoverTip(undefined)).toEqual({});
  });

  it("reads nothing from a missing, broken or empty value", () => {
    expect(readTip(null)).toBeNull();
    expect(readTip("{")).toBeNull();
    expect(readTip('{"rows":[]}')).toBeNull();
  });
});

describe("placeTip", () => {
  const card = { width: 100, height: 50 };

  it("centres over the anchor", () => {
    const anchor = { left: 200, top: 300, bottom: 400, width: 40 };
    expect(placeTip(anchor, card, 1000)).toEqual({ left: 170, top: 242 });
  });

  it("stays on the screen at either side", () => {
    const at = { top: 300, bottom: 400, width: 10 };
    expect(placeTip({ ...at, left: 0 }, card, 390).left).toBe(8);
    expect(placeTip({ ...at, left: 380 }, card, 390).left).toBe(282);
  });

  it("drops below when there is no room above", () => {
    const anchor = { left: 200, top: 20, bottom: 60, width: 40 };
    expect(placeTip(anchor, card, 1000).top).toBe(68);
  });
});
