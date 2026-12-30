import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { authenticateTestSession } from "./session-fixture.js";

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

function startKiosk(dir: string, credential: string, port: number): ChildProcess {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: { ...process.env, SYLVIA_DATA_DIR: dir, SYLVIA_KIOSK_PORT: String(port), SYLVIA_DEVICE_CREDENTIAL: credential, SYLVIA_KIOSK_RUNTIME: "test" },
    stdio: "ignore",
  });
}

async function stopKiosk(child: ChildProcess | null): Promise<void> {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function ready(port: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      if ((await health.json() as { ready?: boolean }).ready) return;
    } catch { /* still opening */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The kiosk process on port ${port} did not become ready.`);
}

function openDb(dir: string): InstanceType<typeof Database> {
  return new Database(path.join(dir, "sylvia.sqlite"));
}

async function waitFor(read: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The expected kiosk record did not appear.");
}

function headers(port: number, cookie = ""): Record<string, string> {
  return { origin: `http://127.0.0.1:${port}`, "x-sylvia-request": "1", "content-type": "application/json", ...(cookie ? { cookie: `sylvia_session=${cookie}` } : {}) };
}

async function signIn(port: number, loginName: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/session/sign-in`, { method: "POST", headers: headers(port), body: JSON.stringify({ loginName, password: "correct-horse" }) });
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie().join("; ") : response.headers.get("set-cookie") ?? "";
  const match = /sylvia_session=([^;]+)/.exec(raw);
  if (!response.ok || !match?.[1]) throw new Error(`Sign-in failed (${response.status}).`);
  return match[1];
}

async function sync(port: number, cookie: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/sync`, { method: "POST", headers: headers(port, cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
  assert.equal(response.status, 200);
}

test("generation recovery keeps historical sequences and accepts the first new-generation event", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m47-"));
  const credential = path.join(os.tmpdir(), `sylvia-m47-${crypto.randomUUID()}.json`);
  const port = 3195;
  let child: ChildProcess | null = null;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  try {
    const deviceAuth = await createUser(env, `m47-device-${crypto.randomUUID()}@example.test`, password);
    const adminAuth = await createUser(env, `m47-admin-${crypto.randomUUID()}@example.test`, password);
    const inserted = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "M4.7 process kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await inserted.json()) as Array<{ id: string }>)[0]?.id;
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "M4.7 process admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, record_version) select $1, 'M4.7 process crackers', 'active', 'piece', id, true, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    const email = (await client.query("select email from auth.users where id = $1", [deviceAuth])).rows[0].email as string;
    fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email, password, deviceId }));
    child = startKiosk(dir, credential, port);
    await ready(port);
    await waitFor(() => {
      const db = openDb(dir);
      const found = Boolean(db.prepare("select id from products where id = ?").get(productId));
      db.close();
      return found;
    });
    const boot = openDb(dir);
    const verifier = hashPassword("correct-horse");
    storeCredential(boot, profileId, verifier.salt, verifier.hash);
    boot.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    boot.close();
    const cookie = await signIn(port, `person-${profileId}`);
    const firstReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Before recovery" }),
    });
    assert.equal(firstReceipt.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt' order by device_seq limit 1").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    const pendingReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Unsynced before recovery" }),
    });
    assert.equal(pendingReceipt.status, 200);
    const before = openDb(dir);
    const historical = before.prepare("select event_id, device_seq, generation, status, payload, payload_hash from outbox order by device_seq").all() as Array<{ event_id: string; device_seq: number; generation: number; status: string; payload: string; payload_hash: string | null }>;
    assert.equal(historical.length, 2);
    assert.equal(historical[0]?.generation, 1);
    assert.equal(historical[1]?.status, "pending");
    const databaseId = (before.prepare("select database_id from device_state where id = 1").get() as { database_id: string }).database_id;
    before.close();
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const operationId = crypto.randomUUID();
    const issued = await client.query(
      "select public.admin_issue_generation($1, 1, 'Recover the process kiosk', $2, false) as result",
      [deviceId, operationId],
    );
    assert.equal((issued.rows[0].result as { ok?: boolean; generation?: number }).ok, true);
    assert.equal((issued.rows[0].result as { generation?: number }).generation, 2);
    const duplicate = await client.query(
      "select public.admin_issue_generation($1, 1, 'Recover the process kiosk', $2, false) as result",
      [deviceId, operationId],
    );
    assert.equal((duplicate.rows[0].result as { duplicate?: boolean; generation?: number }).duplicate, true);
    assert.equal((duplicate.rows[0].result as { generation?: number }).generation, 2);
    await client.query("reset role");
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    assert.equal((recovered.prepare("select generation, last_allocated_seq, acknowledged_seq from device_state where id = 1").get() as { generation: number; last_allocated_seq: number; acknowledged_seq: number }).generation, 2);
    assert.equal((recovered.prepare("select last_allocated_seq from device_state where id = 1").get() as { last_allocated_seq: number }).last_allocated_seq, 0);
    assert.equal((recovered.prepare("select status from outbox where event_id = ?").get(historical[0]!.event_id) as { status: string }).status, "synced");
    assert.equal((recovered.prepare("select status, generation, device_seq, payload from outbox where event_id = ?").get(historical[1]!.event_id) as { status: string; generation: number; device_seq: number; payload: string }).status, "quarantined");
    assert.equal((recovered.prepare("select payload from outbox where event_id = ?").get(historical[1]!.event_id) as { payload: string }).payload, historical[1]!.payload);
    const recoveredLocal = recovered.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    const recoveredBatches = (recovered.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
    recovered.close();
    const recoveredCloud = await client.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [productId]);
    const recoveredCloudBatches = await client.query("select coalesce(sum(quantity), 0)::int as quantity from public.stock_batches where product_id = $1", [productId]);
    assert.equal(recoveredLocal.quantity, 5);
    assert.equal(Number(recoveredCloud.rows[0].quantity), 5);
    assert.equal(recoveredLocal.inventory_revision, Number(recoveredCloud.rows[0].inventory_revision));
    assert.equal(recoveredBatches, recoveredCloudBatches.rows[0].quantity);
    const nextReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "After recovery" }),
    });
    assert.equal(nextReceipt.status, 200);
    const allocated = openDb(dir);
    const fresh = allocated.prepare("select device_seq, generation, status from outbox where generation = 2").get() as { device_seq: number; generation: number; status: string };
    assert.equal(fresh.device_seq, 1);
    allocated.close();
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where generation = 2").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    await stopKiosk(child);
    child = startKiosk(dir, credential, port);
    await ready(port);
    const restartedCookie = await signIn(port, `person-${profileId}`);
    await sync(port, restartedCookie);
    const restarted = openDb(dir);
    assert.equal((restarted.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation, 2);
    assert.equal((restarted.prepare("select count(*) as n from outbox where generation = 1").get() as { n: number }).n, 2);
    assert.equal((restarted.prepare("select status from outbox where generation = 2").get() as { status: string }).status, "synced");
    restarted.close();
    const cloud = await client.query("select generation, last_applied_seq, database_id from public.kiosk_devices where id = $1", [deviceId]);
    assert.equal(cloud.rows[0].generation, 2);
    assert.equal(Number(cloud.rows[0].last_applied_seq), 1);
    assert.equal(cloud.rows[0].database_id, databaseId);
    const oldApplied = await client.query("select count(*)::int as n from public.applied_events where device_id = $1 and generation = 1", [deviceId]);
    assert.equal(oldApplied.rows[0].n, 1);
    const agreed = await client.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [productId]);
    const localAgreed = openDb(dir);
    const localBalance = localAgreed.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    localAgreed.close();
    assert.equal(localBalance.quantity, 6);
    assert.equal(Number(agreed.rows[0].quantity), 6);
    assert.equal(localBalance.inventory_revision, Number(agreed.rows[0].inventory_revision));
    const recoveries = await client.query("select count(*)::int as n from public.generation_recoveries where device_id = $1", [deviceId]);
    assert.equal(recoveries.rows[0].n, 1);
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("interrupted recovery restarts without a second generation increment", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m47-interrupt-"));
  const credential = path.join(os.tmpdir(), `sylvia-m47-interrupt-${crypto.randomUUID()}.json`);
  const port = 3196;
  let child: ChildProcess | null = null;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  try {
    const deviceAuth = await createUser(env, `m47-int-device-${crypto.randomUUID()}@example.test`, password);
    const adminAuth = await createUser(env, `m47-int-admin-${crypto.randomUUID()}@example.test`, password);
    const inserted = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "M4.7 interrupt kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await inserted.json()) as Array<{ id: string }>)[0]?.id;
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "M4.7 interrupt admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, record_version) select $1, 'M4.7 interrupt crackers', 'active', 'piece', id, true, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    const email = (await client.query("select email from auth.users where id = $1", [deviceAuth])).rows[0].email as string;
    fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email, password, deviceId }));
    child = startKiosk(dir, credential, port);
    await ready(port);
    await waitFor(() => {
      const db = openDb(dir);
      const found = Boolean(db.prepare("select id from products where id = ?").get(productId));
      db.close();
      return found;
    });
    const boot = openDb(dir);
    const verifier = hashPassword("correct-horse");
    storeCredential(boot, profileId, verifier.salt, verifier.hash);
    boot.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    boot.close();
    const cookie = await signIn(port, `person-${profileId}`);
    const firstReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Before interrupt" }),
    });
    assert.equal(firstReceipt.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    await stopKiosk(child);
    child = null;
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const operationId = crypto.randomUUID();
    const issued = await client.query(
      "select public.admin_issue_generation($1, 1, 'Recover the interrupted kiosk', $2, false) as result",
      [deviceId, operationId],
    );
    assert.equal((issued.rows[0].result as { ok?: boolean; generation?: number }).ok, true);
    const duplicate = await client.query(
      "select public.admin_issue_generation($1, 1, 'Recover the interrupted kiosk', $2, false) as result",
      [deviceId, operationId],
    );
    assert.equal((duplicate.rows[0].result as { duplicate?: boolean; generation?: number }).duplicate, true);
    assert.equal((duplicate.rows[0].result as { generation?: number }).generation, 2);
    await client.query("reset role");
    child = startKiosk(dir, credential, port);
    await ready(port);
    const restartedCookie = await signIn(port, `person-${profileId}`);
    await sync(port, restartedCookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    await stopKiosk(child);
    child = startKiosk(dir, credential, port);
    await ready(port);
    const againCookie = await signIn(port, `person-${profileId}`);
    await sync(port, againCookie);
    const restarted = openDb(dir);
    assert.equal((restarted.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation, 2);
    restarted.close();
    const cloud = await client.query("select generation, last_applied_seq from public.kiosk_devices where id = $1", [deviceId]);
    assert.equal(cloud.rows[0].generation, 2);
    assert.equal(Number(cloud.rows[0].last_applied_seq), 0);
    const recoveries = await client.query("select count(*)::int as n from public.generation_recoveries where device_id = $1", [deviceId]);
    assert.equal(recoveries.rows[0].n, 1);
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("a replacement database cannot adopt the issued generation", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m47-bound-"));
  const replacementDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m47-replace-"));
  const credential = path.join(os.tmpdir(), `sylvia-m47-replace-${crypto.randomUUID()}.json`);
  const port = 3197;
  const replacementPort = 3198;
  let child: ChildProcess | null = null;
  let replacement: ChildProcess | null = null;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  try {
    const deviceAuth = await createUser(env, `m47-rep-device-${crypto.randomUUID()}@example.test`, password);
    const adminAuth = await createUser(env, `m47-rep-admin-${crypto.randomUUID()}@example.test`, password);
    const inserted = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "M4.7 replacement kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await inserted.json()) as Array<{ id: string }>)[0]?.id;
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "M4.7 replacement admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, record_version) select $1, 'M4.7 replacement crackers', 'active', 'piece', id, true, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    const email = (await client.query("select email from auth.users where id = $1", [deviceAuth])).rows[0].email as string;
    fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email, password, deviceId }));
    child = startKiosk(dir, credential, port);
    await ready(port);
    await waitFor(() => {
      const db = openDb(dir);
      const found = Boolean(db.prepare("select id from products where id = ?").get(productId));
      db.close();
      return found;
    });
    const boot = openDb(dir);
    const verifier = hashPassword("correct-horse");
    storeCredential(boot, profileId, verifier.salt, verifier.hash);
    boot.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    const databaseId = (boot.prepare("select database_id from device_state where id = 1").get() as { database_id: string }).database_id;
    boot.close();
    const cookie = await signIn(port, `person-${profileId}`);
    const firstReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Bound database receipt" }),
    });
    assert.equal(firstReceipt.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const issued = await client.query(
      "select public.admin_issue_generation($1, 1, 'Recover the bound kiosk', $2, false) as result",
      [deviceId, crypto.randomUUID()],
    );
    assert.equal((issued.rows[0].result as { ok?: boolean }).ok, true);
    await client.query("reset role");
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    replacement = startKiosk(replacementDir, credential, replacementPort);
    await ready(replacementPort);
    await waitFor(() => {
      const db = openDb(replacementDir);
      const fence = db.prepare("select fence_status, bootstrap_completed from device_state where id = 1").get() as { fence_status: string; bootstrap_completed: number };
      db.close();
      return fence.bootstrap_completed === 1 && fence.fence_status === "hold";
    });
    const replaced = openDb(replacementDir);
    const replacementState = replaced.prepare("select fence_status, sync_error, database_id, generation from device_state where id = 1").get() as { fence_status: string; sync_error: string | null; database_id: string | null; generation: number };
    assert.notEqual(replacementState.database_id, databaseId);
    assert.equal(replacementState.fence_status, "hold");
    replaced.close();
    const bound = openDb(dir);
    assert.equal((bound.prepare("select generation, fence_status from device_state where id = 1").get() as { generation: number; fence_status: string }).generation, 2);
    bound.close();
    const cloud = await client.query("select generation, database_id from public.kiosk_devices where id = $1", [deviceId]);
    assert.equal(cloud.rows[0].generation, 2);
    assert.equal(cloud.rows[0].database_id, databaseId);
  } finally {
    await stopKiosk(child);
    await stopKiosk(replacement);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(replacementDir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("a populated SQLite file upgrades sequence uniqueness without rewriting history", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m47-upgrade-"));
  const live = path.join(process.cwd(), "kiosk", "migrations");
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  fixture.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
  for (const file of fs.readdirSync(live).filter((name) => name.endsWith(".sql") && name < "0014_m47_generation_seq.sql").sort()) {
    fixture.exec(fs.readFileSync(path.join(live, file), "utf8"));
    fixture.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-21T00:00:00.000Z");
  }
  fixture.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('old-1', 'op-1', 1, 'stock_receipt', 2, '{\"generation\":1,\"device_seq\":1}', '2026-12-21T00:00:00.000Z', 'synced')").run();
  fixture.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('old-2', 'op-2', 2, 'stock_receipt', 2, '{\"generation\":1,\"device_seq\":2}', '2026-12-21T00:01:00.000Z', 'voided')").run();
  fixture.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('old-3', 'op-3', 3, 'stock_receipt', 2, '{\"generation\":1,\"device_seq\":3}', '2026-12-21T00:02:00.000Z', 'pending')").run();
  fixture.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('old-4', 'op-4', 4, 'stock_receipt', 2, '{\"generation\":1,\"device_seq\":4}', '2026-12-21T00:03:00.000Z', 'rejected')").run();
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: live });
  const row = upgraded.db.prepare("select generation, device_seq, status, payload from outbox where event_id = 'old-1'").get() as { generation: number; device_seq: number; status: string; payload: string };
  assert.equal(row.generation, 1);
  assert.equal(row.device_seq, 1);
  assert.equal(row.status, "synced");
  assert.equal(row.payload, '{"generation":1,"device_seq":1}');
  assert.equal((upgraded.db.prepare("select status, generation, device_seq, payload from outbox where event_id = 'old-2'").get() as { status: string; generation: number; device_seq: number; payload: string }).status, "voided");
  assert.equal((upgraded.db.prepare("select status, payload from outbox where event_id = 'old-3'").get() as { status: string; payload: string }).payload, '{"generation":1,"device_seq":3}');
  assert.equal((upgraded.db.prepare("select status from outbox where event_id = 'old-4'").get() as { status: string }).status, "rejected");
  upgraded.db.prepare("insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status) values ('new-1', 'op-5', 1, 2, 'stock_receipt', 2, '{\"generation\":2,\"device_seq\":1}', '2026-12-21T01:00:00.000Z', 'pending')").run();
  assert.equal((upgraded.db.prepare("select count(*) as n from outbox where device_seq = 1").get() as { n: number }).n, 2);
  upgraded.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
