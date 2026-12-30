import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createSession, grantSyntheticVerifier, hashPassword, storeCredential, type SessionRow } from "../auth.js";
import { openKiosk } from "../db.js";
import { postProduction, postReceipt, reverseMovement } from "../ledger.js";
import { clearRecoveryHoldCoverage, recordRecoveryHoldCoverage, refreshRecoveryHoldCoverage } from "../recovery-holds.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b23-"));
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

function holdEvent(db: ReturnType<typeof openKiosk>["db"], eventId: string, eventType: string, payload: Record<string, unknown>, firstProduct: string | null): void {
  const existing = db.prepare("select event_id from outbox where event_id = ?").get(eventId) as { event_id: string } | undefined;
  if (!existing) {
    const seq = ((db.prepare("select coalesce(max(device_seq), 0) as n from outbox where generation = 1").get() as { n: number }).n) + 1;
    db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, ?, 1, ?, 2, ?, ?, 'quarantined')").run(
      eventId, crypto.randomUUID(), seq, eventType, JSON.stringify({ event_id: eventId, type: eventType, payload }), new Date().toISOString(),
    );
    db.prepare("update device_state set last_allocated_seq = ? where id = 1 and last_allocated_seq < ?").run(seq, seq);
  }
  db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, ?, ?, null, 'unsupported_effect', ?)").run(
    eventId, eventType, firstProduct, new Date().toISOString(),
  );
  db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', ?, null, 'open', ?)").run(
    crypto.randomUUID(), eventId, firstProduct, JSON.stringify(payload), new Date().toISOString(),
  );
  recordRecoveryHoldCoverage(db, eventId, eventType, JSON.stringify({ event_id: eventId, type: eventType, payload }));
}

function applyThrough(db: InstanceType<typeof Database>, last: string): void {
  const files = fs.readdirSync(migrations).filter((name) => name.endsWith(".sql") && name <= last).sort();
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(migrations, file), "utf8"));
    db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-22T00:00:00.000Z");
  }
}

function reverseProductA(db: ReturnType<typeof openKiosk>["db"], admin: SessionRow, productA: string, productB: string) {
  postReceipt(db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "first" },
    { productId: productB, quantity: 1, note: "final" },
  ] });
  const receipt = db.prepare("select event_id from outbox where event_type = 'stock_receipt'").get() as { event_id: string };
  const movementA = db.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(receipt.event_id, productA) as { id: string };
  reverseMovement(db, admin, { operationId: crypto.randomUUID(), movementId: movementA.id });
  const reversal = db.prepare("select event_id, payload from outbox where event_type = 'stock_reversal'").get() as { event_id: string; payload: string };
  return { receiptId: receipt.event_id, reversal, payload: JSON.parse(reversal.payload).payload as Record<string, unknown> };
}

test("a held single-product reversal of a multi-product receipt protects only the reversed product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Scope A", 4);
  const productB = product(kiosk.db, "Scope B", 4);
  const productC = product(kiosk.db, "Scope C", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  holdEvent(kiosk.db, held.reversal.event_id, "stock_reversal", held.payload, null);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  const before = snapshot(kiosk.db, [productA, productB, productC]);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "blocked A" }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA, productB, productC]), before);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "open B" });
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" });
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productB) as { quantity: number }).quantity, 6);
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productC) as { quantity: number }).quantity, 5);
  kiosk.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.deepEqual(covered(restarted.db, held.reversal.event_id), [productA]);
  const adminAgain = person(restarted.db, "admin", "owner-again");
  assert.throws(() => postReceipt(restarted.db, adminAgain, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "still A" }), /waiting for generation recovery/);
  postReceipt(restarted.db, adminAgain, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "still B" });
  restarted.close();
});

test("restart corrects a populated Batch 2.2 over-expanded reversal hold", () => {
  const dir = tempDir();
  const raw = new Database(path.join(dir, "sylvia.sqlite"));
  applyThrough(raw, "0016_m4_batch22_hold_coverage.sql");
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  const productC = crypto.randomUUID();
  const receiptId = crypto.randomUUID();
  const reversalId = crypto.randomUUID();
  const movementA = crypto.randomUUID();
  const movementB = crypto.randomUUID();
  const reversalMovement = crypto.randomUUID();
  for (const [id, name] of [[productA, "Upgrade A"], [productB, "Upgrade B"], [productC, "Upgrade C"]] as const) {
    raw.prepare("insert into products (id, name, status, base_unit, track_stock) values (?, ?, 'active', 'piece', 1)").run(id, name);
    raw.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 5, 1, 2)").run(id);
    raw.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 5, ?)").run(crypto.randomUUID(), id, new Date().toISOString());
  }
  raw.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, ?, 'stock_receipt', 1, 'in', 'A', 1, ?)").run(movementA, receiptId, productA, new Date().toISOString());
  raw.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, ?, 'stock_receipt', 1, 'in', 'B', 1, ?)").run(movementB, receiptId, productB, new Date().toISOString());
  raw.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, ?, 'stock_reversal', 1, 'out', 'Reversal', 1, ?)").run(reversalMovement, reversalId, productA, new Date().toISOString());
  raw.prepare("insert into stock_reversals (original_movement_id, reversal_movement_id, reversal_event_id) values (?, ?, ?)").run(movementA, reversalMovement, reversalId);
  const payload = { original_event_id: receiptId, lines: [{ original_movement_id: movementA, reversal_movement_id: reversalMovement }] };
  raw.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, 1, 1, 'stock_receipt', 2, ?, ?, 'synced')").run(
    receiptId, crypto.randomUUID(), JSON.stringify({ event_id: receiptId, type: "stock_receipt", payload: { lines: [{ product_id: productA }, { product_id: productB }] } }), new Date().toISOString(),
  );
  raw.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, 2, 1, 'stock_reversal', 2, ?, ?, 'quarantined')").run(
    reversalId, crypto.randomUUID(), JSON.stringify({ event_id: reversalId, type: "stock_reversal", payload }), new Date().toISOString(),
  );
  raw.prepare("update device_state set last_allocated_seq = 2 where id = 1").run();
  raw.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at, stock_unresolved, attendance_unresolved) values (?, 1, 'stock_reversal', ?, null, 'unsupported_effect', ?, 0, 0)").run(
    reversalId, productA, new Date().toISOString(),
  );
  raw.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?)").run(reversalId, productA);
  raw.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?)").run(reversalId, productB);
  raw.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', '{}', 'open', ?)").run(
    crypto.randomUUID(), reversalId, productA, new Date().toISOString(),
  );
  raw.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.deepEqual(covered(upgraded.db, reversalId), [productA]);
  assert.equal((upgraded.db.prepare("select event_id from recovery_holds where event_id = ?").get(reversalId) as { event_id: string }).event_id, reversalId);
  assert.equal((upgraded.db.prepare("select count(*) as n from outbox where event_id = ?").get(reversalId) as { n: number }).n, 1);
  assert.equal((upgraded.db.prepare("select count(*) as n from stock_movements where event_id = ?").get(reversalId) as { n: number }).n, 1);
  assert.equal((upgraded.db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").get(reversalId) as { n: number }).n, 1);
  const admin = person(upgraded.db, "admin", "owner");
  assert.throws(() => postReceipt(upgraded.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "held A" }), /waiting for generation recovery/);
  postReceipt(upgraded.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "released B" });
  postReceipt(upgraded.db, admin, { operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" });
  upgraded.close();
});

test("clearing a reversal hold does not clear an independent hold on the other product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Independent A", 4);
  const productB = product(kiosk.db, "Independent B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  holdEvent(kiosk.db, held.reversal.event_id, "stock_reversal", held.payload, productA);
  const otherHold = crypto.randomUUID();
  holdEvent(kiosk.db, otherHold, "stock_damage", { product_id: productB, quantity: 1 }, productB);
  clearRecoveryHoldCoverage(kiosk.db, held.reversal.event_id);
  kiosk.db.prepare("delete from recovery_holds where event_id = ?").run(held.reversal.event_id);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "A released" });
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "B still held" }), /waiting for generation recovery/);
  kiosk.close();
});

test("genuine multi-product receipt and production holds still protect every affected product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Keep A", 4);
  const productB = product(kiosk.db, "Keep B", 4);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "receipt A" },
    { productId: productB, quantity: 1, note: "receipt B" },
    { productId: productA, quantity: 1, note: "repeat A" },
  ] });
  postProduction(kiosk.db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "made A" },
    { productId: productB, quantity: 1, note: "made B" },
  ] });
  const receipt = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_receipt'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, receipt.event_id, "stock_receipt", JSON.parse(receipt.payload).payload as Record<string, unknown>, productA);
  assert.deepEqual(covered(kiosk.db, receipt.event_id).sort(), [productA, productB].sort());
  const production = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_production'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, production.event_id, "stock_production", JSON.parse(production.payload).payload as Record<string, unknown>, productA);
  assert.deepEqual(covered(kiosk.db, production.event_id).sort(), [productA, productB].sort());
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked B" }), /waiting for generation recovery/);
  kiosk.close();
});

test("duplicate movement evidence does not expand a reversal hold to the original receipt", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Dup A", 4);
  const productB = product(kiosk.db, "Dup B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const line = (held.payload.lines as Array<Record<string, unknown>>)[0];
  holdEvent(kiosk.db, held.reversal.event_id, "stock_reversal", {
    original_event_id: held.payload.original_event_id,
    lines: [line, line],
  }, null);
  assert.deepEqual(covered(kiosk.db, held.reversal.event_id), [productA]);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "B open" });
  kiosk.close();
});

test("missing, partial, or contradictory movement evidence stays conservatively protected", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Safe A", 4);
  const productB = product(kiosk.db, "Safe B", 4);
  const held = reverseProductA(kiosk.db, admin, productA, productB);
  const missing = crypto.randomUUID();
  holdEvent(kiosk.db, missing, "stock_reversal", {
    original_event_id: held.receiptId,
    lines: [{ original_movement_id: crypto.randomUUID(), reversal_movement_id: crypto.randomUUID() }],
  }, null);
  assert.deepEqual(covered(kiosk.db, missing).sort(), [productA, productB].sort());
  const partial = crypto.randomUUID();
  const movementA = (held.payload.lines as Array<{ original_movement_id: string }>)[0].original_movement_id;
  holdEvent(kiosk.db, partial, "stock_reversal", {
    original_event_id: held.receiptId,
    lines: [
      { original_movement_id: movementA, reversal_movement_id: (held.payload.lines as Array<{ reversal_movement_id: string }>)[0].reversal_movement_id },
      { original_movement_id: crypto.randomUUID(), reversal_movement_id: crypto.randomUUID() },
    ],
  }, null);
  assert.equal(covered(kiosk.db, partial).includes(productA), true);
  assert.equal(covered(kiosk.db, partial).includes(productB), true);
  const movementB = kiosk.db.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(held.receiptId, productB) as { id: string };
  const contradictory = crypto.randomUUID();
  holdEvent(kiosk.db, contradictory, "stock_reversal", {
    original_event_id: held.receiptId,
    lines: [{ original_movement_id: movementA, reversal_movement_id: movementB.id }],
  }, null);
  assert.equal(covered(kiosk.db, contradictory).includes(productA), true);
  assert.equal(covered(kiosk.db, contradictory).includes(productB), true);
  const incompletePair = crypto.randomUUID();
  holdEvent(kiosk.db, incompletePair, "stock_reversal", {
    original_event_id: held.receiptId,
    lines: [{ original_movement_id: movementA }],
  }, null);
  assert.equal(covered(kiosk.db, incompletePair).includes(productA), true);
  assert.equal(covered(kiosk.db, incompletePair).includes(productB), true);
  const before = snapshot(kiosk.db, [productA, productB]);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked incomplete" }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA, productB]), before);
  refreshRecoveryHoldCoverage(kiosk.db);
  refreshRecoveryHoldCoverage(kiosk.db);
  assert.deepEqual(covered(kiosk.db, missing).sort(), [productA, productB].sort());
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_holds where event_id = ?").get(missing) as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open'").get(missing) as { n: number }).n, 1);
  kiosk.close();
});
