import { describe, expect, it } from "vitest";
import { conflictActions, conflictExplanation, reconciliationOutcome, replacementReady } from "@/domain/conflicts";

describe("conflict screen outcomes", () => {
  it("explains a version conflict and keeps an unsupported action disabled", () => {
    expect(conflictExplanation("version")).toMatch(/cloud record changed/);
    expect(conflictExplanation("attendance")).toMatch(/stays held/);
    expect(conflictExplanation("generation_recovery_hold")).toMatch(/stays held/);
    expect(conflictActions({ reason: "generation_recovery_hold", eventId: "event", eventType: "stock_receipt" })).toEqual({
      correct: false,
      void: false,
      accept: false,
      release: false,
    });
    expect(conflictActions({ reason: "attendance", commandId: "command", commandType: "attendance_correction", eventType: "attendance_correction" })).toEqual({
      correct: false,
      void: false,
      accept: false,
      release: false,
    });
  });

  it("enables a confirmed stock void and a remote price, and does not call a held result successful", () => {
    expect(conflictActions({
      reason: "sequence_void",
      eventId: "event",
      eventType: "stock_receipt",
      cloudVoidConfirmed: 1,
    })).toEqual({ correct: false, void: true, accept: false, release: false });
    expect(conflictActions({
      reason: "origin_collision",
      eventId: "event",
      eventType: "stock_receipt",
      cloudVoidConfirmed: 0,
    })).toEqual({ correct: true, void: false, accept: false, release: false });
    expect(replacementReady("price", "0", false)).toBe(false);
    expect(replacementReady("price", "0", true)).toBe(true);
    expect(replacementReady("price", "2500")).toBe(true);
    expect(replacementReady("price", "1000000000")).toBe(true);
    expect(replacementReady("price", "9999999999")).toBe(true);
    expect(replacementReady("price", "10000000000")).toBe(false);
    expect(replacementReady("quantity", "0")).toBe(false);
    expect(replacementReady("quantity", "2")).toBe(true);
    expect(replacementReady("quantity", "999999999")).toBe(true);
    expect(replacementReady("quantity", "1000000000")).toBe(false);
    expect(replacementReady("name", "  ")).toBe(false);
    expect(replacementReady("name", "Crackers")).toBe(true);
    expect(conflictActions({
      reason: "version",
      commandId: "command",
      commandType: "price_change",
    }).accept).toBe(true);
    expect(reconciliationOutcome({ ok: true, held: true }, "accept-remote")).toBe("This conflict is still held.");
    expect(reconciliationOutcome({ ok: true, held: false }, "accept-remote")).toBe("The remote record was applied.");
    expect(reconciliationOutcome({ ok: false, error: "The conflict stayed open." }, "void")).toMatch(/still held/);
  });
});
