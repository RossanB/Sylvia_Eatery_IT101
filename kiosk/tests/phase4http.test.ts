import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { cloudFromCredential } from "../cloud.js";
import { openKiosk } from "../db.js";
import { recordTrustedSync } from "../ledger.js";
import { armSnapshotWindow, clearSnapshotWindow, runSync } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

type Status = { API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string };

function status(): Required<Status> {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as Status;
  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY || !parsed.DB_URL) throw new Error("Local Supabase is not running.");
  if (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost")) throw new Error("Supabase is not local.");
  return parsed as Required<Status>;
}

async function createUser(env: Required<Status>, email: string, password: string): Promise<string> {
  const response = await fetch(`${env.API_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await response.json() as { id?: string };
  if (!response.ok || !body.id) throw new Error(`Auth identity was not created (${response.status}).`);
  return body.id;
}

test("the running kiosk synchronizes through the device HTTP session", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const otherPassword = crypto.randomUUID();
  const deviceEmail = `device-${crypto.randomUUID()}@example.test`;
  const otherEmail = `device-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-${crypto.randomUUID()}@example.test`;
  const productId = crypto.randomUUID();
  const lateId = crypto.randomUUID();
  const committedId = crypto.randomUUID();
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-${crypto.randomUUID()}.json`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-http-"));
  const processDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-http-proc-"));
  const client = new pg.Client({ connectionString: env.DB_URL });
  const other = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  await other.connect();
  let deviceAuth = "";
  let otherAuth = "";
  let adminAuth = "";
  let deviceId = "";
  let otherDeviceId = "";
  let child: ChildProcess | null = null;
  const kiosk = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  try {
    deviceAuth = await createUser(env, deviceEmail, password);
    otherAuth = await createUser(env, otherEmail, otherPassword);
    adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "HTTP kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceBody = await deviceResponse.json() as Array<{ id: string }>;
    deviceId = deviceBody[0]?.id ?? "";
    assert.ok(deviceId);
    const otherDeviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: otherAuth, label: "Other kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    otherDeviceId = ((await otherDeviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "HTTP admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'HTTP crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline) values ($1, null, false)", [productId]);
    await client.query("commit");
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
    const cloud = cloudFromCredential(credentialPath);
    assert.ok(cloud);
    await other.query("begin");
    await other.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Uncommitted crackers', 'active', 'piece', id, true from public.locations where is_default", [lateId]);
    const during = await cloud.snapshot();
    assert.equal(JSON.stringify(during).includes(lateId), false);
    assert.equal(JSON.stringify(during).includes(productId), true);
    await other.query("rollback");
    await other.query("begin");
    await other.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Committed crackers', 'active', 'piece', id, true from public.locations where is_default", [committedId]);
    const beforeCommit = await cloud.snapshot() as { cursor?: number | string };
    assert.equal(JSON.stringify(beforeCommit).includes(committedId), false);
    const snapshotCursor = Number(beforeCommit.cursor ?? 0);
    process.env.SYLVIA_KIOSK_RUNTIME = "test";
    process.env.SYLVIA_SYNC_FAULT = "during-snapshot";
    const window = armSnapshotWindow();
    const bootstrapping = runSync(kiosk.db, cloud, { force: true });
    await window.fetched;
    await other.query("select app_private.enqueue_command('product_upsert', jsonb_build_object('product_id', $1::uuid, 'name', 'Committed crackers', 'status', 'active', 'base_unit', 'piece', 'track_stock', true), null, 2)", [committedId]);
    await other.query("commit");
    const committedCursor = await other.query("select max(cursor)::int as cursor from public.sync_commands");
    window.releaseFetch();
    await window.applied;
    assert.equal((kiosk.db.prepare("select bootstrap_completed from device_state where id = 1").get() as { bootstrap_completed: number }).bootstrap_completed, 1);
    assert.equal(kiosk.db.prepare("select id from products where id = ?").get(committedId), undefined);
    assert.ok(kiosk.db.prepare("select id from products where id = ?").get(productId));
    const storedCursor = Number((kiosk.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor);
    const storedSecurity = Number((kiosk.db.prepare("select security_cursor from device_state where id = 1").get() as { security_cursor: string }).security_cursor);
    assert.equal(storedCursor, snapshotCursor);
    assert.equal(storedSecurity, snapshotCursor);
    assert.ok(Number(committedCursor.rows[0].cursor) > snapshotCursor);
    window.releaseApply();
    delete process.env.SYLVIA_SYNC_FAULT;
    clearSnapshotWindow();
    const bootstrapped = await bootstrapping;
    assert.equal(bootstrapped, "ok");
    assert.equal((kiosk.db.prepare("select name from products where id = ?").get(committedId) as { name: string }).name, "Committed crackers");
    assert.equal((kiosk.db.prepare("select count(*) as n from products where id = ?").get(committedId) as { n: number }).n, 1);
    const delivered = await other.query("select id from public.sync_commands where command_type = 'product_upsert' and payload->>'product_id' = $1", [committedId]);
    assert.equal(delivered.rows.length, 1);
    assert.ok(kiosk.db.prepare("select 1 from inbox where id = ?").get(delivered.rows[0].id));
    const inboxBefore = (kiosk.db.prepare("select count(*) as n from inbox").get() as { n: number }).n;
    const repeated = await runSync(kiosk.db, cloud, { force: true });
    assert.equal(repeated, "ok");
    assert.equal((kiosk.db.prepare("select count(*) as n from products where id = ?").get(committedId) as { n: number }).n, 1);
    assert.equal((kiosk.db.prepare("select count(*) as n from inbox").get() as { n: number }).n, inboxBefore);
    assert.equal(kiosk.db.prepare("select range_start from sku_lease where range_start = 1 and range_end = 99999").get(), undefined);
    const firstLease = await cloud.lease();
    const otherCredential = path.join(os.tmpdir(), `sylvia-device-${crypto.randomUUID()}.json`);
    fs.writeFileSync(otherCredential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: otherEmail, password: otherPassword, deviceId: otherDeviceId }));
    const otherCloud = cloudFromCredential(otherCredential);
    const secondLease = await otherCloud?.lease();
    assert.ok(firstLease && secondLease);
    assert.notEqual(firstLease.range_start, secondLease.range_start);
    fs.rmSync(otherCredential, { force: true });
    const linked = kiosk.db.prepare("select id from identities where id = ?").get(profileId) as { id: string } | undefined;
    assert.equal(linked?.id, profileId);
    kiosk.db.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    await fetch(`${env.API_URL}/auth/v1/admin/users/${adminAuth}`, {
      method: "PUT",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ password: crypto.randomUUID() }),
    });
    await runSync(kiosk.db, cloud, { force: true });
    assert.equal(kiosk.db.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId), undefined);
    kiosk.db.prepare("update identities set credential_epoch = 2, active = 1 where id = ?").run(profileId);
    kiosk.db.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 2, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    await client.query("select app_private.enqueue_command('credential_epoch_changed', $1::jsonb, null, 1)", [JSON.stringify({ profile_id: profileId, credential_epoch: 3 })]);
    assert.ok(kiosk.db.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId));
    await runSync(kiosk.db, cloud, { force: true });
    assert.equal(kiosk.db.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId), undefined);
    kiosk.db.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 3, '2020-01-01T00:00:00.000Z', 0)").run(profileId);
    await runSync(kiosk.db, cloud, { force: true });
    assert.equal((kiosk.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(profileId) as { verifier_expires_at: string }).verifier_expires_at, "2020-01-01T00:00:00.000Z");
    kiosk.db.prepare("update offline_verifiers set verifier_expires_at = ? where identity_id = ?").run(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(), profileId);
    kiosk.db.prepare("update identities set active = 1 where id = ?").run(profileId);
    const priceBefore = (kiosk.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos;
    await client.query("select app_private.enqueue_command('price_change', $1::jsonb, 99, 2)", [JSON.stringify({ product_id: productId, new_centavos: 2222, base_version: 99 })]);
    await client.query("select app_private.enqueue_command('employee_upsert', $1::jsonb, null, 2)", [JSON.stringify({ profile_id: profileId, employee_id: employeeId, display_name: "HTTP admin", role: "admin", disabled: true, credential_epoch: 3 })]);
    await runSync(kiosk.db, cloud, { force: true });
    assert.equal(kiosk.db.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId), undefined);
    assert.equal((kiosk.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos, priceBefore);
    assert.ok(kiosk.db.prepare("select 1 from sync_conflicts where status = 'open'").get());
    recordTrustedSync(kiosk.db, "2026-12-17T03:00:00.000Z");
    child = spawn(process.execPath, ["kiosk/dist/main.js"], {
      env: { ...process.env, SYLVIA_DATA_DIR: processDir, SYLVIA_KIOSK_PORT: "3099", SYLVIA_DEVICE_CREDENTIAL: credentialPath, SYLVIA_KIOSK_RUNTIME: "test" },
      stdio: "ignore",
    });
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const health = await fetch("http://127.0.0.1:3099/api/health");
        ready = Boolean((await health.json() as { ready?: boolean }).ready);
        if (ready) break;
      } catch { /* The process is still opening the database. */ }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(ready, true);
    let installed = false;
    for (let attempt = 0; attempt < 40 && !installed; attempt += 1) {
      const probe = new Database(path.join(processDir, "sylvia.sqlite"));
      installed = Boolean(probe.prepare("select id from products where id = ?").get(productId));
      probe.close();
      if (!installed) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(installed, true);
    child.kill();
    child = null;
  } finally {
    if (child) child.kill();
    kiosk.close();
    fs.rmSync(credentialPath, { force: true });
    await client.query("begin").catch(() => undefined);
    await client.query("select set_config('app.stock_write', 'on', true)").catch(() => undefined);
    await client.query("delete from public.stock_balances where product_id = $1", [productId]).catch(() => undefined);
    await client.query("update public.products set status = 'archived' where id = any($1::uuid[])", [[productId, committedId]]).catch(() => undefined);
    await client.query("commit").catch(() => undefined);
    if (deviceId) {
      await client.query("delete from public.sku_consumptions where device_id in ($1, $2)", [deviceId, otherDeviceId]).catch(() => undefined);
      await client.query("delete from public.sku_leases where device_id in ($1, $2)", [deviceId, otherDeviceId]).catch(() => undefined);
      await client.query("delete from public.sync_command_receipts where device_id in ($1, $2)", [deviceId, otherDeviceId]).catch(() => undefined);
    }
    await client.query("delete from public.employees where id = $1", [employeeId]).catch(() => undefined);
    await client.query("delete from public.profiles where id = $1", [profileId]).catch(() => undefined);
    if (deviceId) await client.query("delete from public.kiosk_devices where id in ($1, $2)", [deviceId, otherDeviceId]).catch(() => undefined);
    for (const id of [deviceAuth, otherAuth, adminAuth]) {
      if (!id) continue;
      await fetch(`${env.API_URL}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}` } }).catch(() => undefined);
    }
    await client.query("rollback").catch(() => undefined);
    await other.query("rollback").catch(() => undefined);
    await client.end();
    await other.end();
  }
});
