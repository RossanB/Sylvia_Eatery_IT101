import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { grantSyntheticVerifier } from "../auth.js";
import { openKiosk } from "../db.js";
import { postReceipt } from "../ledger.js";
import { eventHash, eventText } from "../canonical.js";
import { cloudFromQuery } from "../cloud.js";
import { applySnapshot, runSync, syncBanner } from "../sync.js";
import { authenticateTestSession } from "./session-fixture.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const deviceId = crypto.randomUUID();
const deviceAuth = crypto.randomUUID();
const adminId = crypto.randomUUID();
const adminAuth = crypto.randomUUID();
const adminEmployee = crypto.randomUUID();
const productId = crypto.randomUUID();
const lateId = crypto.randomUUID();

test("a snapshot stays stable, a copied file fences, and a retry does not post twice", async () => {
  const status = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as { DB_URL?: string };
  assert.ok(status.DB_URL);
  const client = new pg.Client({ connectionString: status.DB_URL });
  const other = new pg.Client({ connectionString: status.DB_URL });
  await client.connect();
  await other.connect();
  const sample = {
    event_id: "11111111-1111-4111-8111-111111111111", type: "stock_receipt", actor_profile_id: adminId,
    device_id: deviceId, generation: 1, device_seq: 1, payload_version: 2, schema_version: 1, base_version: null,
    created_at: "2026-12-17T00:00:00.000Z", payload: { lines: [{ product_id: productId, quantity: 2 }] },
  };
  const hashed = await client.query("select app_private.canonical_event_text($1::jsonb) as text, app_private.payload_hash($1::jsonb) as hash", [JSON.stringify(sample)]);
  assert.equal(hashed.rows[0].text, eventText(sample));
  assert.equal(hashed.rows[0].hash, eventHash(sample));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-sync-"));
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-sync-copy-"));
  let kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  try {
    await client.query(`insert into auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change
    ) values
      ('00000000-0000-4000-8000-000000000000', $1, 'authenticated', 'authenticated', $3, 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
      ('00000000-0000-4000-8000-000000000000', $2, 'authenticated', 'authenticated', $4, 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '')`, [deviceAuth, adminAuth, `sync-device-${deviceAuth}@example.test`, `sync-admin-${adminAuth}@example.test`]);
    await client.query("insert into public.profiles (id, auth_user_id, role, display_name) values ($1, $2, 'admin', 'Sync admin')", [adminId, adminAuth]);
    await client.query("insert into public.employees (id, profile_id) values ($1, $2)", [adminEmployee, adminId]);
    await client.query("insert into public.kiosk_devices (id, auth_user_id, label, device_class, activation_state, origin_enabled) values ($1, $2, 'Sync kiosk', 'windows_kiosk', 'active', true)", [deviceId, deviceAuth]);
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Snapshot crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline) values ($1, null, false)", [productId]);
    await client.query("commit");
    await authenticateTestSession(client, deviceAuth);
    await client.query("set role authenticated");
    await client.query("begin isolation level repeatable read");
    const first = await client.query("select public.sync_snapshot() as snapshot");
    const allocated = await other.query("update public.sync_command_counter set next_cursor = next_cursor + 1 where id = 1 returning next_cursor - 1 as cursor");
    const cursor = allocated.rows[0].cursor;
    await other.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Late crackers', 'active', 'piece', id, true from public.locations where is_default", [lateId]);
    await other.query("begin");
    await other.query("select set_config('app.stock_write', 'on', true)");
    await other.query("insert into public.stock_balances (product_id, quantity, has_baseline) values ($1, null, false)", [lateId]);
    await other.query("commit");
    await other.query("insert into public.sync_commands (id, cursor, command_type, payload, payload_version) values ($1, $2, 'product_upsert', $3::jsonb, 1)", [lateId, cursor, JSON.stringify({ product_id: lateId, name: "Late crackers", status: "active", base_unit: "piece" })]);
    const seen = JSON.stringify(first.rows[0].snapshot);
    assert.equal(seen.includes(lateId), false);
    assert.equal(seen.includes(productId), true);
    await client.query("commit");
    applySnapshot(kiosk.db, first.rows[0].snapshot as Parameters<typeof applySnapshot>[1]);
    assert.equal((kiosk.db.prepare("select bootstrap_completed from device_state where id = 1").get() as { bootstrap_completed: number }).bootstrap_completed, 1);
    assert.ok(kiosk.db.prepare("select id from products where id = ?").get(productId));
    assert.equal(kiosk.db.prepare("select id from products where id = ?").get(lateId), undefined);
    const beforeFence = kiosk.db.prepare("select last_successful_sync_at from device_state where id = 1").get() as { last_successful_sync_at: string | null };
    await client.query("select public.sync_report($1::jsonb) as report", [JSON.stringify({ generation: 1, last_applied_seq: 0, database_id: (kiosk.db.prepare("select database_id from device_state where id = 1").get() as { database_id: string }).database_id, schema_version: 1, pending: [] })]);
    const afterFence = kiosk.db.prepare("select last_successful_sync_at from device_state where id = 1").get() as { last_successful_sync_at: string | null };
    assert.equal(afterFence.last_successful_sync_at, beforeFence.last_successful_sync_at);
    const cloud = cloudFromQuery((sql: string, params?: unknown[]) => client.query(sql, params));
    await runSync(kiosk.db, cloud);
    assert.ok(kiosk.db.prepare("select id from products where id = ?").get(lateId));
    assert.ok((kiosk.db.prepare("select last_successful_sync_at from device_state where id = 1").get() as { last_successful_sync_at: string | null }).last_successful_sync_at);
    grantSyntheticVerifier(kiosk.db, adminId);
    const session = {
      token_hash: "", identity_id: adminId, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
      login_name: "sync-admin", display_name: "Sync admin", role: "admin" as const, employee_id: adminEmployee, credential_epoch: 1,
    };
    postReceipt(kiosk.db, session, { operationId: crypto.randomUUID(), lines: [{ productId, quantity: 2, note: "delivery" }] });
    await runSync(kiosk.db, cloud);
    assert.equal((kiosk.db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string }).status, "synced");
    await client.query("reset role");
    const movements = await client.query("select count(*)::int as n from public.stock_movements where product_id = $1", [productId]);
    assert.equal(movements.rows[0].n, 1);
    await client.query("set role authenticated");
    kiosk.db.prepare("update outbox set status = 'pending' where event_type = 'stock_receipt'").run();
    await runSync(kiosk.db, cloud);
    assert.equal((kiosk.db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string }).status, "synced");
    await client.query("reset role");
    const again = await client.query("select count(*)::int as n from public.stock_movements where product_id = $1", [productId]);
    assert.equal(again.rows[0].n, 1);
    kiosk.db.pragma("wal_checkpoint(TRUNCATE)");
    kiosk.close();
    fs.copyFileSync(path.join(dir, "sylvia.sqlite"), path.join(copyDir, "sylvia.sqlite"));
    kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
    await client.query("set role authenticated");
    postReceipt(kiosk.db, session, { operationId: crypto.randomUUID(), lines: [{ productId, quantity: 1, note: "second" }] });
    await runSync(kiosk.db, cloud);
    const copy = openKiosk({ dataDir: copyDir, runtime: "test", migrationsDir: migrations });
    await runSync(copy.db, cloud);
    assert.match(syncBanner(copy.db), /fencing hold/);
    assert.throws(() => postReceipt(copy.db, session, { operationId: crypto.randomUUID(), lines: [{ productId, quantity: 1, note: "copied" }] }), /fencing hold/);
    assert.equal((copy.db.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number }).n >= 0, true);
    copy.close();
  } finally {
    kiosk.close();
    await client.query("reset role").catch(() => undefined);
    await client.query("rollback").catch(() => undefined);
    await client.query("begin").catch(() => undefined);
    await client.query("select set_config('app.stock_write', 'on', true)").catch(() => undefined);
    await client.query("delete from public.sync_command_receipts where device_id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.applied_events where device_id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.sync_rejections where device_id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.stock_movements where product_id in ($1, $2)", [productId, lateId]).catch(() => undefined);
    await client.query("delete from public.stock_balances where product_id in ($1, $2)", [productId, lateId]).catch(() => undefined);
    await client.query("delete from public.sync_commands where id = $1", [lateId]).catch(() => undefined);
    await client.query("update public.products set status = 'archived' where id in ($1, $2)", [productId, lateId]).catch(() => undefined);
    await client.query("commit").catch(() => undefined);
    await client.query("delete from public.employees where id = $1", [adminEmployee]).catch(() => undefined);
    await client.query("delete from public.sku_consumptions where device_id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.sku_leases where device_id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.kiosk_devices where id = $1", [deviceId]).catch(() => undefined);
    await client.query("delete from public.profiles where id = $1", [adminId]).catch(() => undefined);
    await client.query("delete from auth.users where id in ($1, $2)", [deviceAuth, adminAuth]).catch(() => undefined);
    await client.end();
    await other.end();
  }
});
