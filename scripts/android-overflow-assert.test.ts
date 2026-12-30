import { describe, expect, it } from "vitest";
import { achievedCssWidth, densityForCssWidth, overflowFindings } from "./android-overflow-assert.mjs";

const fitting = {
  scrollWidth: 360,
  clientWidth: 360,
  bodyScrollWidth: 360,
  bodyClientWidth: 360,
  innerWidth: 360,
  clientHeight: 800,
  requestedWidth: 360,
  requiredControls: ["Account", "Home", "Inventory", "Pending", "CSV", "Auth"],
  controls: [
    { name: "Account", visible: true, left: 266, right: 348, top: 24, bottom: 68, width: 82, height: 44 },
    { name: "Home", visible: true, left: 0, right: 72, top: 736, bottom: 800, width: 72, height: 64 },
    { name: "Inventory", visible: true, left: 72, right: 144, top: 736, bottom: 800, width: 72, height: 64 },
    { name: "Pending", visible: true, left: 144, right: 216, top: 736, bottom: 800, width: 72, height: 64 },
    { name: "CSV", visible: true, left: 216, right: 288, top: 736, bottom: 800, width: 72, height: 64 },
    { name: "Auth", visible: true, left: 288, right: 360, top: 736, bottom: 800, width: 72, height: 64 },
  ],
};

describe("android overflow assertion sensitivity", () => {
  it("accepts a fitting viewport", () => {
    expect(overflowFindings(fitting)).toEqual([]);
  });

  it("rejects page-level horizontal overflow", () => {
    expect(overflowFindings({ ...fitting, scrollWidth: 412 }).join(" ")).toMatch(/scrollWidth/);
  });

  it("rejects a navigation destination outside the viewport", () => {
    expect(overflowFindings({
      ...fitting,
      controls: fitting.controls.map((control) => control.name === "Auth" ? { ...control, left: 340, right: 412 } : control),
    }).join(" ")).toMatch(/Auth/);
  });

  it("rejects a navigation destination below the usable screen", () => {
    expect(overflowFindings({
      ...fitting,
      controls: fitting.controls.map((control) => control.name === "Auth" ? { ...control, top: 790, bottom: 854 } : control),
    }).join(" ")).toMatch(/Auth is outside the usable height/);
  });

  it("rejects a header action smaller than 44px", () => {
    expect(overflowFindings({
      ...fitting,
      controls: fitting.controls.map((control) => control.name === "Account" ? { ...control, width: 36, height: 36 } : control),
    }).join(" ")).toMatch(/44px/);
  });

  it("rejects a missing required control", () => {
    expect(overflowFindings({
      ...fitting,
      controls: fitting.controls.filter((control) => control.name !== "Auth"),
    }).join(" ")).toMatch(/Auth is missing/);
  });

  it("rejects a measured width outside the rounding tolerance", () => {
    expect(overflowFindings({ ...fitting, innerWidth: 348, clientWidth: 348 }).join(" ")).toMatch(/measured viewport/);
  });

  it("rejects overlapping navigation labels", () => {
    expect(overflowFindings({
      ...fitting,
      navLabels: [
        { name: "Inventory", left: 64, right: 140, scrollWidth: 76, clientWidth: 60 },
        { name: "Pending", left: 128, right: 192, scrollWidth: 52, clientWidth: 64 },
      ],
    }).join(" ")).toMatch(/overlaps|does not fit/);
  });

  it("rejects a pending identifier that does not wrap", () => {
    expect(overflowFindings({
      ...fitting,
      wrapping: [{ name: "pending-id", left: 12, right: 348, scrollWidth: 420, clientWidth: 336 }],
    }).join(" ")).toMatch(/does not wrap/);
  });

  it("maps integer density to a CSS width within one pixel of the request", () => {
    expect(Math.abs(achievedCssWidth(1080, densityForCssWidth(1080, 375)) - 375)).toBeLessThanOrEqual(1);
    expect(Math.abs(achievedCssWidth(1080, densityForCssWidth(1080, 390)) - 390)).toBeLessThanOrEqual(1);
    expect(Math.abs(achievedCssWidth(1080, densityForCssWidth(1080, 412)) - 412)).toBeLessThanOrEqual(1);
  });
});
