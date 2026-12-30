import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { createSession, grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { addAlias, clock, completePosTask, correctShift, decideCount, editProduct, postCount, postOpening, postProduction, postReceipt, postRemoval, reverseMovement, saveActiveProduct, saveClosing, saveDraft, setCost, setUnit, toggleBreak, toggleRestock } from "../ledger.js";
import { authenticateTestSession } from "./session-fixture.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const deviceId = "54000000-0000-4000-8000-000000000031";
const deviceAuth = "24000000-0000-4000-8000-000000000031";
const adminId = "34000000-0000-4000-8000-000000000031";
const adminAuth = "24000000-0000-4000-8000-000000000032";
const adminEmployee = "44000000-0000-4000-8000-000000000031";
const staffId = "34000000-0000-4000-8000-000000000032";
const staffAuth = "24000000-0000-4000-8000-000000000033";
const staffEmployee = "44000000-0000-4000-8000-000000000032";

function session(id: string, employeeId: string, role: "admin" | "staff") {
  return {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: role, display_name: role, role, employee_id: employeeId, credential_epoch: 1,
  };
}

test("stored kiosk envelopes apply through sync_push and a bad envelope changes nothing", async () => {
  const status = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as { DB_URL?: string };
  assert.ok(status.DB_URL, "local database url");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-cross-"));
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const db = kiosk.db;
  db.prepare("update device_state set device_id = ?, generation = 1 where id = 1").run(deviceId);
  db.prepare("insert into sku_lease (range_start, range_end, next_value) values (90000, 90999, 90000)").run();
  db.prepare("update device_state set fence_status = 'healthy' where id = 1").run();
  for (const person of [
    [adminId, "admin", adminEmployee],
    [staffId, "staff", staffEmployee],
  ] as const) {
    const verifier = hashPassword("correct-horse");
    db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, ?, ?, ?, ?, 1)")
      .run(person[0], person[1], person[1], person[1], person[2]);
    storeCredential(db, person[0], verifier.salt, verifier.hash);
    grantSyntheticVerifier(db, person[0]);
    createSession(db, person[0]);
  }
  const admin = session(adminId, adminEmployee, "admin");
  const staff = session(staffId, staffEmployee, "staff");
  const when = new Date("2026-12-16T18:00:00.000Z");
  clock(db, admin, { operationId: crypto.randomUUID(), kind: "in", at: "2026-12-16T09:00:00.000Z" }, when);
  clock(db, admin, { operationId: crypto.randomUUID(), kind: "out", at: "2026-12-16T17:00:00.000Z" }, when);
  clock(db, staff, { operationId: crypto.randomUUID(), kind: "in", at: "2026-12-16T09:05:00.000Z" }, when);
  toggleBreak(db, staff, { operationId: crypto.randomUUID(), at: "2026-12-16T12:00:00.000Z" }, when);
  toggleBreak(db, staff, { operationId: crypto.randomUUID(), at: "2026-12-16T13:00:00.000Z" }, when);
  const staffShift = db.prepare("select id from attendance_shifts where employee_id = ?").get(staffEmployee) as { id: string };
  clock(db, staff, { operationId: crypto.randomUUID(), kind: "out", at: "2026-12-16T17:05:00.000Z" }, when);
  const draftId = "64000000-0000-4000-8000-000000000031";
  const productId = "64000000-0000-4000-8000-000000000032";
  saveDraft(db, admin, { operationId: crypto.randomUUID(), productId: draftId, name: "Pending crackers", sourceLabel: "Pending crackers" }, when);
  saveActiveProduct(db, admin, { operationId: crypto.randomUUID(), productId, name: "Counted crackers", priceCentavos: 2500, category: "Pantry" }, when);
  const receipt = postReceipt(db, staff, { operationId: crypto.randomUUID(), productId, quantity: 4, note: "before count" }, when);
  postOpening(db, staff, { operationId: crypto.randomUUID(), productId, counted: 4 }, when);
  const removal = postRemoval(db, staff, { operationId: crypto.randomUUID(), productId, quantity: 1, note: "broken", type: "damage" }, when);
  const submissionId = "74000000-0000-4000-8000-000000000031";
  postCount(db, staff, { operationId: crypto.randomUUID(), submissionId, productId, counted: 2 }, when);
  decideCount(db, admin, { operationId: crypto.randomUUID(), submissionId, decision: "approved" }, when);
  const movement = db.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_damage'").get(productId) as { id: string };
  reverseMovement(db, admin, { operationId: crypto.randomUUID(), movementId: movement.id }, when);
  correctShift(db, admin, {
    operationId: crypto.randomUUID(), shiftId: staffShift.id, reason: "The written time was wrong.",
    clockIn: "2026-12-16T09:06:00.000Z", clockOut: "2026-12-16T17:06:00.000Z",
  }, when);
  const madeId = "64000000-0000-4000-8000-000000000033";
  const sideId = "64000000-0000-4000-8000-000000000034";
  saveActiveProduct(db, admin, { operationId: crypto.randomUUID(), productId: madeId, name: "Made crackers", priceCentavos: null, category: "Pantry" }, when);
  saveActiveProduct(db, admin, { operationId: crypto.randomUUID(), productId: sideId, name: "Side crackers", priceCentavos: null, category: "Pantry" }, when);
  postReceipt(db, staff, { operationId: crypto.randomUUID(), lines: [
    { productId: madeId, quantity: 2, note: "line one" },
    { productId: sideId, quantity: 1, note: "line two" },
  ] }, when);
  postOpening(db, staff, { operationId: crypto.randomUUID(), productId: madeId, counted: 2 }, when);
  postOpening(db, staff, { operationId: crypto.randomUUID(), productId: sideId, counted: 1 }, when);
  postProduction(db, admin, { operationId: crypto.randomUUID(), lines: [
    { productId: madeId, quantity: 3, note: "batch" },
    { productId: sideId, quantity: 1, note: "batch" },
  ] }, when);
  editProduct(db, admin, { operationId: crypto.randomUUID(), productId, name: "Counted crackers revised", priceCentavos: 2600, reviewNote: "Label checked" }, when);
  setCost(db, admin, { operationId: crypto.randomUUID(), productId, costCentavos: 800 }, when);
  postCount(db, staff, { operationId: crypto.randomUUID(), submissionId: "74000000-0000-4000-8000-000000000032", productId, counted: 3 }, when);
  const rejectedId = "74000000-0000-4000-8000-000000000033";
  postCount(db, staff, { operationId: crypto.randomUUID(), submissionId: rejectedId, productId, counted: 1 }, when);
  decideCount(db, admin, { operationId: crypto.randomUUID(), submissionId: rejectedId, decision: "rejected", reason: "Counted again." }, when);
  const priceTask = db.prepare("select id from pos_tasks where status = 'open' limit 1").get() as { id: string };
  completePosTask(db, admin, { operationId: crypto.randomUUID(), id: priceTask.id }, when);
  const checklist = { posImported: false, importSkipped: true, skipReason: "No file today", pendingProductsNoted: true, spoilageNoted: true, shiftsChecked: true, backupNoted: true, shiftException: true, shiftExceptionReason: "A sample shift is still open." };
  saveClosing(db, admin, { operationId: crypto.randomUUID(), dayStatus: "closed", checklist }, when);
  saveClosing(db, admin, { operationId: crypto.randomUUID(), dayStatus: "open", checklist, reason: "The delivery was still outside." }, when);
  addAlias(db, admin, { operationId: crypto.randomUUID(), productId, alias: "Counter name" }, when);
  setUnit(db, admin, { operationId: crypto.randomUUID(), productId, packFactor: 6 }, when);
  toggleRestock(db, admin, { operationId: crypto.randomUUID(), id: productId, label: "Crackers" }, when);
  const localTypes = db.prepare("select event_type from outbox where event_type in ('product_alias', 'product_unit')").all();
  assert.equal(localTypes.length, 0);
  assert.equal((db.prepare("select count(*) as n from outbox where event_type = 'restock_checkoff'").get() as { n: number }).n, 1);
  const envelopes = db.prepare("select payload from outbox order by device_seq").all() as Array<{ payload: string }>;
  const events = envelopes.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  const client = new pg.Client({ connectionString: status.DB_URL });
  await client.connect();
  try {
    await client.query("begin");
    await client.query(`insert into auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change
    ) values
      ('00000000-0000-4000-8000-000000000000', $1, 'authenticated', 'authenticated', 'cross-device@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
      ('00000000-0000-4000-8000-000000000000', $2, 'authenticated', 'authenticated', 'cross-admin@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
      ('00000000-0000-4000-8000-000000000000', $3, 'authenticated', 'authenticated', 'cross-staff@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '')`, [deviceAuth, adminAuth, staffAuth]);
    await client.query("insert into public.profiles (id, auth_user_id, role, display_name) values ($1, $2, 'admin', 'Cross admin'), ($3, $4, 'staff', 'Cross staff')", [adminId, adminAuth, staffId, staffAuth]);
    await client.query("insert into public.employees (id, profile_id) values ($1, $2), ($3, $4)", [adminEmployee, adminId, staffEmployee, staffId]);
    await client.query("insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values ($1, $2, 'Cross kiosk', 'windows_kiosk', 'active', true)", [deviceId, deviceAuth]);
    await client.query("insert into public.sku_leases (device_id, generation, range_start, range_end, synthetic) values ($1, 1, 90000, 90999, true)", [deviceId]);
    await authenticateTestSession(client, deviceAuth, true);
    await client.query("set local role authenticated");
    const pushed = await client.query("select public.sync_push($1::jsonb) as result", [JSON.stringify(events)]);
    const results = (pushed.rows[0].result as { results: Array<{ status: string; reason?: string; event_id: string }> }).results;
    assert.deepEqual(results.map((item) => item.status), results.map(() => "applied"), JSON.stringify(results));
    const again = await client.query("select public.sync_push($1::jsonb) as result", [JSON.stringify([events[0]])]);
    assert.equal((again.rows[0].result as { results: Array<{ status: string }> }).results[0]?.status, "duplicate");
    await client.query("reset role");
    const draft = await client.query("select sku, selling_price_centavos from public.products where id = $1", [draftId]);
    assert.equal(draft.rows[0].sku, null);
    assert.equal(draft.rows[0].selling_price_centavos, null);
    const active = await client.query("select sku, selling_price_centavos from public.products where id = $1", [productId]);
    assert.equal(active.rows[0].sku, "SYL-90000");
    assert.equal(String(active.rows[0].selling_price_centavos), "2600");
    const priceEvent = events.find((event) => event.type === "price_change");
    const task = await client.query("select id from public.pos_update_tasks where id = $1", [priceEvent?.event_id]);
    assert.equal(task.rowCount, 1);
    const balance = await client.query("select quantity from public.stock_balances where product_id = $1", [productId]);
    assert.equal(balance.rows[0].quantity, "3");
    const batch = await client.query("select id from public.stock_batches where product_id = $1", [productId]);
    assert.equal(batch.rows[0].id, (events.find((event) => event.type === "stock_opening")?.payload as { batch_id: string }).batch_id);
    const submission = await client.query("select status, counted from public.count_submissions where id = $1", [submissionId]);
    assert.equal(submission.rows[0].status, "approved");
    assert.equal(submission.rows[0].counted, "2");
    const reversal = await client.query("select reversal_movement_id, original_movement_id from public.stock_reversals where original_movement_id = $1", [movement.id]);
    assert.equal(reversal.rows[0].original_movement_id, movement.id);
    assert.notEqual(reversal.rows[0].reversal_movement_id, movement.id);
    const shifts = await client.query("select count(*)::int as n from public.attendance_shifts where employee_id in ($1, $2)", [adminEmployee, staffEmployee]);
    assert.equal(shifts.rows[0].n, 2);
    const correction = await client.query("select id from public.attendance_audit where shift_id = $1", [staffShift.id]);
    assert.equal(correction.rowCount, 1);
    const before = balance.rows[0].quantity;
    await client.query("set local role authenticated");
    const malformed = await client.query("select public.sync_push($1::jsonb) as result", [JSON.stringify([{ event_id: "not-a-uuid" }])]);
    assert.equal((malformed.rows[0].result as { results: Array<{ status: string }> }).results[0]?.status, "rejected");
    await client.query("reset role");
    const produced = await client.query("select quantity from public.stock_balances where product_id = $1", [madeId]);
    assert.equal(produced.rows[0].quantity, "5");
    const revised = await client.query("select name, record_version, selling_price_centavos from public.products where id = $1", [productId]);
    assert.equal(revised.rows[0].name, "Counted crackers revised");
    assert.equal(String(revised.rows[0].selling_price_centavos), "2600");
    assert.ok(Number(revised.rows[0].record_version) >= 3);
    const cost = await client.query("select cost_centavos from public.product_costs where product_id = $1", [productId]);
    assert.equal(String(cost.rows[0].cost_centavos), "800");
    const rejected = await client.query("select status from public.count_submissions where id = $1", [rejectedId]);
    assert.equal(rejected.rows[0].status, "rejected");
    const breaks = await client.query("select count(*)::int as n from public.attendance_breaks where shift_id = $1", [staffShift.id]);
    assert.equal(breaks.rows[0].n, 1);
    const closing = await client.query("select day_status from public.closing_days");
    assert.equal(closing.rows[0].day_status, "open");
    const done = await client.query("select status from public.pos_update_tasks where id = $1", [priceTask.id]);
    assert.equal(done.rows[0].status, "done");
    const after = await client.query("select quantity from public.stock_balances where product_id = $1", [productId]);
    assert.equal(after.rows[0].quantity, before);
    postReceipt(db, staff, { operationId: crypto.randomUUID(), lines: [
      { productId: madeId, quantity: 1, note: "again" },
      { productId: madeId, quantity: 1, note: "again" },
    ] }, when);
    const repeated = db.prepare("select payload from outbox order by device_seq desc limit 1").get() as { payload: string };
    await client.query("set local role authenticated");
    const repeatedPush = await client.query("select public.sync_push($1::jsonb) as result", [JSON.stringify([JSON.parse(repeated.payload)])]);
    assert.equal((repeatedPush.rows[0].result as { results: Array<{ status: string; reason?: string }> }).results[0]?.status, "applied", JSON.stringify(repeatedPush.rows[0].result));
    await client.query("reset role");
    const localRepeated = db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(madeId) as { quantity: number; inventory_revision: number };
    const cloudRepeated = await client.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [madeId]);
    assert.equal(String(cloudRepeated.rows[0].quantity), String(localRepeated.quantity));
    assert.equal(String(cloudRepeated.rows[0].inventory_revision), String(localRepeated.inventory_revision));
    assert.equal(localRepeated.inventory_revision, 3);
    assert.equal(receipt.ok, true);
    assert.equal(removal.ok, true);
    await client.query("rollback");
  } finally {
    await client.end();
    kiosk.close();
  }
});
