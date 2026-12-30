import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSession, grantSyntheticVerifier, hashPassword, storeCredential, type SessionRow } from "../auth.js";
import { openKiosk } from "../db.js";
import { postReceipt, reverseMovement } from "../ledger.js";
import { clearRecoveryHoldCoverage, recordRecoveryHoldCoverage, refreshRecoveryHoldCoverage } from "../recovery-holds.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-rev-"));
}

function person(db: ReturnType<typeof openKiosk>["db"], role: "admin" | "staff", loginName: string): SessionRow {
  const verifier = hashPassword("correct-horse");
  const id = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, ?, ?, ?, ?, 1)").run(
    id, loginName, loginName, role, employeeId,
  );
  storeCredential(db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(db, id);
  createSession(db, id);
  return {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: loginName, display_name: loginName, role, employee_id: employeeId, credential_epoch: 1,
  };
}

function product(db: ReturnType<typeof openKiosk>["db"], name: string, quantity: number): string {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, name, status, base_unit, track_stock) values (?, ?, 'active', 'piece', 1)").run(id, name);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, ?, 1, 1)").run(id, quantity);
  db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, ?, ?)").run(crypto.randomUUID(), id, quantity, new Date().toISOString());
  return id;
}

function covered(db: ReturnType<typeof openKiosk>["db"], eventId: string): string[] {
  return (db.prepare("select product_id from recovery_hold_products where event_id = ? order by product_id").all(eventId) as Array<{ product_id: string }>).map((row) => row.product_id);
}

function persistExpandedHold(db: ReturnType<typeof openKiosk>["db"], eventId: string, productA: string, productB: string, payloadText: string): void {
  const existing = db.prepare("select event_id from outbox where event_id = ?").get(eventId) as { event_id: string } | undefined;
  if (!existing) {
    const seq = ((db.prepare("select coalesce(max(device_seq), 0) as n from outbox where generation = 1").get() as { n: number }).n) + 1;
    db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, ?, 1, 'stock_reversal', 2, ?, ?, 'quarantined')").run(
      eventId, crypto.randomUUID(), seq, payloadText, new Date().toISOString(),
    );
    db.prepare("update device_state set last_allocated_seq = ? where id = 1 and last_allocated_seq < ?").run(seq, seq);
  } else {
    db.prepare("update outbox set payload = ? where event_id = ?").run(payloadText, eventId);
  }
  const held = db.prepare("select event_id from recovery_holds where event_id = ?").get(eventId) as { event_id: string } | undefined;
  if (!held) {
    db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at, stock_unresolved, attendance_unresolved) values (?, 1, 'stock_reversal', ?, null, 'unsupported_effect', ?, 0, 0)").run(
      eventId, productA, new Date().toISOString(),
    );
  }
  db.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?) on conflict(event_id, product_id) do nothing").run(eventId, productA);
  db.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?) on conflict(event_id, product_id) do nothing").run(eventId, productB);
  db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', '{}', 'open', ?)").run(
    crypto.randomUUID(), eventId, productA, new Date().toISOString(),
  );
}

function reverseProductA(db: ReturnType<typeof openKiosk>["db"], admin: SessionRow, productA: string, productB: string) {
  postReceipt(db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "first" },
    { productId: productB, quantity: 1, note: "final" },
  ] });
  const receipt = db.prepare("select event_id from outbox where event_type = 'stock_receipt' order by device_seq desc").get() as { event_id: string };
  const movementA = db.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(receipt.event_id, productA) as { id: string };
  reverseMovement(db, admin, { operationId: crypto.randomUUID(), movementId: movementA.id });
  const reversal = db.prepare("select event_id, payload from outbox where event_type = 'stock_reversal' order by device_seq desc").get() as { event_id: string; payload: string };
  const line = (JSON.parse(reversal.payload).payload.lines as Array<{ original_movement_id: string; reversal_movement_id: string }>)[0];
  return { receiptId: receipt.event_id, reversal, line, movementA: movementA.id };
}

function assertBothProtected(db: ReturnType<typeof openKiosk>["db"], eventId: string, productA: string, productB: string): void {
  assert.equal(covered(db, eventId).includes(productA), true);
  assert.equal(covered(db, eventId).includes(productB), true);
}

test("a product-only line after a valid pair cannot shrink an existing reversal hold", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Product line A", 4);
  const productB = product(kiosk.db, "Product line B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: {
      original_event_id: held.receiptId,
      lines: [
        held.line,
        { product_id: productA, original_movement_id: null, reversal_movement_id: null },
      ],
    },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assertBothProtected(restarted.db, held.reversal.event_id, productA, productB);
  refreshRecoveryHoldCoverage(restarted.db);
  refreshRecoveryHoldCoverage(restarted.db);
  assertBothProtected(restarted.db, held.reversal.event_id, productA, productB);
  restarted.close();
});

test("a movement-id-only reversal line cannot shrink an existing reversal hold", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Movement line A", 4);
  const productB = product(kiosk.db, "Movement line B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: { original_event_id: held.receiptId, lines: [{ movement_id: held.movementA }] },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  kiosk.close();
});

test("generalized malformed reversal lines keep previously persisted protection", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "General A", 4);
  const productB = product(kiosk.db, "General B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const movementB = kiosk.db.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(held.receiptId, productB) as { id: string };
  const cases: unknown[] = [
    { original_event_id: held.receiptId, lines: [held.line, { product_id: productA }] },
    { original_event_id: held.receiptId, lines: [held.line, { original_movement_id: held.movementA }] },
    { original_event_id: held.receiptId, lines: [held.line, { reversal_movement_id: held.line.reversal_movement_id }] },
    { original_event_id: held.receiptId, lines: [held.line, { original_movement_id: "", reversal_movement_id: "" }] },
    { original_event_id: held.receiptId, lines: [{ movement_id: held.line.reversal_movement_id }] },
    { original_event_id: held.receiptId, lines: [{ product_id: productA, movement_id: held.movementA }] },
    { original_event_id: held.receiptId, movement_id: held.movementA },
    { original_event_id: held.receiptId, product_id: productA },
    { original_event_id: held.receiptId, lines: [{ original_movement_id: held.movementA, reversal_movement_id: movementB.id }] },
    { original_event_id: held.receiptId, lines: [{ original_movement_id: movementB.id, reversal_movement_id: held.line.reversal_movement_id }] },
    { original_event_id: crypto.randomUUID(), lines: [held.line] },
  ];
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, held.reversal.payload);
  for (const payload of cases) {
    persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
      event_id: held.reversal.event_id, type: "stock_reversal", payload,
    }));
    refreshRecoveryHoldCoverage(kiosk.db);
    assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  }
  kiosk.close();
});

test("complete valid reversal evidence still protects only the reversed product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Valid evidence A", 4);
  const productB = product(kiosk.db, "Valid evidence B", 4);
  const productC = product(kiosk.db, "Valid evidence C", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, held.reversal.payload);
  refreshRecoveryHoldCoverage(kiosk.db);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "open B" });
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" });
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.deepEqual(covered(restarted.db, held.reversal.event_id), [productA]);
  restarted.close();
});

test("supported historical reversal representations stay precise when authoritative evidence agrees", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "History A", 4);
  const productB = product(kiosk.db, "History B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: {
      original_event_id: held.receiptId,
      original_movement_id: held.line.original_movement_id,
      reversal_movement_id: held.line.reversal_movement_id,
    },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  kiosk.db.prepare("delete from recovery_hold_products where event_id = ?").run(held.reversal.event_id);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: { original_event_id: held.receiptId, movement_ids: [held.line.original_movement_id] },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  kiosk.close();
});

test("an independent overlapping hold stays after a malformed product-line refresh", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Overlap evidence A", 4);
  const productB = product(kiosk.db, "Overlap evidence B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: {
      original_event_id: held.receiptId,
      lines: [held.line, { product_id: productA, original_movement_id: null, reversal_movement_id: null }],
    },
  }));
  const otherHold = crypto.randomUUID();
  const seq = ((kiosk.db.prepare("select coalesce(max(device_seq), 0) as n from outbox where generation = 1").get() as { n: number }).n) + 1;
  kiosk.db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, ?, 1, 'stock_damage', 2, ?, ?, 'quarantined')").run(
    otherHold, crypto.randomUUID(), seq, JSON.stringify({ event_id: otherHold, type: "stock_damage", payload: { product_id: productB, quantity: 1 } }), new Date().toISOString(),
  );
  kiosk.db.prepare("update device_state set last_allocated_seq = ? where id = 1 and last_allocated_seq < ?").run(seq, seq);
  kiosk.db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, 'stock_damage', ?, null, 'unsupported_effect', ?)").run(
    otherHold, productB, new Date().toISOString(),
  );
  recordRecoveryHoldCoverage(kiosk.db, otherHold, "stock_damage", JSON.stringify({ event_id: otherHold, type: "stock_damage", payload: { product_id: productB, quantity: 1 } }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  clearRecoveryHoldCoverage(kiosk.db, held.reversal.event_id);
  kiosk.db.prepare("delete from recovery_holds where event_id = ?").run(held.reversal.event_id);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "A released" });
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "B still held" }), /waiting for generation recovery/);
  kiosk.close();
});
