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

function localBalance(dir: string, productId: string): Balance & { batches: number } {
  const db = openDb(dir);
  const balance = db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as Balance;
  const batches = (db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
  db.close();
  return { ...balance, batches };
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

async function bootKiosk(dir: string, credential: string, env: Required<Status>, identity: { email: string; password: string; deviceId: string; profileId: string }, port: number, productIds: string[], fault = "") {
  fs.writeFileSync(credential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: identity.email, password: identity.password, deviceId: identity.deviceId }));
  const child = startKiosk(dir, credential, port, fault);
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
    "select public.admin_issue_generation($1, 1, 'Recover the Batch 2.2 kiosk', $2, true) as result",
    [deviceId, crypto.randomUUID()],
  );
  assert.equal((issued.rows[0].result as { ok?: boolean; generation?: number }).ok, true);
  assert.equal((issued.rows[0].result as { generation?: number }).generation, 2);
  await client.query("reset role");
}

test("a held multi-product receipt protects every line after generation recovery and restart", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b22-multi-"));
  const credential = path.join(os.tmpdir(), `sylvia-b22-multi-${crypto.randomUUID()}.json`);
  const port = 3211;
  let child: ChildProcess | null = null;
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  const productC = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.2 multi", [
      { id: productA, name: "Batch 2.2 hold A", quantity: 4 },
      { id: productB, name: "Batch 2.2 hold B", quantity: 4 },
      { id: productC, name: "Batch 2.2 open C", quantity: 4 },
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
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "later dependent" }),
    })).status, 200);
    const pending = openDb(dir);
    const heldEvent = pending.prepare("select event_id from outbox where event_type = 'stock_receipt' order by device_seq").get() as { event_id: string };
    const movementB = pending.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_receipt' order by created_at desc").get(productB) as { id: string };
    pending.close();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/reversal`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), movementId: movementB.id }),
    })).status, 200);
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    withDb(dir, (recovered) => {
      assert.equal((recovered.prepare("select status from outbox where event_id = ?").get(heldEvent.event_id) as { status: string }).status, "quarantined");
      assert.equal((recovered.prepare("select count(*) as n from recovery_holds where event_id = ?").get(heldEvent.event_id) as { n: number }).n, 1);
      assert.equal((recovered.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(heldEvent.event_id) as { n: number }).n, 2);
      assert.equal((recovered.prepare("select count(*) as n from sync_conflicts where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").get(heldEvent.event_id) as { n: number }).n, 1);
    });
    const blockedA = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "blocked A" }),
    });
    const blockedB = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "blocked B" }),
    });
    assert.equal(blockedA.status, 422);
    assert.equal(blockedB.status, 422);
    const openC = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productC, quantity: 1, note: "open C" }),
    });
    assert.equal(openC.status, 200);
    await sync(port, cookie);
    await sync(port, cookie);
    await stopKiosk(child);
    child = startKiosk(dir, credential, port);
    await ready(port);
    withDb(dir, (restarted) => {
      assert.equal((restarted.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(heldEvent.event_id) as { n: number }).n, 2);
      assert.equal((restarted.prepare("select count(*) as n from recovery_holds where event_id = ?").get(heldEvent.event_id) as { n: number }).n, 1);
    });
    const restartedCookie = await signIn(port, `person-${identity.profileId}`);
    const stillBlocked = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, restartedCookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "still blocked" }),
    });
    assert.equal(stillBlocked.status, 422);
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

test("a held reversal resolves its product and a successful multi-product reverse removes only that protection", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b22-reverse-"));
  const credential = path.join(os.tmpdir(), `sylvia-b22-reverse-${crypto.randomUUID()}.json`);
  const port = 3212;
  let child: ChildProcess | null = null;
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.2 reverse", [
      { id: productA, name: "Batch 2.2 reverse A", quantity: 4 },
      { id: productB, name: "Batch 2.2 reverse B", quantity: 4 },
    ]);
    child = await bootKiosk(dir, credential, env, identity, port, [productA, productB]);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "synced receipt" }),
    })).status, 200);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const row = db.prepare("select status from outbox where event_type = 'stock_receipt'").get() as { status: string } | undefined;
      db.close();
      return row?.status === "synced";
    });
    const movementDb = openDb(dir);
    const movement = movementDb.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_receipt'").get(productA) as { id: string };
    movementDb.close();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/reversal`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), movementId: movement.id }),
    })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), lines: [
        { productId: productA, quantity: 1, note: "held A" },
        { productId: productB, quantity: 1, note: "held B" },
      ] }),
    })).status, 200);
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    const reversalHold = recovered.prepare("select event_id from recovery_holds where event_type = 'stock_reversal'").get() as { event_id: string } | undefined;
    assert.ok(reversalHold);
    assert.equal((recovered.prepare("select product_id from recovery_hold_products where event_id = ?").get(reversalHold.event_id) as { product_id: string }).product_id, productA);
    assert.equal((recovered.prepare("select count(*) as n from recovery_holds where event_type = 'stock_receipt'").get() as { n: number }).n, 0);
    recovered.close();
    assert.equal(localBalance(dir, productB).quantity, 4);
    const blocked = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productA, quantity: 1, note: "blocked reverse product" }),
    });
    assert.equal(blocked.status, 422);
    const openB = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "B released" }),
    });
    assert.equal(openB.status, 200);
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

test("an administrator cannot correct a held employee after generation recovery", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b22-attend-"));
  const credential = path.join(os.tmpdir(), `sylvia-b22-attend-${crypto.randomUUID()}.json`);
  const port = 3213;
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.2 attend", [{ id: productId, name: "Batch 2.2 attend crackers", quantity: 4 }]);
    child = await bootKiosk(dir, credential, env, identity, port, [productId]);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/attendance/clock`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), kind: "in" }),
    })).status, 200);
    const held = openDb(dir);
    const clockEvent = held.prepare("select event_id from outbox where event_type = 'attendance_clock_in'").get() as { event_id: string };
    const shift = held.prepare("select id, clock_in from attendance_shifts").get() as { id: string; clock_in: string };
    held.close();
    await issueGeneration(client, identity.adminAuth, identity.deviceId);
    await sync(port, cookie);
    await waitFor(() => {
      const db = openDb(dir);
      const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
      db.close();
      return generation === 2;
    });
    const recovered = openDb(dir);
    assert.equal((recovered.prepare("select count(*) as n from recovery_hold_employees where event_id = ?").get(clockEvent.event_id) as { n: number }).n, 1);
    recovered.close();
    const blocked = await fetch(`http://127.0.0.1:${port}/api/attendance/correction`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(), shiftId: shift.id, reason: "The written time was wrong.",
        clockIn: shift.clock_in, clockOut: null,
      }),
    });
    assert.equal(blocked.status, 422);
    const after = openDb(dir);
    assert.equal((after.prepare("select clock_in from attendance_shifts where id = ?").get(shift.id) as { clock_in: string }).clock_in, shift.clock_in);
    after.close();
    const unrelated = await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Unrelated after attendance hold" }),
    });
    assert.equal(unrelated.status, 200);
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

test("interrupted multi-product recovery stays atomic and the retry records complete hold coverage", async () => {
  const env = status();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b22-interrupt-"));
  const credential = path.join(os.tmpdir(), `sylvia-b22-interrupt-${crypto.randomUUID()}.json`);
  const port = 3214;
  let child: ChildProcess | null = null;
  const productA = crypto.randomUUID();
  const productB = crypto.randomUUID();
  try {
    const identity = await provision(env, client, "Batch 2.2 interrupt", [
      { id: productA, name: "Batch 2.2 interrupt A", quantity: 4 },
      { id: productB, name: "Batch 2.2 interrupt B", quantity: 4 },
    ]);
    child = await bootKiosk(dir, credential, env, identity, port, [productA, productB]);
    const cookie = await signIn(port, `person-${identity.profileId}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), lines: [
        { productId: productA, quantity: 1, note: "pending A" },
        { productId: productB, quantity: 1, note: "pending B" },
      ] }),
    })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/receipt`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), productId: productB, quantity: 1, note: "later B" }),
    })).status, 200);
    const pending = openDb(dir);
    const movementB = pending.prepare("select id from stock_movements where product_id = ? and movement_type = 'stock_receipt' order by created_at desc").get(productB) as { id: string };
    pending.close();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stock/reversal`, {
      method: "POST", headers: headers(port, cookie),
      body: JSON.stringify({ operationId: crypto.randomUUID(), movementId: movementB.id }),
    })).status, 200);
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
    assert.equal((midway.prepare("select count(*) as n from recovery_holds").get() as { n: number }).n, 0);
    midway.close();
    assert.equal(localBalance(dir, productA).quantity, 5);
    assert.equal(localBalance(dir, productB).quantity, 5);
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
    withDb(dir, (recovered) => {
      const hold = recovered.prepare("select event_id from recovery_holds where event_type = 'stock_receipt'").get() as { event_id: string } | undefined;
      assert.ok(hold);
      assert.equal((recovered.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(hold.event_id) as { n: number }).n, 2);
    });
    await sync(port, retryCookie);
    withDb(dir, (again) => {
      assert.equal((again.prepare("select count(*) as n from recovery_holds where event_type = 'stock_receipt'").get() as { n: number }).n, 1);
      assert.equal((again.prepare("select count(*) as n from recovery_hold_products where event_id = (select event_id from recovery_holds where event_type = 'stock_receipt')").get() as { n: number }).n, 2);
    });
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
