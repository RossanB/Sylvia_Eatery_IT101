import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createSession, grantSyntheticVerifier, hashPassword, storeCredential, type SessionRow } from "../auth.js";
import { openKiosk } from "../db.js";
import { clock, correctShift, decideCount, postCount, postProduction, postReceipt, postRemoval, reverseMovement, toggleBreak } from "../ledger.js";
import { clearRecoveryHoldCoverage, recordRecoveryHoldCoverage, refreshRecoveryHoldCoverage } from "../recovery-holds.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b22-"));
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

function holdEvent(db: ReturnType<typeof openKiosk>["db"], eventId: string, eventType: string, payload: Record<string, unknown>, firstProduct: string | null, employeeId: string | null): void {
  const existing = db.prepare("select event_id from outbox where event_id = ?").get(eventId) as { event_id: string } | undefined;
  if (!existing) {
    const seq = ((db.prepare("select coalesce(max(device_seq), 0) as n from outbox where generation = 1").get() as { n: number }).n) + 1;
    db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, ?, 1, ?, 2, ?, ?, 'quarantined')").run(
      eventId, crypto.randomUUID(), seq, eventType, JSON.stringify({ event_id: eventId, type: eventType, payload }), new Date().toISOString(),
    );
    db.prepare("update device_state set last_allocated_seq = ? where id = 1 and last_allocated_seq < ?").run(seq, seq);
  }
  db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, ?, ?, ?, 'unsupported_effect', ?)").run(
    eventId, eventType, firstProduct, employeeId, new Date().toISOString(),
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
    db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-21T00:00:00.000Z");
  }
}

test("a held multi-product receipt protects every line and leaves an unrelated product usable", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Hold A", 4);
  const productB = product(kiosk.db, "Hold B", 4);
  const productC = product(kiosk.db, "Open C", 4);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "first" },
    { productId: productB, quantity: 1, note: "final" },
    { productId: productA, quantity: 1, note: "repeat" },
  ] });
  const event = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_receipt'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, event.event_id, "stock_receipt", JSON.parse(event.payload).payload as Record<string, unknown>, productA, null);
  const covered = (kiosk.db.prepare("select product_id from recovery_hold_products where event_id = ? order by product_id").all(event.event_id) as Array<{ product_id: string }>).map((row) => row.product_id).sort();
  assert.deepEqual(covered, [productA, productB].sort());
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(event.event_id) as { n: number }).n, 2);
  const beforeB = snapshot(kiosk.db, [productA, productB, productC]);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "blocked A" }), /waiting for generation recovery/);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked B" }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA, productB, productC]), beforeB);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" });
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productC) as { quantity: number }).quantity, 5);
  kiosk.close();
});

test("multi-product production holds protect every affected product", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Made A", 4);
  const productB = product(kiosk.db, "Made B", 4);
  postProduction(kiosk.db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: productA, quantity: 1, note: "batch A" },
    { productId: productB, quantity: 2, note: "batch B" },
  ] });
  const event = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_production'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, event.event_id, "stock_production", JSON.parse(event.payload).payload as Record<string, unknown>, productA, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(event.event_id) as { n: number }).n, 2);
  assert.throws(() => postProduction(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked" }), /waiting for generation recovery/);
  kiosk.close();
});

test("two holds on the same product stay until both events are cleared", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Shared hold", 4);
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  holdEvent(kiosk.db, first, "stock_receipt", { product_id: productA, quantity: 1 }, productA, null);
  holdEvent(kiosk.db, second, "stock_damage", { product_id: productA, quantity: 1 }, productA, null);
  clearRecoveryHoldCoverage(kiosk.db, first);
  kiosk.db.prepare("delete from recovery_holds where event_id = ?").run(first);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "still held" }), /waiting for generation recovery/);
  clearRecoveryHoldCoverage(kiosk.db, second);
  kiosk.db.prepare("delete from recovery_holds where event_id = ?").run(second);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "released" });
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productA) as { quantity: number }).quantity, 5);
  kiosk.close();
});

test("a held reversal resolves its product from persisted movements and blocks a new reversal", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Reverse A", 4);
  postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "open receipt" });
  postRemoval(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "broken", type: "damage" });
  const movement = kiosk.db.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_damage'").get(productA) as { id: string };
  reverseMovement(kiosk.db, admin, { operationId: crypto.randomUUID(), movementId: movement.id });
  const reversal = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_reversal'").get() as { event_id: string; payload: string };
  const reversalId = (kiosk.db.prepare("select reversal_movement_id from stock_reversals where original_movement_id = ?").get(movement.id) as { reversal_movement_id: string }).reversal_movement_id;
  holdEvent(kiosk.db, reversal.event_id, "stock_reversal", JSON.parse(reversal.payload).payload as Record<string, unknown>, null, null);
  assert.equal((kiosk.db.prepare("select product_id from recovery_hold_products where event_id = ?").get(reversal.event_id) as { product_id: string }).product_id, productA);
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(reversal.event_id) as { n: number }).n, 1);
  const later = kiosk.db.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_receipt'").get(productA) as { id: string };
  const before = snapshot(kiosk.db, [productA]);
  assert.throws(() => reverseMovement(kiosk.db, admin, { operationId: crypto.randomUUID(), movementId: later.id }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA]), before);
  assert.equal((kiosk.db.prepare("select count(*) as n from stock_reversals where reversal_movement_id = ?").get(reversalId) as { n: number }).n, 1);
  kiosk.close();
});

test("an administrator cannot correct a held employee and an unrelated employee stays usable", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const staff = person(kiosk.db, "staff", "mina");
  const other = person(kiosk.db, "staff", "rosa");
  const when = new Date("2026-12-21T02:00:00.000Z");
  clock(kiosk.db, staff, { operationId: crypto.randomUUID(), kind: "in", at: "2026-12-21T01:00:00.000Z" }, when);
  clock(kiosk.db, other, { operationId: crypto.randomUUID(), kind: "in", at: "2026-12-21T01:05:00.000Z" }, when);
  const heldEvent = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'attendance_clock_in' and payload like ?").get(`%${staff.employee_id}%`) as { event_id: string; payload: string };
  holdEvent(kiosk.db, heldEvent.event_id, "attendance_clock_in", JSON.parse(heldEvent.payload).payload as Record<string, unknown>, null, staff.employee_id);
  const staffShift = kiosk.db.prepare("select id, clock_in from attendance_shifts where employee_id = ?").get(staff.employee_id) as { id: string; clock_in: string };
  const otherShift = kiosk.db.prepare("select id from attendance_shifts where employee_id = ?").get(other.employee_id) as { id: string };
  const before = kiosk.db.prepare("select clock_in, record_version from attendance_shifts where id = ?").get(staffShift.id);
  assert.throws(() => correctShift(kiosk.db, admin, {
    operationId: crypto.randomUUID(), shiftId: staffShift.id, reason: "The written time was wrong.",
    clockIn: "2026-12-21T01:10:00.000Z", clockOut: null,
  }, when), /waiting for generation recovery/);
  assert.deepEqual(kiosk.db.prepare("select clock_in, record_version from attendance_shifts where id = ?").get(staffShift.id), before);
  clock(kiosk.db, other, { operationId: crypto.randomUUID(), kind: "out", at: "2026-12-21T02:00:00.000Z" }, when);
  correctShift(kiosk.db, admin, {
    operationId: crypto.randomUUID(), shiftId: otherShift.id, reason: "The other written time was wrong.",
    clockIn: "2026-12-21T01:06:00.000Z", clockOut: "2026-12-21T02:01:00.000Z",
  }, when);
  assert.equal((kiosk.db.prepare("select clock_in from attendance_shifts where id = ?").get(otherShift.id) as { clock_in: string }).clock_in, "2026-12-21T01:06:00.000Z");
  kiosk.close();
});

test("restart and upgrade from a populated Batch 2.1 hold extend coverage without inventing identities", () => {
  const dir = tempDir();
  const raw = new Database(path.join(dir, "sylvia.sqlite"));
  applyThrough(raw, "0015_m4_batch21_recovery.sql");
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  raw.prepare("insert into products (id, name, status, base_unit, track_stock) values (?, 'Upgrade A', 'active', 'piece', 1)").run(productA);
  raw.prepare("insert into products (id, name, status, base_unit, track_stock) values (?, 'Upgrade B', 'active', 'piece', 1)").run(productB);
  raw.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 5, 1, 2)").run(productA);
  raw.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 5, 1, 2)").run(productB);
  raw.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 5, ?)").run(crypto.randomUUID(), productA, new Date().toISOString());
  raw.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 5, ?)").run(crypto.randomUUID(), productB, new Date().toISOString());
  raw.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, ?, 'stock_receipt', 1, 'in', 'A', 1, ?)").run(crypto.randomUUID(), eventId, productA, new Date().toISOString());
  raw.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, ?, 'stock_receipt', 1, 'in', 'B', 1, ?)").run(crypto.randomUUID(), eventId, productB, new Date().toISOString());
  raw.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values (?, ?, 1, 1, 'stock_receipt', 2, ?, ?, 'quarantined')").run(
    eventId, crypto.randomUUID(), JSON.stringify({ event_id: eventId, type: "stock_receipt", payload: { lines: [{ product_id: productA }, { product_id: productB }] } }), new Date().toISOString(),
  );
  raw.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, 'stock_receipt', ?, null, 'unsupported_effect', ?)").run(
    eventId, productA, new Date().toISOString(),
  );
  raw.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', '{}', 'open', ?)").run(
    crypto.randomUUID(), eventId, productA, new Date().toISOString(),
  );
  raw.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 16);
  assert.equal((upgraded.db.prepare("select event_id from recovery_holds where event_id = ?").get(eventId) as { event_id: string }).event_id, eventId);
  assert.equal((upgraded.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(eventId) as { n: number }).n, 2);
  assert.equal((upgraded.db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").get(eventId) as { n: number }).n, 1);
  const admin = person(upgraded.db, "admin", "owner");
  assert.throws(() => postReceipt(upgraded.db, admin, { operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "final line" }), /waiting for generation recovery/);
  upgraded.close();
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((restarted.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(eventId) as { n: number }).n, 2);
  restarted.close();
});

test("ambiguous historical hold evidence stays held and administrator-visible", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productA = product(kiosk.db, "Ambiguous A", 4);
  const eventId = crypto.randomUUID();
  kiosk.db.prepare("insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at) values (?, 1, 'stock_receipt', null, null, 'unknown_outcome', ?)").run(
    eventId, new Date().toISOString(),
  );
  kiosk.db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values (?, ?, null, 'generation_recovery_hold', '{}', 'open', ?)").run(
    crypto.randomUUID(), eventId, new Date().toISOString(),
  );
  refreshRecoveryHoldCoverage(kiosk.db);
  assert.equal((kiosk.db.prepare("select stock_unresolved from recovery_holds where event_id = ?").get(eventId) as { stock_unresolved: number }).stock_unresolved, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(eventId) as { n: number }).n, 0);
  const before = snapshot(kiosk.db, [productA]);
  assert.throws(() => postReceipt(kiosk.db, admin, { operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "unresolved" }), /waiting for generation recovery/);
  assert.deepEqual(snapshot(kiosk.db, [productA]), before);
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_holds where event_id = ?").get(eventId) as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open'").get(eventId) as { n: number }).n, 1);
  kiosk.close();
});

test("held attendance blocks clock and break while an unrelated count can still be decided", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const staff = person(kiosk.db, "staff", "mina");
  const when = new Date("2026-12-21T03:00:00.000Z");
  const productA = product(kiosk.db, "Count A", 4);
  clock(kiosk.db, staff, { operationId: crypto.randomUUID(), kind: "in", at: "2026-12-21T01:00:00.000Z" }, when);
  const heldEvent = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'attendance_clock_in'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, heldEvent.event_id, "attendance_clock_in", JSON.parse(heldEvent.payload).payload as Record<string, unknown>, null, staff.employee_id);
  recordRecoveryHoldCoverage(kiosk.db, heldEvent.event_id, "attendance_clock_in", heldEvent.payload);
  assert.equal((kiosk.db.prepare("select count(*) as n from recovery_hold_employees where event_id = ?").get(heldEvent.event_id) as { n: number }).n, 1);
  assert.throws(() => clock(kiosk.db, staff, { operationId: crypto.randomUUID(), kind: "out", at: "2026-12-21T02:00:00.000Z" }, when), /waiting for generation recovery/);
  assert.throws(() => toggleBreak(kiosk.db, staff, { operationId: crypto.randomUUID(), at: "2026-12-21T01:30:00.000Z" }, when), /waiting for generation recovery/);
  const submissionId = crypto.randomUUID();
  postCount(kiosk.db, staff, { operationId: crypto.randomUUID(), submissionId, productId: productA, counted: 3 }, when);
  decideCount(kiosk.db, admin, { operationId: crypto.randomUUID(), submissionId, decision: "approved" }, when);
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productA) as { quantity: number }).quantity, 3);
  kiosk.close();
});

test("a held product refuses a count decision and leaves the pending submission unchanged", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const staff = person(kiosk.db, "staff", "mina");
  const productA = product(kiosk.db, "Held count", 4);
  const submissionId = crypto.randomUUID();
  postCount(kiosk.db, staff, { operationId: crypto.randomUUID(), submissionId, productId: productA, counted: 3 });
  const event = kiosk.db.prepare("select event_id, payload from outbox where event_type = 'stock_count_adjustment'").get() as { event_id: string; payload: string };
  holdEvent(kiosk.db, event.event_id, "stock_count_adjustment", JSON.parse(event.payload).payload as Record<string, unknown>, productA, null);
  const before = snapshot(kiosk.db, [productA]);
  const pending = kiosk.db.prepare("select status, counted, movement_id from count_submissions where id = ?").get(submissionId);
  assert.throws(() => decideCount(kiosk.db, admin, { operationId: crypto.randomUUID(), submissionId, decision: "approved" }), /waiting for generation recovery/);
  assert.deepEqual(kiosk.db.prepare("select status, counted, movement_id from count_submissions where id = ?").get(submissionId), pending);
  assert.deepEqual(snapshot(kiosk.db, [productA]), before);
  kiosk.close();
});
