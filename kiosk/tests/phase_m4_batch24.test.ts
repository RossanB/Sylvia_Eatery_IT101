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
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b24-"));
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

function snapshot(db: ReturnType<typeof openKiosk>["db"], productIds: string[]) {
  return {
    balances: productIds.map((id) => db.prepare("select product_id, quantity, inventory_revision from stock_balances where product_id = ?").get(id)),
    batches: productIds.map((id) => db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(id)),
    movements: (db.prepare("select count(*) as n from stock_movements").get() as { n: number }).n,
    reversals: (db.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n,
    outbox: (db.prepare("select count(*) as n from outbox").get() as { n: number }).n,
    operations: (db.prepare("select count(*) as n from operation_results").get() as { n: number }).n,
    counts: (db.prepare("select count(*) as n from count_submissions").get() as { n: number }).n,
    adjustments: (db.prepare("select count(*) as n from adjustment_requests").get() as { n: number }).n,
  };
}

function covered(db: ReturnType<typeof openKiosk>["db"], eventId: string): string[] {
  return (db.prepare("select product_id from recovery_hold_products where event_id = ? order by product_id").all(eventId) as Array<{ product_id: string }>).map((row) => row.product_id);
}

function holdEvent(db: ReturnType<typeof openKiosk>["db"], eventId: string, eventType: string, payload: unknown, firstProduct: string | null, payloadText?: string): void {
  const existing = db.prepare("select event_id from outbox where event_id = ?").get(eventId) as { event_id: string } | undefined;
  const stored = payloadText ?? JSON.stringify({ event_id: eventId, type: eventType, payload });
  if (!existing) {
    const seq = ((db.prepare("select coalesce(max(device_seq), 0) as n from outbox where generation = 1").get() as { n: number }).n) + 1;
    db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, ?, 1, ?, 2, ?, ?, 'quarantined')").run(
      eventId, crypto.randomUUID(), seq, eventType, stored, new Date().toISOString(),
    );
    db.prepare("update device_state set last_allocated_seq = ? where id = 1 and last_allocated_seq < ?").run(seq, seq);
  } else if (payloadText) {
    db.prepare("update outbox set payload = ? where event_id = ?").run(payloadText, eventId);
  }
  db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, ?, ?, null, 'unsupported_effect', ?)").run(
    eventId, eventType, firstProduct, new Date().toISOString(),
  );
  db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', ?, null, 'open', ?)").run(
    crypto.randomUUID(), eventId, firstProduct, typeof payload === "string" ? payload : JSON.stringify(payload), new Date().toISOString(),
  );
  recordRecoveryHoldCoverage(db, eventId, eventType, stored);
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
  db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at, stock_unresolved, attendance_unresolved) values (?, 1, 'stock_reversal', ?, null, 'unsupported_effect', ?, 0, 0)").run(
    eventId, productA, new Date().toISOString(),
  );
  db.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?)").run(eventId, productA);
  db.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?)").run(eventId, productB);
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
  return { receiptId: receipt.event_id, reversal, payload: JSON.parse(reversal.payload).payload as Record<string, unknown> };
}

function assertBothProtected(db: ReturnType<typeof openKiosk>["db"], eventId: string, productA: string, productB: string): void {
  assert.equal(covered(db, eventId).includes(productA), true);
  assert.equal(covered(db, eventId).includes(productB), true);
}

test("a valid movement pair followed by a null line cannot shrink an existing reversal hold", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Null A", 4);
  const productB = product(kiosk.db, "Null B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const line = (held.payload.lines as Array<Record<string, unknown>>)[0];
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: { original_event_id: held.receiptId, lines: [line, null] },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  const before = snapshot(kiosk.db, [productA, productB]);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked B" }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA, productB]), before);
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assertBothProtected(restarted.db, held.reversal.event_id, productA, productB);
  refreshRecoveryHoldCoverage(restarted.db);
  refreshRecoveryHoldCoverage(restarted.db);
  assertBothProtected(restarted.db, held.reversal.event_id, productA, productB);
  restarted.close();
});

test("non-object, empty, and malformed reversal lines keep existing protection", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Malformed A", 4);
  const productB = product(kiosk.db, "Malformed B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const line = (held.payload.lines as Array<Record<string, unknown>>)[0];
  const cases: unknown[] = [
    { original_event_id: held.receiptId, lines: [line, "bad"] },
    { original_event_id: held.receiptId, lines: [line, 7] },
    { original_event_id: held.receiptId, lines: [line, []] },
    { original_event_id: held.receiptId, lines: [line, {}] },
    { original_event_id: held.receiptId, lines: [line, { note: "no identity" }] },
  ];
  for (const payload of cases) {
    const eventId = crypto.randomUUID();
    persistExpandedHold(kiosk.db, eventId, productA, productB, JSON.stringify({ event_id: eventId, type: "stock_reversal", payload }));
    refreshRecoveryHoldCoverage(kiosk.db);
    assertBothProtected(kiosk.db, eventId, productA, productB);
  }
  kiosk.close();
});

test("present but non-array lines and missing movement evidence stay conservatively protected", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Shape A", 4);
  const productB = product(kiosk.db, "Shape B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id, type: "stock_reversal", payload: { original_event_id: held.receiptId, lines: { original_movement_id: "a" } },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  const omittedA = product(kiosk.db, "Omitted A", 4);
  const omittedB = product(kiosk.db, "Omitted B", 4);
  const omittedHold = reverseProductA(kiosk.db, admin, omittedA, omittedB);
  persistExpandedHold(kiosk.db, omittedHold.reversal.event_id, omittedA, omittedB, JSON.stringify({
    event_id: omittedHold.reversal.event_id, type: "stock_reversal", payload: {},
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, omittedHold.reversal.event_id, omittedA, omittedB);
  const missing = crypto.randomUUID();
  holdEvent(kiosk.db, missing, "stock_reversal", {
    original_event_id: held.receiptId,
    lines: [{ original_movement_id: crypto.randomUUID(), reversal_movement_id: crypto.randomUUID() }],
  }, null);
  assert.deepEqual(covered(kiosk.db, missing).sort(), [productA, productB].sort());
  kiosk.close();
});

test("unreadable historical payloads do not authorize removal of existing protection", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Unread A", 4);
  const productB = product(kiosk.db, "Unread B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, "{not-json");
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  const emptyA = product(kiosk.db, "Empty A", 4);
  const emptyB = product(kiosk.db, "Empty B", 4);
  const emptyHold = reverseProductA(kiosk.db, admin, emptyA, emptyB);
  persistExpandedHold(kiosk.db, emptyHold.reversal.event_id, emptyA, emptyB, "");
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, emptyHold.reversal.event_id, emptyA, emptyB);
  assert.equal((kiosk.db.prepare("select event_id from recovery_holds where event_id = ?").get(held.reversal.event_id) as { event_id: string }).event_id, held.reversal.event_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_id = ?").get(held.reversal.event_id) as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open'").get(held.reversal.event_id) as { n: number }).n, 1);
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assertBothProtected(restarted.db, held.reversal.event_id, productA, productB);
  restarted.close();
});

test("partial and contradictory movement references stay conservatively protected", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Partial A", 4);
  const productB = product(kiosk.db, "Partial B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const movementA = (held.payload.lines as Array<{ original_movement_id: string; reversal_movement_id: string }>)[0];
  const partial = crypto.randomUUID();
  persistExpandedHold(kiosk.db, partial, productA, productB, JSON.stringify({
    event_id: partial,
    type: "stock_reversal",
    payload: {
      original_event_id: held.receiptId,
      lines: [movementA, { original_movement_id: crypto.randomUUID(), reversal_movement_id: crypto.randomUUID() }],
    },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, partial, productA, productB);
  const movementB = kiosk.db.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(held.receiptId, productB) as { id: string };
  const contradictory = crypto.randomUUID();
  persistExpandedHold(kiosk.db, contradictory, productA, productB, JSON.stringify({
    event_id: contradictory,
    type: "stock_reversal",
    payload: { original_event_id: held.receiptId, lines: [{ original_movement_id: movementA.original_movement_id, reversal_movement_id: movementB.id }] },
  }));
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, contradictory, productA, productB);
  kiosk.close();
});

test("complete valid reversal evidence still protects only the reversed product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Valid A", 4);
  const productB = product(kiosk.db, "Valid B", 4);
  const productC = product(kiosk.db, "Valid C", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  holdEvent(kiosk.db, held.reversal.event_id, "stock_reversal", held.payload, null);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "open B" });
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" });
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.deepEqual(covered(restarted.db, held.reversal.event_id), [productA]);
  restarted.close();
});

test("an independent overlapping hold stays after a malformed reversal refresh", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Overlap A", 4);
  const productB = product(kiosk.db, "Overlap B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const line = (held.payload.lines as Array<Record<string, unknown>>)[0];
  persistExpandedHold(kiosk.db, held.reversal.event_id, productA, productB, JSON.stringify({
    event_id: held.reversal.event_id,
    type: "stock_reversal",
    payload: { original_event_id: held.receiptId, lines: [line, null] },
  }));
  const otherHold = crypto.randomUUID();
  holdEvent(kiosk.db, otherHold, "stock_damage", { product_id: productB, quantity: 1 }, productB);
  refreshRecoveryHoldCoverage(kiosk.db);
  assertBothProtected(kiosk.db, held.reversal.event_id, productA, productB);
  clearRecoveryHoldCoverage(kiosk.db, held.reversal.event_id);
  kiosk.db.prepare("delete from recovery_holds where event_id = ?").run(held.reversal.event_id);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "A released" });
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "B still held" }), /waiting for generation recovery/);
  kiosk.close();
});
