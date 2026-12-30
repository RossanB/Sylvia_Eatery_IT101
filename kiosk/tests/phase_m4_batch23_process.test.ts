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
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" && (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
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

function withDb<T>(dir: string, read: (db: InstanceType<typeof Database>) => T): T {
  const db = openDb(dir);
  try {
    return read(db);
  } finally {
    db.close();
  }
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

function localBalance(dir: string, productId: string): Balance {
  return withDb(dir, (db) => db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as Balance);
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

async function bootKiosk(dir: string, credential: string, env: Required<Status>, identity: { email: string; password: string; deviceId: string; profileId: string }, port: number, productIds: string[]) {
  fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: identity.email, password: identity.password, deviceId: identity.deviceId }));
  const child = startKiosk(dir, credential, port);
  await ready(port);
  await waitFor(() => {
    const db = openDb(dir);
    const found = productIds.every((productId) => Boolean(db.prepare("select id from products where id = ?").get(productId)));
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
    "select public.admin_issue_generation($1, 1, 'Recover the Batch 2.3 kiosk', $2, true) as result",
    [deviceId, crypto.randomUUID()],
  );
  assert.equal((issued.rows[0].result as { ok?: boolean; generation?: number }).ok, true);
  assert.equal((issued.rows[0].result as { generation?: number }).generation, 2);
  await client.query("reset role");
}

test("a held single-product reversal of a multi-product receipt leaves the other product usable after restart", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b23-scope-"));
  const credential = path.join(os.tmpdir(), `sylvia-b23-scope-${crypto.randomUUID()}.json`);
  const port = 3215;
  let child: ChildProcess | null = null;
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  const productC = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.3 scope", [
      { id: productA, name: "Batch 2.3 scope A", quantity: 4 },
      { id: productB, name: "Batch 2.3 scope B", quantity: 4 },
      { id: productC, name: "Batch 2.3 scope C", quantity: 4 },
    ]);
    child = await bootKiosk(dir, credential, env, identity, port, [productA, productB, productC]);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), lines: [
        { productId: productA, quantity: 1, note: "first line" },
        { productId: productB, quantity: 1, note: "final line" },
      ] }),
    })).status, 200);
    const pending = openDb(dir);
    const receipt = pending.prepare("select event_id from outbox where event_type = 'stock_receipt'").get() as { event_id: string };
    const movementA = pending.prepare("select id from stock_movements where event_id = ? and product_id = ?").get(receipt.event_id, productA) as { id: string };
    pending.close();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/reversal`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), movementId: movementA.id }),
    })).status, 200);
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const reversalHold = withDb(dir, (db) => db.prepare("select event_id from recovery_holds where event_type = 'stock_reversal'").get() as { event_id: string } | undefined);
    assert.ok(reversalHold);
    withDb(dir, (db) => {
      const products = (db.prepare("select product_id from recovery_hold_products where event_id = ? order by product_id").all(reversalHold.event_id) as Array<{ product_id: string }>).map((row) => row.product_id);
      assert.deepEqual(products, [productA]);
      assert.equal((db.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").get(reversalHold.event_id) as { n: number }).n, 1);
    });
    const blockedA = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "blocked A" }),
    });
    assert.equal(blockedA.status, 422);
    const openB = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "open B" }),
    });
    assert.equal(openB.status, 200);
    const openC = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" }),
    });
    assert.equal(openC.status, 200);
    await stopKiosk(child);
    child = startKiosk(dir, credential, port);
    await ready(port);
    withDb(dir, (db) => {
      const products = (db.prepare("select product_id from recovery_hold_products where event_id = ?").all(reversalHold.event_id) as Array<{ product_id: string }>).map((row) => row.product_id);
      assert.deepEqual(products, [productA]);
    });
    const restartedCookie = await signIn(port, `person-${identity.profileId}`);
    const stillBlocked = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, restartedCookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "still A" }),
    });
    assert.equal(stillBlocked.status, 422);
    const stillOpenB = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, restartedCookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "still B" }),
    });
    assert.equal(stillOpenB.status, 200);
    assert.equal(localBalance(dir, productC).quantity, 5);
  } finally {
    try {
      await stopKiosk(child);
      await removeDir(dir);
      fs.rmSync(credential, { force: true });
    } finally {
      await client.query("reset role").catch(() => undefined);
      await client.end();
    }
  }
});
