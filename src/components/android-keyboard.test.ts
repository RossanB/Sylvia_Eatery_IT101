import { describe, expect, it } from "vitest";
import { keyboardLikelyVisibleFromMetrics, keyboardLikelyVisibleFromState } from "./android-keyboard";

describe("android keyboard visibility", () => {
  it("treats a resized layout viewport as an open keyboard even if visualViewport matches innerHeight", () => {
    expect(keyboardLikelyVisibleFromMetrics({ innerHeight: 578, visualHeight: 578, closedHeight: 914 })).toBe(true);
  });

  it("treats a restored viewport as a closed keyboard", () => {
    expect(keyboardLikelyVisibleFromMetrics({ innerHeight: 914, visualHeight: 914, closedHeight: 914 })).toBe(false);
  });

  it("treats a shrunken visual viewport as an open keyboard", () => {
    expect(keyboardLikelyVisibleFromMetrics({ innerHeight: 914, visualHeight: 520, closedHeight: 914 })).toBe(true);
  });

  it("treats a focused text field as an open keyboard when native IME state is not yet known", () => {
    expect(keyboardLikelyVisibleFromState({
      innerHeight: 914,
      visualHeight: 914,
      closedHeight: 914,
      textEntryFocused: true,
    })).toBe(true);
    expect(keyboardLikelyVisibleFromState({
      innerHeight: 914,
      visualHeight: 914,
      closedHeight: 914,
      textEntryFocused: false,
    })).toBe(false);
  });
});
