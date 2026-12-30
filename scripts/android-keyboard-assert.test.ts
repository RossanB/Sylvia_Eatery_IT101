import { describe, expect, it } from "vitest";
import { keyboardDismissedFindings, keyboardOpenFindings } from "./android-keyboard-assert.mjs";

const open = {
  imeShown: true,
  imeInsetVisible: true,
  closedInnerHeight: 914,
  innerHeight: 578,
  visualViewportHeight: 241,
  visualViewportWidth: 411,
  visualViewportOffsetTop: 272,
  visualViewportOffsetLeft: 0,
  clientWidth: 411,
  navHidden: true,
  visibleNav: [],
  focusedName: "Email",
  activeField: "Email",
  focusedField: { exists: true, left: 24, right: 387, top: 371, bottom: 415, width: 363, height: 44 },
  submit: { exists: true, left: 24, right: 387, top: 509, bottom: 553, width: 363, height: 44 },
};

const dismissed = {
  imeShown: false,
  imeInsetVisible: false,
  path: "/feasibility/auth",
  navHidden: false,
  clientWidth: 411,
  closedInnerHeight: 914,
  innerHeight: 914,
  visualViewportHeight: 914,
  keyboardPaddingActive: false,
  navControls: [
    { name: "Home", visible: true, left: 0, right: 82 },
    { name: "Inventory", visible: true, left: 82, right: 164 },
    { name: "Pending", visible: true, left: 164, right: 246 },
    { name: "CSV", visible: true, left: 246, right: 328 },
    { name: "Auth", visible: true, left: 328, right: 411 },
  ],
};

describe("android keyboard assertion sensitivity", () => {
  it("accepts an open keyboard with reachable field and submit bounds", () => {
    expect(keyboardOpenFindings(open)).toEqual([]);
  });

  it("rejects a keyboard that is not demonstrably open", () => {
    expect(keyboardOpenFindings({ ...open, imeShown: false }).join(" ")).toMatch(/keyboard is not open/);
  });

  it("rejects a missing keyboard inset", () => {
    expect(keyboardOpenFindings({ ...open, imeInsetVisible: false }).join(" ")).toMatch(/inset is not visible/);
  });

  it("rejects a viewport that did not shrink", () => {
    expect(keyboardOpenFindings({ ...open, innerHeight: 914, visualViewportHeight: 914 }).join(" ")).toMatch(/did not shrink/);
  });

  it("rejects a submit button that exists only outside the rendered viewport", () => {
    expect(keyboardOpenFindings({
      ...open,
      submit: { exists: true, left: 24, right: 387, top: 560, bottom: 604, width: 363, height: 44 },
    }).join(" ")).toMatch(/submit action is outside the usable visual viewport/);
  });

  it("rejects a missing submit action", () => {
    expect(keyboardOpenFindings({ ...open, submit: { exists: false } }).join(" ")).toMatch(/submit action is missing/);
  });

  it("rejects an obscured focused field", () => {
    expect(keyboardOpenFindings({
      ...open,
      focusedField: { exists: true, left: 24, right: 387, top: 560, bottom: 604, width: 363, height: 44 },
    }).join(" ")).toMatch(/Email is outside the usable visual viewport/);
  });

  it("rejects leftover visible navigation while typing", () => {
    expect(keyboardOpenFindings({ ...open, navHidden: false, visibleNav: ["Home"] }).join(" ")).toMatch(/navigation/);
  });

  it("accepts restored navigation after keyboard dismissal", () => {
    expect(keyboardDismissedFindings(dismissed)).toEqual([]);
  });

  it("rejects a keyboard that remains open after Back", () => {
    expect(keyboardDismissedFindings({ ...dismissed, imeShown: true, imeInsetVisible: true }).join(" ")).toMatch(/still open|still visible/);
  });

  it("rejects missing navigation after Back", () => {
    expect(keyboardDismissedFindings({
      ...dismissed,
      navControls: dismissed.navControls.filter((item) => item.name !== "Auth"),
    }).join(" ")).toMatch(/Auth navigation is missing/);
  });

  it("rejects stale keyboard padding after Back", () => {
    expect(keyboardDismissedFindings({ ...dismissed, keyboardPaddingActive: true }).join(" ")).toMatch(/stale keyboard padding/);
  });
});
