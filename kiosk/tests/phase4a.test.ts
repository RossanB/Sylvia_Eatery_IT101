import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSession, grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { clock, correctShift, decideCount, editProduct, postCount, postOpening, postReceipt, saveActiveProduct, saveDraft, toggleBreak } from "../ledger.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase4a-"));
}

function lease(db: ReturnType<typeof openKiosk>["db"]): void {
  db.prepare("insert into sku_lease (range_start, range_end, next_value) values (90000, 90999, 90000)").run();
  db.prepare("update device_state set fence_status = 'healthy' where id = 1").run();
}

function person(db: ReturnType<typeof openKiosk>["db"], role: "admin" | "staff", loginName: string) {
  const verifier = hashPassword("correct-horse");
  const id = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, ?, ?, ?, ?, 1)")
    .run(id, loginName, loginName, role, employeeId);
  storeCredential(db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: loginName, display_name: loginName, role, employee_id: employeeId, credential_epoch: 1,
  };
  return { id, employeeId, token: createSession(db, id), session };
}

test("one receipt increments the revision once for a repeated product", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  lease(kiosk.db);
  const productId = crypto.randomUUID();
  saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Repeated crackers", priceCentavos: null, category: "Pantry" });
  postOpening(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, counted: 1 });
  postReceipt(kiosk.db, admin.session, { operationId: crypto.randomUUID(), lines: [
    { productId, quantity: 2, note: "first" },
    { productId, quantity: 3, note: "second" },
  ] });
  const balance = kiosk.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
  assert.equal(balance.quantity, 6);
  assert.equal(balance.inventory_revision, 2);
  kiosk.close();
});

test("a second draft save updates the same draft", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productId = crypto.randomUUID();
  saveDraft(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Draft crackers", sourceLabel: "Tape" });
  editProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Draft crackers revised", reviewNote: "Check the label" });
  const rows = kiosk.db.prepare("select name, review_note from products where id = ?").all(productId) as Array<{ name: string; review_note: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.name, "Draft crackers revised");
  const events = kiosk.db.prepare("select event_type from outbox where event_type = 'draft_upsert'").all();
  assert.equal(events.length, 2);
  kiosk.close();
});

test("a count decision keeps the confirmation and links the movement", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const staff = person(kiosk.db, "staff", "mina");
  lease(kiosk.db);
  const productId = crypto.randomUUID();
  saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Counted crackers", priceCentavos: null, category: "Pantry" });
  postOpening(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, counted: 2 });
  const submissionId = crypto.randomUUID();
  postCount(kiosk.db, staff.session, { operationId: crypto.randomUUID(), submissionId, productId, counted: 0, confirmZero: true });
  decideCount(kiosk.db, admin.session, { operationId: crypto.randomUUID(), submissionId, decision: "approved", reason: "The shelf was recounted." });
  const movement = kiosk.db.prepare("select event_id, quantity from stock_movements where movement_type = 'stock_count_adjustment'").get() as { event_id: string; quantity: number };
  assert.equal(movement.quantity, 2);
  assert.ok(movement.event_id);
  const envelope = JSON.parse((kiosk.db.prepare("select payload from outbox where event_id = ?").get(movement.event_id) as { payload: string }).payload) as { payload: { confirm_zero: boolean; reason: string } };
  assert.equal(envelope.payload.confirm_zero, true);
  assert.equal(envelope.payload.reason, "The shelf was recounted.");
  const balance = kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number };
  assert.equal(balance.quantity, 0);
  kiosk.close();
});

test("a matching count writes a zero note and a repeated operation does not post again", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  lease(kiosk.db);
  const productId = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const submissionId = crypto.randomUUID();
  saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Matched crackers", priceCentavos: null, category: "Pantry" });
  postOpening(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, counted: 2 });
  const attempt = { operationId, submissionId, productId, counted: 2 };
  postCount(kiosk.db, admin.session, attempt);
  postCount(kiosk.db, admin.session, attempt);
  const notes = kiosk.db.prepare("select count(*) as n from stock_movements where note = 'Count matches'").get() as { n: number };
  assert.equal(notes.n, 1);
  const sequences = kiosk.db.prepare("select count(*) as n from outbox where event_type = 'stock_count_adjustment'").get() as { n: number };
  assert.equal(sequences.n, 1);
  kiosk.close();
});

test("attendance rejects a backward time and a break left outside the correction", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const when = new Date("2026-12-16T09:00:00.000Z");
  clock(kiosk.db, admin.session, { operationId: crypto.randomUUID(), kind: "in" }, when);
  assert.throws(() => clock(kiosk.db, admin.session, { operationId: crypto.randomUUID(), kind: "out", at: "2026-12-16T08:00:00.000Z" }, when), /behind an event/);
  toggleBreak(kiosk.db, admin.session, { operationId: crypto.randomUUID(), at: "2026-12-16T10:00:00.000Z" }, when);
  const shift = kiosk.db.prepare("select id from attendance_shifts").get() as { id: string };
  assert.throws(() => correctShift(kiosk.db, admin.session, {
    operationId: crypto.randomUUID(), shiftId: shift.id, reason: "The written time was wrong.",
    clockIn: "2026-12-16T11:00:00.000Z", clockOut: "2026-12-16T17:00:00.000Z", breakEnd: "2026-12-16T12:00:00.000Z",
  }, when), /outside the shift/);
  kiosk.close();
});

test("a count can raise a confirmed zero balance", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  lease(kiosk.db);
  const productId = crypto.randomUUID();
  saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Empty crackers", priceCentavos: null, category: "Pantry" });
  postOpening(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, counted: 0, confirmZero: true });
  postCount(kiosk.db, admin.session, { operationId: crypto.randomUUID(), submissionId: crypto.randomUUID(), productId, counted: 3 });
  const balance = kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number };
  assert.equal(balance.quantity, 3);
  kiosk.close();
});

test("a consumed SKU stays recorded for this device", () => {
  const kiosk = openKiosk({ dataDir: tempDir(), runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  kiosk.db.prepare("insert into sku_lease (range_start, range_end, next_value) values (90000, 90999, 90000)").run();
  const productId = crypto.randomUUID();
  assert.throws(() => saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Leased crackers", priceCentavos: null, category: "Pantry" }), /checked in/);
  kiosk.db.prepare("update device_state set fence_status = 'healthy' where id = 1").run();
  saveActiveProduct(kiosk.db, admin.session, { operationId: crypto.randomUUID(), productId, name: "Leased crackers", priceCentavos: null, category: "Pantry" });
  const consumed = kiosk.db.prepare("select sku, product_id from sku_consumed").get() as { sku: string; product_id: string };
  assert.equal(consumed.sku, "SYL-90000");
  assert.equal(consumed.product_id, productId);
  const lease = kiosk.db.prepare("select device_id, generation, next_value from sku_lease").get() as { device_id: string; generation: number; next_value: number };
  const device = kiosk.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  assert.equal(lease.device_id, device.device_id);
  assert.equal(lease.generation, device.generation);
  assert.equal(lease.next_value, 90001);
  kiosk.close();
});
