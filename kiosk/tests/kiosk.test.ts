import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { KioskStartupError, openKiosk } from "../db.js";
import { createKioskServer } from "../http.js";
import { pendingOutbox, postReceipt, saveDraft } from "../ledger.js";
import { createSession } from "../auth.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-kiosk-"));
}

function identity(db: ReturnType<typeof openKiosk>["db"], role: "admin" | "staff", loginName: string) {
  const verifier = hashPassword("correct-horse");
  const id = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  db.prepare("insert into identities (id, login_name, display_name, role, employee_id, synthetic) values (?, ?, ?, ?, ?, 1)").run(
    id, loginName, loginName, role, employeeId);
  storeCredential(db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(db, id);
  const token = createSession(db, id);
  return { id, employeeId, token };
}

test("refuses a second start, a live lock, and the production tree", () => {
  const dir = tempDir();
  const first = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal(first.db.pragma("journal_mode", { simple: true }), "wal");
  assert.throws(() => openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations }), KioskStartupError);
  first.close();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "kiosk.lock"), JSON.stringify({ pid: child.pid, token: "live" }));
  assert.throws(() => openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations }), /holds this data directory/);
  child.kill();
  fs.writeFileSync(path.join(dir, "kiosk.lock"), JSON.stringify({ pid: 999999, token: "stale" }));
  const restarted = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  restarted.close();
  assert.throws(() => openKiosk({ dataDir: "C:\\SylviaEateryData\\prod\\nested", runtime: "test", migrationsDir: migrations }), /production data directory/);
});

test("a failed migration and a damaged file leave the database in place", () => {
  const dir = tempDir();
  const opened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  opened.db.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('evt', 'op', 1, 'draft_upsert', 2, '{}', '2026-12-16T00:00:00Z', 'pending')").run();
  opened.close();
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-bad-migration-"));
  fs.writeFileSync(path.join(badDir, "0002_bad.sql"), "select no_such_column from schema_migrations;");
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-broken-"));
  fs.cpSync(migrations, broken, { recursive: true });
  fs.writeFileSync(path.join(broken, "0002_bad.sql"), "select missing_column from schema_migrations;");
  fs.copyFileSync(path.join(dir, "sylvia.sqlite"), path.join(dir, "before.sqlite"));
  assert.throws(() => openKiosk({ dataDir: dir, runtime: "test", migrationsDir: broken }));
  const preserved = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal(pendingOutbox(preserved.db), 1);
  preserved.close();
  const damaged = tempDir();
  fs.writeFileSync(path.join(damaged, "sylvia.sqlite"), "this is not a database");
  assert.throws(() => openKiosk({ dataDir: damaged, runtime: "test", migrationsDir: migrations }), /integrity|not a database|file is not a database/i);
  assert.equal(fs.readFileSync(path.join(damaged, "sylvia.sqlite"), "utf8"), "this is not a database");
  fs.rmSync(badDir, { recursive: true, force: true });
});

test("sign-in, lock, lockout, and a receipt stay on the local listener", async () => {
  const dir = tempDir();
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  identity(kiosk.db, "admin", "owner");
  const ready = { handle: kiosk };
  const server = createKioskServer(ready, 0, dir);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const health = await fetch(`${origin}/api/health`);
  assert.equal((await health.json()).ready, true);
  const denied = await fetch(`${origin}/api/session/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ loginName: "owner", password: "correct-horse" }) });
  assert.equal(denied.status, 403);
  const signed = await fetch(`${origin}/api/session/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
    body: JSON.stringify({ loginName: "owner", password: "correct-horse" }),
  });
  assert.equal(signed.status, 200);
  const cookie = signed.headers.get("set-cookie") ?? "";
  const session = cookie.split(";")[0];
  const locked = await fetch(`${origin}/api/session/lock`, { method: "POST", headers: { cookie: session, origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" } });
  assert.equal(locked.status, 200);
  const hidden = await fetch(`${origin}/api/state`, { headers: { cookie: session } });
  assert.equal(hidden.status, 423);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await fetch(`${origin}/api/session/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
      body: JSON.stringify({ loginName: "owner", password: "wrong-password" }),
    });
  }
  const lockedOut = await fetch(`${origin}/api/session/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
    body: JSON.stringify({ loginName: "owner", password: "correct-horse" }),
  });
  assert.equal(lockedOut.status, 429);
  server.close();
  kiosk.close();
  const direct = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const again = identity(direct.db, "admin", "owner-two");
  const sessionRow = { token_hash: "", identity_id: again.id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z", login_name: "owner-two", display_name: "owner-two", role: "admin" as const, employee_id: again.employeeId, credential_epoch: 1 };
  const productId = crypto.randomUUID();
  saveDraft(direct.db, sessionRow, { operationId: crypto.randomUUID(), productId, name: "Sample crackers", sourceLabel: "Sample crackers" });
  const first = postReceipt(direct.db, sessionRow, { operationId: "receipt-1", productId, quantity: 2, note: "delivery" });
  const retry = postReceipt(direct.db, sessionRow, { operationId: "receipt-1", productId, quantity: 2, note: "delivery" });
  assert.equal(first.ok, true);
  assert.deepEqual(retry, first);
  assert.equal(pendingOutbox(direct.db), 2);
  const quantity = direct.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: null };
  assert.equal(quantity.quantity, null);
  direct.close();
});
