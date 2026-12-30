import { describe, expect, it } from "vitest";
import {
  assertCommittedOperation,
  assertStoredOperation,
  assertConcurrentSubmission,
  assertIdenticalRetry,
  assertInjectedFailure,
  assertMismatchedRetry,
} from "./android-transaction-assert.mjs";
import { classifyRetry, parseStoredOperation } from "../src/adapters/android-retry";

const committed = {
  productId: "syn-001",
  balance: 12,
  counted: true,
  outbox: 1,
  results: 1,
  outboxProductId: "syn-001",
  outboxQuantity: 12,
  resultProductId: "syn-001",
  resultQuantity: 12,
};

const expected = { productId: "syn-001", quantity: 12 };

describe("android transaction assertion sensitivity", () => {
  it("rejects an incorrect balance with zero outbox and result rows", () => {
    expect(() => assertCommittedOperation({ ...committed, balance: 11, outbox: 0, results: 0 }, expected, "commit")).toThrow(/quantity|outbox|result/i);
  });

  it("rejects a correct outbox count with the wrong committed balance", () => {
    expect(() => assertCommittedOperation({ ...committed, balance: 4 }, expected, "commit")).toThrow(/quantity/);
  });

  it("rejects a correct quantity with a missing outbox record", () => {
    expect(() => assertCommittedOperation({ ...committed, outbox: 0 }, expected, "commit")).toThrow(/outbox/);
  });

  it("rejects a correct quantity with a missing operation result", () => {
    expect(() => assertCommittedOperation({ ...committed, results: 0 }, expected, "commit")).toThrow(/result/);
  });

  it("rejects unexpected duplicate-response flags", () => {
    expect(() => assertConcurrentSubmission({ firstDuplicate: false, secondDuplicate: false }, committed, expected, "concurrent")).toThrow(/duplicate/);
    expect(() => assertConcurrentSubmission({ firstDuplicate: true, secondDuplicate: true }, committed, expected, "concurrent")).toThrow(/duplicate/);
  });

  it("rejects an incorrect counted state", () => {
    expect(() => assertCommittedOperation({ ...committed, counted: false }, expected, "commit")).toThrow(/counted/);
  });

  it("rejects an incorrect operation payload", () => {
    expect(() => assertCommittedOperation({ ...committed, outboxQuantity: 99 }, expected, "commit")).toThrow(/payload/);
    expect(() => assertCommittedOperation({ ...committed, resultProductId: "syn-002" }, expected, "commit")).toThrow(/payload/);
  });

  it("rejects a mismatched retry that is reported as an ordinary duplicate", () => {
    expect(() => assertMismatchedRetry({ ok: true, duplicate: true }, committed, committed, expected, "mismatch")).toThrow(/duplicate/);
  });

  it("rejects an injected-failure report that never reached the business write", () => {
    const before = { ...committed, balance: 4, counted: true, outbox: 0, results: 0 };
    expect(() => assertInjectedFailure({ outcome: "failed_before_business_write" }, before, before, "fail")).toThrow(/before the business write/);
    expect(() => assertInjectedFailure({ outcome: "unexpected_success" }, before, before, "fail")).toThrow(/successful commit/);
    expect(() => assertInjectedFailure({ outcome: "unexpected_exception", message: "disk" }, before, before, "fail")).toThrow(/unexpected application exception/);
  });

  it("accepts a consistent committed probe and identical retry", () => {
    expect(() => assertCommittedOperation(committed, expected, "commit")).not.toThrow();
    expect(() => assertConcurrentSubmission({ firstDuplicate: false, secondDuplicate: true }, committed, expected, "concurrent")).not.toThrow();
    expect(() => assertIdenticalRetry({ ok: true, duplicate: true }, committed, committed, expected, "retry")).not.toThrow();
  });

  it("allows a later retry to keep the original payload after a newer quantity was committed", () => {
    const later = { ...committed, balance: 6 };
    expect(() => assertStoredOperation(later, expected, "retry")).not.toThrow();
    expect(() => assertIdenticalRetry({ ok: true, duplicate: true }, later, later, expected, "retry")).not.toThrow();
    expect(() => assertCommittedOperation(later, expected, "commit")).toThrow(/quantity/);
  });
});

describe("android operation retry identity", () => {
  it("treats an identical stored payload as a duplicate and a changed payload as a mismatch", () => {
    const stored = parseStoredOperation(JSON.stringify({ productId: "syn-001", quantity: 12, status: "pending_local" }));
    expect(classifyRetry(stored, { productId: "syn-001", quantity: 12 }, true)).toBe("duplicate");
    expect(classifyRetry(stored, { productId: "syn-001", quantity: 13 }, true)).toBe("mismatch");
    expect(classifyRetry(stored, { productId: "syn-002", quantity: 12 }, true)).toBe("mismatch");
    expect(classifyRetry(null, { productId: "syn-001", quantity: 12 }, false)).toBe("new");
    expect(classifyRetry(null, { productId: "syn-001", quantity: 12 }, true)).toBe("mismatch");
  });
});
