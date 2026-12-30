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
type Balance = { quantity: number; inventory_revision: number };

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

function startKiosk(dir: string, credential: string, port: number, fault = ""): ChildProcess {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: { ...process.env, SYLVIA_DATA_DIR: dir, SYLVIA_KIOSK_PORT: String(port), SYLVIA_DEVICE_CREDENTIAL: credential, SYLVIA_KIOSK_RUNTIME: "test", SYLVIA_SYNC_FAULT: fault },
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

function localBalance(dir: string, productId: string): Balance & { batches: number } {
  const db = openDb(dir);
  const balance = db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as Balance;
  const batches = (db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
  db.close();
  return { ...balance, batches };
}

async function cloudBalance(client: InstanceType<typeof pg.Client>, productId: string): Promise<Balance & { batches: number }> {
  const balance = await client.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [productId]);
  const batches = await client.query("select coalesce(sum(quantity), 0)::int as quantity from public.stock_batches where product_id = $1", [productId]);
  return { quantity: Number(balance.rows[0].quantity), inventory_revision: Number(balance.rows[0].inventory_revision), batches: Number(batches.rows[0].quantity) };
}

async function provision(env: Required<Status>, client: InstanceType<typeof pg.Client>, label: string, products: Array<{ id: string; name: string; quantity: number }>) {
  const password = crypto.randomUUID();
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const deviceAuth = await createUser(env, `${slug}-device-${crypto.randomUUID()}@example.test`, password);
  const adminAuth = await createUser(env, `${slug}-admin-${crypto.randomUUID()}@example.test`, password);
  const inserted = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
    body: JSON.stringify({ auth_user_id: deviceAuth, label, device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
  });
  const deviceId = ((await inserted.json()) as Array<{ id: string }>)[0]?.id;
  assert.ok(deviceId);
  await fetch(`${env.API_URL}/rest/v1/profiles`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: `${label} admin`, credential_epoch: 1 }),
  });
  await fetch(`${env.API_URL}/rest/v1/employees`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ id: employeeId, profile_id: profileId }),
  });
  await client.query("begin");
  await client.query("select set_config('app.stock_write', 'on', true)");
  for (const product of products) {
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, record_version) select $1, $2, 'active', 'piece', id, true, 1 from public.locations where is_default", [product.id, product.name]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, $2, true, 1)", [product.id, product.quantity]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, $3)", [crypto.randomUUID(), product.id, product.quantity]);
  }
  await client.query("commit");
  const email = (await client.query("select email from auth.users where id = $1", [deviceAuth])).rows[0].email as string;
  return { password, profileId, employeeId, deviceId, adminAuth, email };
}

async function bootKiosk(dir: string, credential: string, env: Required<Status>, identity: { email: string; password: string; deviceId: string; profileId: string }, port: number, productId: string, fault = "") {
  fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: identity.email, password: identity.password, deviceId: identity.deviceId }));
  const child = startKiosk(dir, credential, port, fault);
  await ready(port);
  await waitFor(() => {
    const db = openDb(dir);
    const found = Boolean(db.prepare("select id from products where id = ?").get(productId));
    db.close();
    return found;
  });
  const boot = openDb(dir);
  const verifier = hashPassword("correct-horse");
  storeCredential(boot, identity.profileId, verifier.salt, verifier.hash);
  boot.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(identity.profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
  boot.close();
  return child;
}

async function issueGeneration(client: InstanceType<typeof pg.Client>, adminAuth: string, deviceId: string): Promise<void> {
  await authenticateTestSession(client, adminAuth);
  await client.query("set role authenticated");
  const issued = await client.query(
    "select public.admin_issue_generation($1, 1, 'Recover the Batch 2.1 kiosk', $2, true) as result",
    [deviceId, crypto.randomUUID()],
  );
  assert.equal((issued.rows[0].result as { ok?: boolean; generation?: number }).ok, true);
  assert.equal((issued.rows[0].result as { generation?: number }).generation, 2);
  await client.query("reset role");
}

test("generation recovery restores local and cloud stock agreement", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-${crypto.randomUUID()}.json`);
  const port = 3201;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 recovery", [{ id: productId, name: "Batch 2.1 crackers", quantity: 4 }]);
    const startCloud = await cloudBalance(client, productId);
    assert.equal(startCloud.quantity, 4);
    assert.equal(startCloud.inventory_revision, 1);
    child = await bootKiosk(dir, credential, env, identity, port, productId);
    const startLocal = localBalance(dir, productId);
    assert.equal(startLocal.quantity, 4);
    assert.equal(startLocal.inventory_revision, 1);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    const firstReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Synced before recovery" }),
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
    assert.equal(localBalance(dir, productId).quantity, 6);
    const pending = openDb(dir);
    const pendingEvent = pending.prepare("select event_id, payload, payload_hash, generation, device_seq from outbox where status = 'pending'").get() as { event_id: string; payload: string; payload_hash: string | null; generation: number; device_seq: number };
    pending.close();
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    const recoveredEvent = recovered.prepare("select status, generation, device_seq, payload, payload_hash from outbox where event_id = ?").get(pendingEvent.event_id) as { status: string; generation: number; device_seq: number; payload: string; payload_hash: string | null };
    assert.equal(recoveredEvent.status, "quarantined");
    assert.equal(recoveredEvent.generation, pendingEvent.generation);
    assert.equal(recoveredEvent.device_seq, pendingEvent.device_seq);
    assert.equal(recoveredEvent.payload, pendingEvent.payload);
    assert.equal((recovered.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, 0);
    recovered.close();
    const recoveredLocal = localBalance(dir, productId);
    const recoveredCloud = await cloudBalance(client, productId);
    assert.equal(recoveredLocal.quantity, 5);
    assert.equal(recoveredCloud.quantity, 5);
    assert.equal(recoveredLocal.inventory_revision, recoveredCloud.inventory_revision);
    assert.equal(recoveredLocal.batches, recoveredCloud.batches);
    const tokenResponse = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, "content-type": "application/json" },
      body: JSON.stringify({ email: identity.email, password: identity.password }),
    });
    const deviceToken = ((await tokenResponse.json()) as { access_token?: string }).access_token ?? "";
    const stalePush = await fetch(`${env.API_URL}/rest/v1/rpc/sync_push`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ p_events: [JSON.parse(pendingEvent.payload)] }),
    });
    const staleText = await stalePush.text();
    assert.equal(stalePush.status >= 400 || /stale_generation/.test(staleText), true);
    const afterOldAck = await client.query("select generation, last_applied_seq from public.kiosk_devices where id = $1", [identity.deviceId]);
    assert.equal(afterOldAck.rows[0].generation, 2);
    assert.equal(Number(afterOldAck.rows[0].last_applied_seq), 0);
    const nextReceipt = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "After recovery" }),
    });
    assert.equal(nextReceipt.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where generation = 2").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    const afterMutationLocal = localBalance(dir, productId);
    const afterMutationCloud = await cloudBalance(client, productId);
    assert.equal(afterMutationLocal.quantity, 6);
    assert.equal(afterMutationCloud.quantity, 6);
    assert.equal(afterMutationLocal.inventory_revision, afterMutationCloud.inventory_revision);
    const counted = await fetch(`http://127.0.0.1:${port}/api/stock/count`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), submissionId: crypto.randomUUID(), productId, counted: 6 }),
    });
    assert.equal(counted.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_count_adjustment' and generation = 2").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    const afterCountLocal = localBalance(dir, productId);
    const afterCountCloud = await cloudBalance(client, productId);
    assert.equal(afterCountLocal.quantity, 6);
    assert.equal(afterCountCloud.quantity, 6);
    await stopKiosk(child);
    child = startKiosk(dir, credential, port);
    await ready(port);
    const restartedCookie = await signIn(port, `person-${identity.profileId}`);
    await sync(port, restartedCookie);
    await sync(port, restartedCookie);
    const restartedLocal = localBalance(dir, productId);
    const restartedCloud = await cloudBalance(client, productId);
    assert.equal(restartedLocal.quantity, 6);
    assert.equal(restartedCloud.quantity, 6);
    assert.equal(restartedLocal.inventory_revision, restartedCloud.inventory_revision);
    const reversals = openDb(dir);
    assert.equal((reversals.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 1);
    reversals.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("interrupted recovery leaves stock unchanged until the retry finishes", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-interrupt-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-interrupt-${crypto.randomUUID()}.json`);
  const port = 3202;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 interrupt", [{ id: productId, name: "Batch 2.1 interrupt crackers", quantity: 4 }]);
    child = await bootKiosk(dir, credential, env, identity, port, productId);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Synced before interrupt" }),
    })).status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Unsynced before interrupt" }),
    })).status, 200);
    assert.equal(localBalance(dir, productId).quantity, 6);
    await stopKiosk(child);
    child = startKiosk(dir, credential, port, "recovery-before-commit");
    await ready(port);
    const faultCookie = await signIn(port, `person-${identity.profileId}`);
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    const interrupted = fetch(`http://127.0.0.1:${port}/api/sync`, { method: "POST", headers: headers(port, faultCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) }).catch(() => undefined);
    await new Promise((resolve) => child?.once("exit", resolve));
    await interrupted;
    child = null;
    const midway = openDb(dir);
    assert.equal((midway.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation, 1);
    midway.close();
    assert.equal(localBalance(dir, productId).quantity, 6);
    child = startKiosk(dir, credential, port);
    await ready(port);
    const retryCookie = await signIn(port, `person-${identity.profileId}`);
    await sync(port, retryCookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recoveredLocal = localBalance(dir, productId);
    const recoveredCloud = await cloudBalance(client, productId);
    assert.equal(recoveredLocal.quantity, 5);
    assert.equal(recoveredCloud.quantity, 5);
    assert.equal(recoveredLocal.inventory_revision, recoveredCloud.inventory_revision);
    const reversals = openDb(dir);
    assert.equal((reversals.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 1);
    reversals.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("a lost acknowledgement keeps a cloud-committed receipt after generation recovery", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-lost-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-lost-${crypto.randomUUID()}.json`);
  const port = 3203;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 lost ack", [{ id: productId, name: "Batch 2.1 lost crackers", quantity: 4 }]);
    child = await bootKiosk(dir, credential, env, identity, port, productId);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Synced before lost ack" }),
    })).status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    await stopKiosk(child);
    child = startKiosk(dir, credential, port, "push-before-local-ack");
    await ready(port);
    const faultCookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, faultCookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Lost acknowledgement" }),
    })).status, 200);
    const lost = fetch(`http://127.0.0.1:${port}/api/sync`, { method: "POST", headers: headers(port, faultCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) }).catch(() => undefined);
    await new Promise((resolve) => child?.once("exit", resolve));
    await lost;
    child = null;
    const pendingDb = openDb(dir);
    const pending = pendingDb.prepare("select event_id, status from outbox where status = 'pending'").get() as { event_id: string; status: string };
    pendingDb.close();
    assert.equal(pending.status, "pending");
    const committed = await client.query("select count(*)::int as n from public.applied_events where event_id = $1", [pending.event_id]);
    assert.equal(committed.rows[0].n, 1);
    assert.equal(localBalance(dir, productId).quantity, 6);
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    child = startKiosk(dir, credential, port);
    await ready(port);
    const recoverCookie = await signIn(port, `person-${identity.profileId}`);
    await sync(port, recoverCookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    assert.equal((recovered.prepare("select status from outbox where event_id = ?").get(pending.event_id) as { status: string }).status, "synced");
    recovered.close();
    const recoveredLocal = localBalance(dir, productId);
    const recoveredCloud = await cloudBalance(client, productId);
    assert.equal(recoveredLocal.quantity, 6);
    assert.equal(recoveredCloud.quantity, 6);
    assert.equal(recoveredLocal.inventory_revision, recoveredCloud.inventory_revision);
    const reversals = openDb(dir);
    assert.equal((reversals.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 0);
    reversals.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("an unsupported quarantined event stays held while an unrelated product can still move", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-hold-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-hold-${crypto.randomUUID()}.json`);
  const port = 3204;
  let child: ChildProcess | null = null;
  const heldProduct = crypto.randomUUID();
  const openProduct = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 hold", [
      { id: heldProduct, name: "Batch 2.1 held crackers", quantity: 4 },
      { id: openProduct, name: "Batch 2.1 open crackers", quantity: 4 },
    ]);
    child = await bootKiosk(dir, credential, env, identity, port, heldProduct);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/attendance/clock`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), kind: "in" }),
    })).status, 200);
    const held = openDb(dir);
    const clockEvent = held.prepare("select event_id, status from outbox where event_type = 'attendance_clock_in'").get() as { event_id: string; status: string };
    held.close();
    assert.equal(clockEvent.status, "pending");
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    assert.equal((recovered.prepare("select status from outbox where event_id = ?").get(clockEvent.event_id) as { status: string }).status, "quarantined");
    assert.equal((recovered.prepare("select count(*) as n from recovery_holds where event_id = ?").get(clockEvent.event_id) as { n: number }).n, 1);
    assert.equal((recovered.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").get(clockEvent.event_id) as { n: number }).n, 1);
    recovered.close();
    const blocked = await fetch(`http://127.0.0.1:${port}/api/attendance/clock`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), kind: "out" }),
    });
    assert.equal(blocked.status, 422);
    const unrelated = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: openProduct, quantity: 1, note: "Unrelated after hold" }),
    });
    assert.equal(unrelated.status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where generation = 2 and event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    const openLocal = localBalance(dir, openProduct);
    const openCloud = await cloudBalance(client, openProduct);
    assert.equal(openLocal.quantity, 5);
    assert.equal(openCloud.quantity, 5);
    const stillHeld = openDb(dir);
    assert.equal((stillHeld.prepare("select count(*) as n from recovery_holds where event_id = ?").get(clockEvent.event_id) as { n: number }).n, 1);
    stillHeld.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("a rejected receipt is reversed after generation recovery", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-reject-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-reject-${crypto.randomUUID()}.json`);
  const port = 3205;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 reject", [{ id: productId, name: "Batch 2.1 reject crackers", quantity: 4 }]);
    child = await bootKiosk(dir, credential, env, identity, port, productId);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    await client.query("update public.products set status = 'archived' where id = $1", [productId]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Rejected before recovery" }),
    })).status, 200);
    assert.equal(localBalance(dir, productId).quantity, 5);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "rejected";
    });
    const rejected = openDb(dir);
    const rejectedEvent = rejected.prepare("select event_id, payload, generation, device_seq from outbox where status = 'rejected'").get() as { event_id: string; payload: string; generation: number; device_seq: number };
    rejected.close();
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    const recoveredEvent = recovered.prepare("select status, generation, device_seq, payload from outbox where event_id = ?").get(rejectedEvent.event_id) as { status: string; generation: number; device_seq: number; payload: string };
    assert.equal(recoveredEvent.status, "quarantined");
    assert.equal(recoveredEvent.generation, rejectedEvent.generation);
    assert.equal(recoveredEvent.device_seq, rejectedEvent.device_seq);
    assert.equal(recoveredEvent.payload, rejectedEvent.payload);
    recovered.close();
    const recoveredLocal = localBalance(dir, productId);
    const recoveredCloud = await cloudBalance(client, productId);
    assert.equal(recoveredLocal.quantity, 4);
    assert.equal(recoveredCloud.quantity, 4);
    assert.equal(recoveredLocal.inventory_revision, recoveredCloud.inventory_revision);
    const reversals = openDb(dir);
    assert.equal((reversals.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 1);
    reversals.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});

test("a confirmed void is reversed locally after generation recovery", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b21-void-"));
  const credential = path.join(os.tmpdir(), `sylvia-b21-void-${crypto.randomUUID()}.json`);
  const port = 3206;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.1 void", [{ id: productId, name: "Batch 2.1 void crackers", quantity: 4 }]);
    child = await bootKiosk(dir, credential, env, identity, port, productId);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    await client.query("update public.products set status = 'archived' where id = $1", [productId]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Voided before recovery" }),
    })).status, 200);
    assert.equal(localBalance(dir, productId).quantity, 5);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "rejected";
    });
    const pending = openDb(dir);
    const pendingEvent = pending.prepare("select event_id, device_seq, payload from outbox where status = 'rejected'").get() as { event_id: string; device_seq: number; payload: string };
    pending.close();
    await authenticateTestSession(client, identity.adminAuth);
    await client.query("set role authenticated");
    const voided = await client.query(
      "select public.admin_void_sequence($1, 1, $2, 'Release the unsynchronized receipt') as result",
      [identity.deviceId, pendingEvent.device_seq],
    );
    assert.equal((voided.rows[0].result as { ok?: boolean }).ok, true);
    await client.query("reset role");
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    const recoveredEvent = recovered.prepare("select status, payload from outbox where event_id = ?").get(pendingEvent.event_id) as { status: string; payload: string };
    assert.equal(recoveredEvent.status, "voided");
    assert.equal(recoveredEvent.payload, pendingEvent.payload);
    recovered.close();
    const recoveredLocal = localBalance(dir, productId);
    const recoveredCloud = await cloudBalance(client, productId);
    assert.equal(recoveredLocal.quantity, 4);
    assert.equal(recoveredCloud.quantity, 4);
    assert.equal(recoveredLocal.inventory_revision, recoveredCloud.inventory_revision);
    const reversals = openDb(dir);
    assert.equal((reversals.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 1);
    reversals.close();
  } finally {
    await stopKiosk(child);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(credential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});
