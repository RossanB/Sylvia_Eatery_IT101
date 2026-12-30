import { describe, expect, it } from "vitest";
import { createRetryMap, fingerprintOf, mutationOutcome, type RetryMemory } from "@/adapters/operation-retry";

function memory(): RetryMemory & { raw(): string } {
  let value = {};
  return {
    read: () => value,
    write: (next) => { value = next; },
    raw: () => JSON.stringify(value),
  };
}

describe("operation retry identity", () => {
  it("reuses an id after a lost response and clears it after success", () => {
    const store = memory();
    let n = 0;
    const retries = createRetryMap(store, () => `op-${n += 1}`);
    const body = { note: "private-delivery-note", costCentavos: 1500 };
    expect(retries.idFor("receipt-1", body)).toBe("op-1");
    expect(retries.idFor("receipt-1", body)).toBe("op-1");
    retries.clear("receipt-1");
    expect(retries.idFor("receipt-1", body)).toBe("op-2");
  });

  it("gives a changed payload and an independent delivery their own ids", () => {
    const store = memory();
    let n = 0;
    const retries = createRetryMap(store, () => `op-${n += 1}`);
    expect(retries.idFor("receipt-1", { quantity: 2 })).toBe("op-1");
    expect(retries.idFor("receipt-1", { quantity: 3 })).toBe("op-2");
    expect(retries.idFor("receipt-2", { quantity: 3 })).toBe("op-3");
  });

  it("does not store the request contents", () => {
    const store = memory();
    const retries = createRetryMap(store, () => "op-1");
    retries.idFor("receipt-1", { note: "private-delivery-note", costCentavos: 1500, attendance: "clock-in" });
    expect(store.raw()).not.toContain("private-delivery-note");
    expect(store.raw()).not.toContain("costCentavos");
    expect(store.raw()).not.toContain("clock-in");
    expect(store.raw()).toContain(fingerprintOf({ note: "private-delivery-note", costCentavos: 1500, attendance: "clock-in" }));
  });

  it("does not treat a locked or signed-out response as success", () => {
    const denied = mutationOutcome(401, { ok: true, products: [{ name: "hidden" }] }, true);
    const locked = mutationOutcome(423, { ok: true }, true);
    const stale = mutationOutcome(200, { ok: true }, false);
    expect(denied.ok).toBe(false);
    if (!locked.ok) expect(locked.session).toBe("locked");
    if (!stale.ok) expect(stale.session).toBe("stale");
    expect(mutationOutcome(200, { ok: true, id: "saved" }, true).ok).toBe(true);
  });
});
