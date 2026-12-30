import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSession, grantSyntheticVerifier, hashPassword, readSession, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { createKioskServer } from "../http.js";
import { clock, editProduct, guardClock, observeClock, postCount, postProduction, postReceipt, recoverClock, reverseMovement, saveClosing, saveDraft, toggleBreak } from "../ledger.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase31-"));
}

function person(db: ReturnType<typeof openKiosk>["db"], role: "admin" | "staff", loginName: string) {
  const verifier = hashPassword("correct-horse");
  const id = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, ?, ?, ?, ?, 1)")
    .run(id, loginName, loginName, role, employeeId);
  storeCredential(db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(db, id);
  return { id, employeeId, token: createSession(db, id), role };
}

test("signed-out and locked responses contain no shop records", async () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productId = crypto.randomUUID();
  const session = {
    token_hash: "", identity_id: admin.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "owner", role: "admin" as const, employee_id: admin.employeeId, credential_epoch: 1,
  };
  saveDraft(kiosk.db, session, { operationId: crypto.randomUUID(), productId, name: "Hidden crackers", sourceLabel: "Hidden crackers" });
  const server = createKioskServer({ handle: kiosk }, 0, dir);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const anonymous = await fetch(`${origin}/api/state`, { headers: { host: `127.0.0.1:${port}` } });
  const anonymousBody = await anonymous.text();
  assert.equal(anonymous.status, 401);
  assert.equal(anonymousBody.includes("Hidden crackers"), false);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  const signed = await fetch(`${origin}/api/session/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
    body: JSON.stringify({ loginName: "owner", password: "correct-horse" }),
  });
  const cookie = (signed.headers.get("set-cookie") ?? "").split(";")[0];
  await fetch(`${origin}/api/session/lock`, { method: "POST", headers: { cookie, origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" } });
  const locked = await fetch(`${origin}/api/state`, { headers: { cookie, host: `127.0.0.1:${port}` } });
  const lockedBody = await locked.text();
  assert.equal(locked.status, 423);
  assert.equal(lockedBody.includes("Hidden crackers"), false);
  server.close();
  kiosk.close();
});

test("a movement can be reversed once and bad quantities are refused", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const session = {
    token_hash: "", identity_id: admin.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "owner", role: "admin" as const, employee_id: admin.employeeId, credential_epoch: 1,
  };
  const productId = crypto.randomUUID();
  saveDraft(kiosk.db, session, { operationId: crypto.randomUUID(), productId, name: "Counted", sourceLabel: "Counted" });
  kiosk.db.prepare("update products set track_stock = 1, status = 'active' where id = ?").run(productId);
  postReceipt(kiosk.db, session, { operationId: "open-path", productId, quantity: 4, note: "before" });
  kiosk.db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 4, ?)").run(crypto.randomUUID(), productId, new Date().toISOString());
  kiosk.db.prepare("update stock_balances set quantity = 4, has_baseline = 1 where product_id = ?").run(productId);
  const movement = postReceipt(kiosk.db, session, { operationId: "second", productId, quantity: 1, note: "after" });
  assert.equal(movement.ok, true);
  const movementId = (kiosk.db.prepare("select id from stock_movements where note = 'after'").get() as { id: string }).id;
  reverseMovement(kiosk.db, session, { operationId: "reverse-1", movementId });
  assert.throws(() => reverseMovement(kiosk.db, session, { operationId: "reverse-2", movementId }), /already reversed/);
  assert.throws(() => kiosk.db.prepare("update stock_balances set quantity = -1 where product_id = ?").run(productId), /invalid_quantity|balance_mismatch/);
  assert.throws(() => kiosk.db.prepare("insert into stock_batches (id, product_id, quantity) values (?, ?, 1.5)").run(crypto.randomUUID(), productId), /invalid_quantity/);
  kiosk.close();
});

test("two employees complete separate clock and break cycles", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const first = person(kiosk.db, "staff", "mina");
  const second = person(kiosk.db, "staff", "nestor");
  const sessionFor = (who: ReturnType<typeof person>) => ({
    token_hash: "", identity_id: who.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "person", display_name: "person", role: "staff" as const, employee_id: who.employeeId, credential_epoch: 1,
  });
  const start = Date.now();
  let step = 0;
  const nextTime = () => new Date(start + (step += 1) * 60_000);
  for (const who of [first, second]) {
    const session = sessionFor(who);
    const clockIn = nextTime();
    const breakStart = nextTime();
    const breakEnd = nextTime();
    const clockOut = nextTime();
    clock(kiosk.db, session, { operationId: `in-${who.id}`, kind: "in" }, clockIn);
    toggleBreak(kiosk.db, session, { operationId: `break-${who.id}` }, breakStart);
    toggleBreak(kiosk.db, session, { operationId: `resume-${who.id}` }, breakEnd);
    clock(kiosk.db, session, { operationId: `out-${who.id}`, kind: "out", at: clockOut.toISOString() }, clockOut);
  }
  const events = kiosk.db.prepare("select employee_id, event_type from attendance_events order by occurred_at").all() as Array<{ employee_id: string; event_type: string }>;
  for (const who of [first, second]) {
    const own = events.filter((event) => event.employee_id === who.employeeId).map((event) => event.event_type);
    assert.deepEqual(own, ["attendance_clock_in", "attendance_break_start", "attendance_break_end", "attendance_clock_out"]);
  }
  kiosk.close();
});

test("a staff session cannot read another employee's attendance or a draft", async () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  person(kiosk.db, "staff", "mina");
  const adminSession = {
    token_hash: "", identity_id: admin.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "owner", role: "admin" as const, employee_id: admin.employeeId, credential_epoch: 1,
  };
  saveDraft(kiosk.db, adminSession, { operationId: crypto.randomUUID(), productId: crypto.randomUUID(), name: "Secret draft", sourceLabel: "Secret draft" });
  kiosk.db.prepare("insert into attendance_shifts (id, employee_id, clock_in) values ('admin-shift', ?, ?)").run(admin.employeeId, new Date().toISOString());
  kiosk.db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values ('admin-event', 'admin-shift', ?, 'attendance_clock_in', ?)").run(admin.employeeId, new Date().toISOString());
  const server = createKioskServer({ handle: kiosk }, 0, dir);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const origin = `http://127.0.0.1:${port}`;
    const signed = await fetch(`${origin}/api/session/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
      body: JSON.stringify({ loginName: "mina", password: "correct-horse" }),
    });
    const cookie = (signed.headers.get("set-cookie") ?? "").split(";")[0];
    const state = await fetch(`${origin}/api/state`, { headers: { cookie, host: `127.0.0.1:${port}` } });
    const body = await state.text();
    assert.equal(state.status, 200);
    assert.equal(body.includes("Secret draft"), false);
    assert.equal(body.includes(admin.employeeId), false);
    assert.equal(body.includes("cost_centavos"), false);
    assert.equal(body.includes("costCentavos"), false);
  } finally {
    server.close();
    kiosk.close();
  }
});

test("a newer database version is refused", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  kiosk.db.prepare("update schema_compatibility set version = 17 where id = 1").run();
  kiosk.close();
  assert.throws(() => openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations }), /not compatible/);
});

test("an epoch change invalidates the old session and the old verifier", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  kiosk.db.prepare("update identities set credential_epoch = 2 where id = ?").run(admin.id);
  assert.equal(readSession(kiosk.db, admin.token), undefined);
  assert.throws(() => createSession(kiosk.db, admin.id), /does not match/);
  const secret = kiosk.db.prepare("select password_salt from credential_secrets where identity_id = ?").get(admin.id);
  assert.ok(secret);
  assert.throws(() => kiosk.db.prepare("select password_salt from identities").all(), /no such column/);
  kiosk.close();
});

test("missing, expired, and disabled verifiers are rejected", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const verifier = hashPassword("correct-horse");
  const missing = crypto.randomUUID();
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, 'missing', 'missing', 'staff', ?, 0)").run(missing, crypto.randomUUID());
  storeCredential(kiosk.db, missing, verifier.salt, verifier.hash);
  assert.throws(() => createSession(kiosk.db, missing), /missing/);
  const expired = person(kiosk.db, "staff", "expired");
  kiosk.db.prepare("update offline_verifiers set verifier_expires_at = ? where identity_id = ?").run("2000-01-01T00:00:00.000Z", expired.id);
  assert.throws(() => createSession(kiosk.db, expired.id), /expired/);
  const disabled = person(kiosk.db, "staff", "disabled");
  kiosk.db.prepare("update identities set active = 0 where id = ?").run(disabled.id);
  assert.throws(() => createSession(kiosk.db, disabled.id), /disabled/);
  const synthetic = person(kiosk.db, "staff", "synthetic");
  assert.equal(typeof synthetic.token, "string");
  process.env.SYLVIA_KIOSK_RUNTIME = "production";
  try { assert.throws(() => createSession(kiosk.db, synthetic.id), /synthetic/); }
  finally { delete process.env.SYLVIA_KIOSK_RUNTIME; }
  kiosk.close();
});

test("a clock hold survives the rejected request and a restart", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const expiry = (kiosk.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(admin.id) as { verifier_expires_at: string }).verifier_expires_at;
  observeClock(kiosk.db, new Date());
  assert.throws(() => guardClock(kiosk.db, new Date(Date.now() - 120_000)), /behind/);
  assert.equal((kiosk.db.prepare("select clock_hold from device_state where id = 1").get() as { clock_hold: number }).clock_hold, 1);
  kiosk.close();
  const reopened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((reopened.db.prepare("select clock_hold from device_state where id = 1").get() as { clock_hold: number }).clock_hold, 1);
  assert.throws(() => recoverClock(reopened.db, admin.id, "   "), /why/);
  recoverClock(reopened.db, admin.id, "The computer clock was set back.");
  assert.equal((reopened.db.prepare("select clock_hold from device_state where id = 1").get() as { clock_hold: number }).clock_hold, 0);
  assert.equal((reopened.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(admin.id) as { verifier_expires_at: string }).verifier_expires_at, expiry);
  reopened.close();
});

test("money and stock constraints reject bad direct writes", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const session = {
    token_hash: "", identity_id: admin.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "owner", role: "admin" as const, employee_id: admin.employeeId, credential_epoch: 1,
  };
  const productId = crypto.randomUUID();
  saveDraft(kiosk.db, session, { operationId: crypto.randomUUID(), productId, name: "Priced", sourceLabel: "Priced" });
  assert.throws(() => kiosk.db.prepare("update products set selling_price_centavos = -1 where id = ?").run(productId), /invalid_money/);
  assert.throws(() => kiosk.db.prepare("insert into product_costs (product_id, cost_centavos) values (?, -5)").run(productId), /invalid_money/);
  kiosk.db.prepare("insert into product_costs (product_id, cost_centavos) values (?, 100)").run(productId);
  assert.throws(() => kiosk.db.prepare("update product_costs set cost_centavos = -5 where product_id = ?").run(productId), /invalid_money/);
  kiosk.db.prepare("update products set track_stock = 1, status = 'active' where id = ?").run(productId);
  kiosk.db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 4, ?)").run(crypto.randomUUID(), productId, new Date().toISOString());
  kiosk.db.prepare("update stock_balances set quantity = 4, has_baseline = 1 where product_id = ?").run(productId);
  assert.throws(() => kiosk.db.prepare("update stock_balances set quantity = 1 where product_id = ?").run(productId), /balance_mismatch/);
  kiosk.close();
});

test("a forced stop keeps the committed receipt and pending outbox", async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, [path.join("kiosk", "dist", "tests", "hold-after-commit.js"), dir], { stdio: "ignore" });
  const ready = path.join(dir, "ready");
  for (let attempt = 0; attempt < 50 && !fs.existsSync(ready); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(fs.existsSync(ready), true);
  spawn("taskkill", ["/F", "/PID", String(child.pid)], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  const reopened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const product = reopened.db.prepare("select name from products where name = 'Held crackers'").get() as { name: string } | undefined;
  const pending = reopened.db.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
  assert.equal(product?.name, "Held crackers");
  assert.ok(pending.n >= 1);
  reopened.close();
});

function sessionFor(personRow: { id: string; employeeId: string; role: "admin" | "staff" }, loginName: string) {
  return {
    token_hash: "", identity_id: personRow.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: loginName, display_name: loginName, role: personRow.role, employee_id: personRow.employeeId, credential_epoch: 1,
  };
}

function activeProduct(db: ReturnType<typeof openKiosk>["db"], name: string, quantity: number | null, baseline: boolean) {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, sku, name, status, base_unit, source_label, selling_price_centavos) values (?, ?, ?, 'active', 'piece', ?, null)")
    .run(id, `SYL-${id.slice(0, 5)}`, name, name);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, ?, ?)").run(id, quantity, baseline ? 1 : 0);
  if (baseline && quantity !== null) {
    db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, ?, ?)").run(crypto.randomUUID(), id, quantity, new Date().toISOString());
  }
  return id;
}

test("one invalid receipt line rolls back every line and the outbox", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const first = activeProduct(kiosk.db, "Buns", 2, true);
  const second = activeProduct(kiosk.db, "Tea", 3, true);
  const session = sessionFor(admin, "owner");
  assert.throws(() => postReceipt(kiosk.db, session, {
    operationId: "bad-lines",
    lines: [{ productId: first, quantity: 1, note: "good" }, { productId: second, quantity: -1, note: "bad" }],
  }), /quantity/);
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(first) as { quantity: number }).quantity, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox").get() as { n: number }).n, 0);
  postReceipt(kiosk.db, session, {
    operationId: "good-lines",
    lines: [{ productId: first, quantity: 1, note: "good" }, { productId: second, quantity: 2, note: "also" }],
  });
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(first) as { quantity: number }).quantity, 3);
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(second) as { quantity: number }).quantity, 5);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'stock_receipt'").get() as { n: number }).n, 1);
  assert.throws(() => postProduction(kiosk.db, session, {
    operationId: "bad-production",
    lines: [{ productId: first, quantity: 1, note: "made" }, { productId: second, quantity: 0, note: "none" }],
  }), /quantity/);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'stock_production'").get() as { n: number }).n, 0);
  kiosk.close();
});

test("a combined edit increments the price version and keeps price history", () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const productId = activeProduct(kiosk.db, "Buns", null, false);
  editProduct(kiosk.db, sessionFor(admin, "owner"), { operationId: "edit-price", productId, name: "Pork buns", priceCentavos: 2500, reviewNote: "Checked" });
  const version = (kiosk.db.prepare("select record_version, review_note from products where id = ?").get(productId) as { record_version: number; review_note: string }).record_version;
  assert.equal(version, 3);
  const events = kiosk.db.prepare("select event_type, base_version, event_id from outbox order by device_seq").all() as Array<{ event_type: string; base_version: number; event_id: string }>;
  assert.equal(events[0]?.event_type, "product_upsert");
  assert.equal(events[0]?.base_version, 1);
  assert.equal(events[1]?.event_type, "price_change");
  assert.equal(events[1]?.base_version, 2);
  const task = kiosk.db.prepare("select id from pos_tasks").get() as { id: string };
  assert.equal(task.id, events[1]?.event_id);
  const history = kiosk.db.prepare("select id, new_centavos from price_history").get() as { id: string; new_centavos: number };
  assert.equal(history.id, events[1]?.event_id);
  assert.equal(history.new_centavos, 2500);
  kiosk.close();
});

test("a count stores the recorded quantity and a closing reason is not dropped", async () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const admin = person(kiosk.db, "admin", "owner");
  const staff = person(kiosk.db, "staff", "mina");
  const productId = activeProduct(kiosk.db, "Buns", 4, true);
  const submissionId = crypto.randomUUID();
  postCount(kiosk.db, sessionFor(staff, "mina"), { operationId: "count-1", submissionId, productId, counted: 2 });
  const submission = kiosk.db.prepare("select recorded_quantity, counted, status from count_submissions where id = ?").get(submissionId) as { recorded_quantity: number; counted: number; status: string };
  assert.equal(submission.recorded_quantity, 4);
  assert.equal(submission.counted, 2);
  assert.equal(submission.status, "pending");
  const server = createKioskServer({ handle: kiosk }, 0, dir);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const origin = `http://127.0.0.1:${port}`;
    const headers = { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" };
    const signed = await fetch(`${origin}/api/session/sign-in`, { method: "POST", headers, body: JSON.stringify({ loginName: "owner", password: "correct-horse" }) });
    const cookie = (signed.headers.get("set-cookie") ?? "").split(";")[0];
    const blank = await fetch(`${origin}/api/stock/count`, { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ operationId: "blank", productId, counted: "", confirmZero: "false" }) });
    const blankBody = await blank.json() as { error: string };
    assert.equal(blank.status, 422);
    assert.match(blankBody.error, /whole number|confirmation/);
    const state = await fetch(`${origin}/api/state`, { headers: { cookie, host: `127.0.0.1:${port}` } });
    const snapshot = await state.json() as { stocktakes: Array<{ productName: string; recordedQuantity: number; difference: number }> };
    assert.equal(snapshot.stocktakes[0]?.productName, "Buns");
    assert.equal(snapshot.stocktakes[0]?.recordedQuantity, 4);
    assert.equal(snapshot.stocktakes[0]?.difference, -2);
    const checklist = { posImported: false, importSkipped: true, skipReason: "No file", pendingProductsNoted: true, spoilageNoted: true, shiftsChecked: true, backupNoted: true, shiftExceptionReason: "" };
    const closed = await fetch(`${origin}/api/closing`, { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ operationId: "close-1", businessDate: "2000-01-01", dayStatus: "closed", checklist }) });
    assert.equal(closed.status, 200);
    const reopened = await fetch(`${origin}/api/closing`, { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ operationId: "reopen-1", businessDate: "1999-01-01", dayStatus: "open", checklist, reason: "The count was still open." }) });
    assert.equal(reopened.status, 200);
    const row = kiosk.db.prepare("select business_date, day_status from closing_days").get() as { business_date: string; day_status: string };
    assert.notEqual(row.business_date, "1999-01-01");
    assert.equal(row.day_status, "open");
    const envelope = kiosk.db.prepare("select payload from outbox where event_type = 'closing_saved' order by device_seq desc").get() as { payload: string };
    assert.match(envelope.payload, /The count was still open/);
    saveClosing(kiosk.db, sessionFor(admin, "owner"), { operationId: "unused", dayStatus: "open", checklist, reason: "direct" });
  } finally {
    server.close();
    kiosk.close();
  }
});
