import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { hashPassword, storeCredential } from "../auth.js";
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

test("two kiosk processes isolate a targeted command and an unrelated revocation", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b11-a-"));
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b11-b-"));
  const firstCredential = path.join(os.tmpdir(), `sylvia-b11-a-${crypto.randomUUID()}.json`);
  const secondCredential = path.join(os.tmpdir(), `sylvia-b11-b-${crypto.randomUUID()}.json`);
  const firstPort = 3191;
  const secondPort = 3192;
  let firstChild: ChildProcess | null = null;
  let secondChild: ChildProcess | null = null;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  try {
    const firstAuth = await createUser(env, `b11-a-${crypto.randomUUID()}@example.test`, password);
    const secondAuth = await createUser(env, `b11-b-${crypto.randomUUID()}@example.test`, password);
    const adminAuth = await createUser(env, `b11-admin-${crypto.randomUUID()}@example.test`, password);
    const insertDevice = async (authId: string, label: string) => {
      const response = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
        method: "POST",
        headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
        body: JSON.stringify({ auth_user_id: authId, label, device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
      });
      const body = await response.json() as Array<{ id: string }>;
      assert.ok(body[0]?.id);
      return body[0].id;
    };
    const firstDevice = await insertDevice(firstAuth, "Batch 1.1 process A");
    const secondDevice = await insertDevice(secondAuth, "Batch 1.1 process B");
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Batch 1.1 process admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, selling_price_centavos, record_version) select $1, 'Batch 1.1 process crackers', 'active', 'piece', id, true, 1000, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    const firstEmail = (await client.query("select email from auth.users where id = $1", [firstAuth])).rows[0].email as string;
    const secondEmail = (await client.query("select email from auth.users where id = $1", [secondAuth])).rows[0].email as string;
    fs.writeFileSync(firstCredential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: firstEmail, password, deviceId: firstDevice }));
    fs.writeFileSync(secondCredential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: secondEmail, password, deviceId: secondDevice }));
    firstChild = startKiosk(firstDir, firstCredential, firstPort);
    secondChild = startKiosk(secondDir, secondCredential, secondPort);
    await ready(firstPort);
    await ready(secondPort);
    await waitFor(() => {
      const first = openDb(firstDir);
      const second = openDb(secondDir);
      const found = Boolean(first.prepare("select id from products where id = ?").get(productId) && second.prepare("select id from products where id = ?").get(productId));
      first.close();
      second.close();
      return found;
    });
    const provision = (dir: string) => {
      const db = openDb(dir);
      const verifier = hashPassword("correct-horse");
      storeCredential(db, profileId, verifier.salt, verifier.hash);
      db.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
      db.close();
    };
    provision(firstDir);
    provision(secondDir);
    const firstCookie = await signIn(firstPort, `person-${profileId}`);
    const secondCookie = await signIn(secondPort, `person-${profileId}`);
    const targetedId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    await client.query("insert into public.adjustment_requests (id, product_id, quantity_delta, note, status) values ($1, $2, -1, 'Targeted process request', 'waiting')", [requestId, productId]);
    await client.query(
      `insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
       values ($1, (select next_cursor from public.sync_command_counter), 'adjustment_request', $2::jsonb, 1, $3)`,
      [targetedId, JSON.stringify({ request_id: requestId, product_id: productId, quantity_delta: -1, note: "Targeted process request" }), firstDevice],
    );
    await client.query("update public.sync_command_counter set next_cursor = next_cursor + 1 where id = 1");
    const posTaskId = crypto.randomUUID();
    const broadcast = await client.query("select app_private.enqueue_command('price_change', $1::jsonb, 1, 2) as id", [JSON.stringify({
      product_id: productId, base_version: 1, record_version: 2, old_centavos: 1000, new_centavos: 1600, pos_task_id: posTaskId,
    })]);
    const broadcastId = broadcast.rows[0].id as string;
    await sync(firstPort, firstCookie);
    await sync(secondPort, secondCookie);
    await waitFor(() => {
      const first = openDb(firstDir);
      const second = openDb(secondDir);
      const applied = Boolean(first.prepare("select 1 from inbox where id = ?").get(targetedId))
        && (first.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos === 1600
        && (second.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos === 1600;
      first.close();
      second.close();
      return applied;
    });
    const firstAfter = openDb(firstDir);
    const secondAfter = openDb(secondDir);
    assert.equal((firstAfter.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 1);
    assert.equal((secondAfter.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 0);
    assert.equal(firstAfter.prepare("select 1 from inbox where id = ?").get(targetedId) !== undefined, true);
    assert.equal(secondAfter.prepare("select 1 from inbox where id = ?").get(targetedId), undefined);
    assert.equal((firstAfter.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
    assert.equal((secondAfter.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
    firstAfter.close();
    secondAfter.close();
    const firstReceipt = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [firstDevice, targetedId]);
    const secondReceipt = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [secondDevice, targetedId]);
    const firstBroadcast = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [firstDevice, broadcastId]);
    const secondBroadcast = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [secondDevice, broadcastId]);
    assert.equal(firstReceipt.rowCount, 1);
    assert.equal(secondReceipt.rowCount, 0);
    assert.equal(firstBroadcast.rowCount, 1);
    assert.equal(secondBroadcast.rowCount, 1);
    await stopKiosk(firstChild);
    await stopKiosk(secondChild);
    firstChild = startKiosk(firstDir, firstCredential, firstPort);
    secondChild = startKiosk(secondDir, secondCredential, secondPort);
    await ready(firstPort);
    await ready(secondPort);
    const firstRestartCookie = await signIn(firstPort, `person-${profileId}`);
    const secondRestartCookie = await signIn(secondPort, `person-${profileId}`);
    await sync(firstPort, firstRestartCookie);
    await sync(secondPort, secondRestartCookie);
    const firstRestart = openDb(firstDir);
    const secondRestart = openDb(secondDir);
    assert.equal((firstRestart.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 1);
    assert.equal((secondRestart.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 0);
    firstRestart.close();
    secondRestart.close();
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const revoked = await client.query("select public.admin_revoke_device($1) as result", [firstDevice]);
    assert.equal((revoked.rows[0].result as { ok?: boolean }).ok, true);
    await client.query("reset role");
    const laterTaskId = crypto.randomUUID();
    const later = await client.query("select app_private.enqueue_command('price_change', $1::jsonb, 2, 2) as id", [JSON.stringify({
      product_id: productId, base_version: 2, record_version: 3, old_centavos: 1600, new_centavos: 1800, pos_task_id: laterTaskId,
    })]);
    const laterId = later.rows[0].id as string;
    await sync(firstPort, firstRestartCookie);
    await sync(secondPort, secondRestartCookie);
    await waitFor(() => {
      const first = openDb(firstDir);
      const second = openDb(secondDir);
      const done = (first.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked === 1
        && (second.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked === 0
        && (second.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos === 1800;
      first.close();
      second.close();
      return done;
    });
    const firstLater = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [firstDevice, laterId]);
    const secondLater = await client.query("select 1 from public.sync_command_receipts where device_id = $1 and command_id = $2", [secondDevice, laterId]);
    assert.equal(firstLater.rowCount, 0);
    assert.equal(secondLater.rowCount, 1);
    const firstRevoked = openDb(firstDir);
    assert.equal((firstRevoked.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1600);
    firstRevoked.close();
  } finally {
    await stopKiosk(firstChild);
    await stopKiosk(secondChild);
    fs.rmSync(firstDir, { recursive: true, force: true });
    fs.rmSync(secondDir, { recursive: true, force: true });
    fs.rmSync(firstCredential, { force: true });
    fs.rmSync(secondCredential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});
