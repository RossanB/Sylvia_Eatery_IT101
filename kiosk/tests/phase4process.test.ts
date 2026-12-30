import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { hashPassword, storeCredential } from "../auth.js";
import { cloudFromCredential } from "../cloud.js";

const port = 3187;
const base = `http://127.0.0.1:${port}`;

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

function startKiosk(dir: string, credential: string, fault = "", listen = port): ChildProcess {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: { ...process.env, SYLVIA_DATA_DIR: dir, SYLVIA_KIOSK_PORT: String(listen), SYLVIA_DEVICE_CREDENTIAL: credential, SYLVIA_KIOSK_RUNTIME: "test", SYLVIA_SYNC_FAULT: fault },
    stdio: "ignore",
  });
}

async function stopKiosk(child: ChildProcess | null): Promise<void> {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function ready(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`);
      if ((await health.json() as { ready?: boolean }).ready) return;
    } catch { /* The process is still opening the database. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The kiosk process did not become ready.");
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

function headers(cookie = ""): Record<string, string> {
  return { origin: base, "x-sylvia-request": "1", "content-type": "application/json", ...(cookie ? { cookie: `sylvia_session=${cookie}` } : {}) };
}

function freshVerifier(): string {
  return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
}

async function signIn(loginName: string): Promise<string> {
  const response = await fetch(`${base}/api/session/sign-in`, { method: "POST", headers: headers(), body: JSON.stringify({ loginName, password: "correct-horse" }) });
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie().join("; ") : response.headers.get("set-cookie") ?? "";
  const match = /sylvia_session=([^;]+)/.exec(raw);
  if (!response.ok || !match?.[1]) throw new Error(`Sign-in failed (${response.status}).`);
  return match[1];
}

test("the kiosk process completes the synchronization acceptance cases", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-${crypto.randomUUID()}@example.test`;
  const productId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const batchId = crypto.randomUUID();
  const openingBatch = crypto.randomUUID();
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const hiddenId = crypto.randomUUID();
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-${crypto.randomUUID()}.json`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-process-"));
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let deviceAuth = "";
  let adminAuth = "";
  let deviceId = "";
  let child: ChildProcess | null = null;
  const goodCredential = () => fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
  try {
    deviceAuth = await createUser(env, deviceEmail, password);
    adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Process kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Process admin", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Process crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [openingBatch, productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Process biscuits', 'active', 'piece', id, true from public.locations where is_default", [secondId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [batchId, secondId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [secondId]);
    await client.query("commit");
    goodCredential();
    const cloud = cloudFromCredential(credentialPath);
    assert.ok(cloud);
    await client.query("begin");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Hidden crackers', 'active', 'piece', id, true from public.locations where is_default", [hiddenId]);
    const during = await cloud.snapshot();
    assert.equal(JSON.stringify(during).includes(hiddenId), false);
    await client.query("commit");
    const visible = await cloud.snapshot();
    assert.equal(JSON.stringify(visible).includes(hiddenId), true);
    assert.equal(JSON.stringify(visible).includes("Hidden crackers"), true);
    const lease = await cloud.lease();
    assert.ok(lease);
    const consumedSku = `SYL-${String(lease.range_start).padStart(5, "0")}`;
    await client.query("insert into public.sku_consumptions (sku, device_id, generation, lease_id, product_id) values ($1, $2, $3, $4, $5)", [consumedSku, deviceId, lease.generation, lease.id, productId]);
    child = startKiosk(dir, credentialPath);
    await ready();
    await waitFor(() => {
      const probe = openDb(dir);
      const found = Boolean(probe.prepare("select id from products where id = ?").get(productId));
      probe.close();
      return found;
    });
    const boot = openDb(dir);
    const restored = boot.prepare("select next_value from sku_lease where range_start = ?").get(lease.range_start) as { next_value: number } | undefined;
    assert.equal(restored?.next_value, Number(lease.range_start) + 1);
    assert.ok(boot.prepare("select name from products where id = ?").get(hiddenId));
    const verifier = hashPassword("correct-horse");
    storeCredential(boot, profileId, verifier.salt, verifier.hash);
    boot.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(profileId, freshVerifier());
    boot.close();
    const cookie = await signIn(`person-${profileId}`);
    const receipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 2, note: "Delivery" }) });
    assert.equal(receipt.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select status from outbox order by device_seq limit 1").get() as { status: string } | undefined;
      probe.close();
      return row?.status === "synced";
    });
    const pushed = openDb(dir);
    const firstEvent = pushed.prepare("select event_id from outbox order by device_seq limit 1").get() as { event_id: string };
    const acknowledged = (pushed.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq;
    pushed.close();
    const cloudMovement = await client.query("select count(*)::int as n from public.stock_movements where event_id = $1", [firstEvent.event_id]);
    assert.equal(cloudMovement.rows[0].n, 1);
    assert.ok(acknowledged >= 1);

    await stopKiosk(child);
    child = startKiosk(dir, credentialPath, "during-command");
    await ready();
    const early = openDb(dir);
    const priceBeforeFault = (early.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos;
    const inboxBeforeFault = (early.prepare("select count(*) as n from inbox").get() as { n: number }).n;
    early.close();
    await client.query("select app_private.enqueue_command('price_change', $1::jsonb, 1, 2)", [JSON.stringify({ product_id: productId, new_centavos: 2600, old_centavos: priceBeforeFault, base_version: 1, record_version: 2 })]);
    const faultCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(faultCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) }).catch(() => undefined);
    await new Promise((resolve) => child?.once("exit", resolve));
    child = null;
    const rolled = openDb(dir);
    assert.equal((rolled.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos, priceBeforeFault);
    assert.equal((rolled.prepare("select count(*) as n from inbox").get() as { n: number }).n, inboxBeforeFault);
    rolled.close();
    child = startKiosk(dir, credentialPath);
    await ready();
    const retryCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(retryCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const appliedCommand = (probe.prepare("select count(*) as n from inbox").get() as { n: number }).n > inboxBeforeFault;
      probe.close();
      return appliedCommand;
    });
    const appliedPrice = openDb(dir);
    assert.equal((appliedPrice.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 2600);
    assert.equal((appliedPrice.prepare("select count(*) as n from price_history where product_id = ? and new_centavos = 2600").get(productId) as { n: number }).n, 1);
    appliedPrice.close();

    await stopKiosk(child);
    child = startKiosk(dir, credentialPath, "before-cloud-ack");
    await ready();
    const ackCookie = await signIn(`person-${profileId}`);
    await client.query("select app_private.enqueue_command('adjustment_request', $1::jsonb, null, 2)", [JSON.stringify({ id: crypto.randomUUID(), product_id: productId, quantity_delta: 1, note: "Waiting" })]);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(ackCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) }).catch(() => undefined);
    await new Promise((resolve) => child?.once("exit", resolve));
    child = null;
    const unacked = openDb(dir);
    assert.ok((unacked.prepare("select count(*) as n from pending_acks").get() as { n: number }).n >= 1);
    const quantityUnacked = (unacked.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    unacked.close();
    child = startKiosk(dir, credentialPath);
    await ready();
    await waitFor(() => {
      const probe = openDb(dir);
      const left = (probe.prepare("select count(*) as n from pending_acks").get() as { n: number }).n;
      const requests = (probe.prepare("select count(*) as n from adjustment_requests where product_id = ?").get(productId) as { n: number }).n;
      probe.close();
      return left === 0 && requests === 1;
    });
    const afterAck = openDb(dir);
    assert.equal((afterAck.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, quantityUnacked);
    afterAck.close();

    await stopKiosk(child);
    child = startKiosk(dir, credentialPath, "push-before-local-ack");
    await ready();
    const again = await signIn(`person-${profileId}`);
    const posted = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(again), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Lost response" }) });
    assert.equal(posted.status, 200);
    const lost = fetch(`${base}/api/sync`, { method: "POST", headers: headers(again), body: JSON.stringify({ operationId: crypto.randomUUID() }) }).catch(() => undefined);
    await new Promise((resolve) => child?.once("exit", resolve));
    await lost;
    child = null;
    const interrupted = openDb(dir);
    const pendingLost = interrupted.prepare("select event_id, status from outbox where status = 'pending' order by device_seq desc limit 1").get() as { event_id: string; status: string } | undefined;
    interrupted.close();
    assert.equal(pendingLost?.status, "pending");
    const committed = await client.query("select count(*)::int as n from public.applied_events where event_id = $1", [pendingLost?.event_id]);
    assert.equal(committed.rows[0].n, 1);
    child = startKiosk(dir, credentialPath);
    await ready();
    await waitFor(() => {
      const probe = openDb(dir);
      const statusRow = probe.prepare("select status from outbox where event_id = ?").get(pendingLost?.event_id) as { status: string } | undefined;
      probe.close();
      return statusRow?.status === "synced";
    });
    const duplicates = await client.query("select count(*)::int as n from public.stock_movements where event_id = $1", [pendingLost?.event_id]);
    assert.equal(duplicates.rows[0].n, 1);

    await stopKiosk(child);
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: "http://127.0.0.1:9", anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
    child = startKiosk(dir, credentialPath);
    await ready();
    const offlineCookie = await signIn(`person-${profileId}`);
    const beforeOffline = openDb(dir);
    const beforeQuantity = (beforeOffline.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    beforeOffline.close();
    const offlineReceipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(offlineCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Offline" }) });
    assert.equal(offlineReceipt.status, 200);
    await stopKiosk(child);
    child = null;
    const survived = openDb(dir);
    const offlineEvent = survived.prepare("select status from outbox where status = 'pending' order by device_seq desc limit 1").get() as { status: string };
    const survivedQuantity = (survived.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    survived.close();
    assert.equal(offlineEvent.status, "pending");
    assert.equal(survivedQuantity, beforeQuantity + 1);
    goodCredential();
    child = startKiosk(dir, credentialPath);
    await ready();
    await waitFor(() => {
      const probe = openDb(dir);
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      probe.close();
      return waiting.n === 0;
    });

    const priceAdmin = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${env.ANON_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password }),
    });
    const priceAccess = ((await priceAdmin.json()) as { access_token?: string }).access_token ?? "";
    const editor = await signIn(`person-${profileId}`);
    const price = await fetch(`${base}/api/products/active`, { method: "POST", headers: headers(editor), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, name: "Process crackers", priceCentavos: 1800, category: "Snacks" }) });
    assert.equal(price.status, 200);
    await stopKiosk(child);
    child = null;
    const queuedEdit = openDb(dir);
    const queuedBase = (queuedEdit.prepare("select base_version from outbox where event_type = 'product_upsert' and status = 'pending' order by device_seq desc limit 1").get() as { base_version: number | null } | undefined)?.base_version;
    queuedEdit.close();
    assert.equal(typeof queuedBase, "number");
    let concurrentPrice = 2400;
    let cloudVersion = 0;
    for (let edit = 0; edit < 3; edit += 1) {
      const listed = await fetch(`${env.API_URL}/rest/v1/products?id=eq.${productId}&select=record_version,selling_price_centavos`, {
        headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}` },
      });
      const remoteNow = ((await listed.json()) as Array<{ record_version: number | string; selling_price_centavos: number | null }>)[0];
      assert.ok(remoteNow);
      cloudVersion = Number(remoteNow.record_version);
      if (edit > 0 && cloudVersion !== queuedBase) break;
      concurrentPrice = remoteNow.selling_price_centavos === concurrentPrice ? concurrentPrice + 100 : concurrentPrice;
      const changed = await fetch(`${env.API_URL}/rest/v1/rpc/admin_change_price`, {
        method: "POST",
        headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}`, "content-type": "application/json" },
        body: JSON.stringify({ p_product_id: productId, p_centavos: concurrentPrice, p_confirm_zero: false, p_base_version: cloudVersion }),
      });
      const changedBody = await changed.json() as { ok?: boolean; error?: string };
      assert.equal(changedBody.ok, true, JSON.stringify(changedBody));
    }
    const confirmed = await fetch(`${env.API_URL}/rest/v1/products?id=eq.${productId}&select=record_version,selling_price_centavos`, {
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}` },
    });
    const confirmedRow = ((await confirmed.json()) as Array<{ record_version: number | string; selling_price_centavos: number | null }>)[0];
    cloudVersion = Number(confirmedRow?.record_version);
    assert.notEqual(cloudVersion, queuedBase);
    assert.equal(Number(confirmedRow?.selling_price_centavos), concurrentPrice);
    child = startKiosk(dir, credentialPath);
    await ready();
    const priceCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(priceCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const head = probe.prepare("select status from outbox where status not in ('synced', 'voided') order by device_seq limit 1").get() as { status: string } | undefined;
      probe.close();
      return head?.status === "rejected" || head?.status === "conflict";
    });
    const blocked = openDb(dir);
    const head = blocked.prepare("select event_id, status, device_seq, payload from outbox where status not in ('synced', 'voided') order by device_seq limit 1").get() as { event_id: string; status: string; device_seq: number; payload: string };
    const dependent = blocked.prepare("select event_id, status from outbox where device_seq > ? order by device_seq limit 1").get(head.device_seq) as { event_id: string; status: string } | undefined;
    const originalPayload = head.payload;
    blocked.close();
    assert.equal(dependent?.status, "pending");
    const cloudPrice = await client.query("select selling_price_centavos from public.products where id = $1", [productId]);
    assert.equal(Number(cloudPrice.rows[0].selling_price_centavos), concurrentPrice);
    const conflict = openDb(dir);
    const conflictRow = conflict.prepare("select id, remote_value from sync_conflicts where event_id = ? and status = 'open'").get(head.event_id) as { id: string; remote_value: string | null };
    conflict.close();
    const remoteCommand = JSON.parse(conflictRow.remote_value ?? "{}") as { payload?: { record_version?: number | string } };
    const remoteVersion = Number(remoteCommand.payload?.record_version);
    assert.equal(Number.isInteger(remoteVersion), true);
    const reconcile = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(priceCookie), body: JSON.stringify({ conflictId: conflictRow.id, reason: "Use the shelf price", action: "correct", replacement: { centavos: 1800, name: "Shelf crackers" } }) });
    assert.equal(reconcile.status, 200);
    const reconciled = await reconcile.json() as { held?: boolean };
    assert.equal(reconciled.held, false);
    const same = openDb(dir);
    const rewritten = same.prepare("select event_id, status, base_version, payload from outbox where event_id = ?").get(head.event_id) as { event_id: string; status: string; base_version: number | null; payload: string };
    const audit = same.prepare("select rejected_payload from reconciliation_audit where event_id = ?").get(head.event_id) as { rejected_payload: string };
    same.close();
    assert.equal(rewritten.event_id, head.event_id);
    assert.equal(rewritten.status, "pending");
    assert.equal(rewritten.base_version, remoteVersion);
    assert.equal(audit.rejected_payload, originalPayload);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(priceCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select status from outbox where event_id = ?").get(head.event_id) as { status: string } | undefined;
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      probe.close();
      return row?.status === "synced" && waiting.n === 0;
    });
    const applied = await client.query("select count(*)::int as n from public.applied_events where event_id = $1 and result = 'applied'", [head.event_id]);
    assert.equal(applied.rows[0].n, 1);
    const agreed = openDb(dir);
    const localProduct = agreed.prepare("select name, selling_price_centavos, record_version from products where id = ?").get(productId) as { name: string; selling_price_centavos: number; record_version: number };
    agreed.close();
    const cloudProduct = await client.query("select name, selling_price_centavos, record_version from public.products where id = $1", [productId]);
    assert.equal(localProduct.name, "Shelf crackers");
    assert.equal(localProduct.selling_price_centavos, 1800);
    assert.equal(cloudProduct.rows[0].name, "Shelf crackers");
    assert.equal(Number(cloudProduct.rows[0].selling_price_centavos), 1800);
    assert.equal(Number(cloudProduct.rows[0].record_version), localProduct.record_version);
    const follow = await fetch(`${base}/api/products/active`, { method: "POST", headers: headers(priceCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, name: "Shelf crackers", priceCentavos: 1900, category: "Snacks" }) });
    assert.equal(follow.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(priceCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      probe.close();
      return waiting.n === 0;
    });
    const followed = openDb(dir);
    const followedLocal = followed.prepare("select selling_price_centavos, record_version from products where id = ?").get(productId) as { selling_price_centavos: number; record_version: number };
    followed.close();
    const followedCloud = await client.query("select selling_price_centavos, record_version from public.products where id = $1", [productId]);
    assert.equal(followedLocal.selling_price_centavos, 1900);
    assert.equal(Number(followedCloud.rows[0].selling_price_centavos), 1900);
    assert.equal(Number(followedCloud.rows[0].record_version), followedLocal.record_version);

    const zeroEditor = await signIn(`person-${profileId}`);
    const zeroPost = await fetch(`${base}/api/products`, { method: "POST", headers: headers(zeroEditor), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, name: "Shelf crackers", priceCentavos: 2200, confirmZero: false }) });
    assert.equal(zeroPost.status, 200);
    await stopKiosk(child);
    child = null;
    const queuedZero = openDb(dir);
    const zeroHead = queuedZero.prepare("select event_type, base_version from outbox where status = 'pending' order by device_seq limit 1").get() as { event_type: string; base_version: number | null };
    const queuedPrice = queuedZero.prepare("select event_id, device_seq, payload from outbox where event_type = 'price_change' and status = 'pending' order by device_seq desc limit 1").get() as { event_id: string; device_seq: number; payload: string };
    const queuedPayload = JSON.parse(queuedPrice.payload) as { event_id: string; device_seq: number; payload: { centavos: number; confirm_zero: boolean } };
    queuedZero.prepare("insert into product_costs (product_id, cost_centavos) values (?, 640) on conflict (product_id) do update set cost_centavos = 640").run(productId);
    const tasksBefore = (queuedZero.prepare("select count(*) as n from pos_tasks").get() as { n: number }).n;
    const costsBefore = (queuedZero.prepare("select count(*) as n from product_costs").get() as { n: number }).n;
    const costBefore = (queuedZero.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos;
    queuedZero.close();
    const cloudCostBefore = await client.query("select cost_centavos from public.product_costs where product_id = $1 order by cost_centavos", [productId]);
    assert.equal(zeroHead.event_type, "product_upsert");
    assert.equal(queuedPayload.event_id, queuedPrice.event_id);
    assert.equal(queuedPayload.device_seq, queuedPrice.device_seq);
    assert.equal(queuedPayload.payload.centavos, 2200);
    assert.equal(queuedPayload.payload.confirm_zero, false);
    let zeroVersion = 0;
    let zeroRemote = 2400;
    for (let edit = 0; edit < 3; edit += 1) {
      const listed = await fetch(`${env.API_URL}/rest/v1/products?id=eq.${productId}&select=record_version,selling_price_centavos`, {
        headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}` },
      });
      const remoteNow = ((await listed.json()) as Array<{ record_version: number | string; selling_price_centavos: number | null }>)[0];
      assert.ok(remoteNow);
      zeroVersion = Number(remoteNow.record_version);
      if (edit > 0 && zeroVersion !== zeroHead.base_version) break;
      zeroRemote = remoteNow.selling_price_centavos === zeroRemote ? zeroRemote + 100 : zeroRemote;
      const changed = await fetch(`${env.API_URL}/rest/v1/rpc/admin_change_price`, {
        method: "POST",
        headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}`, "content-type": "application/json" },
        body: JSON.stringify({ p_product_id: productId, p_centavos: zeroRemote, p_confirm_zero: false, p_base_version: zeroVersion }),
      });
      const changedBody = await changed.json() as { ok?: boolean; error?: string };
      assert.equal(changedBody.ok, true, JSON.stringify(changedBody));
    }
    assert.notEqual(zeroVersion, zeroHead.base_version);
    child = startKiosk(dir, credentialPath);
    await ready();
    const zeroCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const head = probe.prepare("select status from outbox where status not in ('synced', 'voided') order by device_seq limit 1").get() as { status: string } | undefined;
      probe.close();
      return head?.status === "rejected" || head?.status === "conflict";
    });
    const zeroBlocked = openDb(dir);
    const zeroConflict = zeroBlocked.prepare("select id from sync_conflicts where event_id = (select event_id from outbox where status not in ('synced', 'voided') order by device_seq limit 1) and status = 'open'").get() as { id: string };
    const unchangedPrice = JSON.parse((zeroBlocked.prepare("select payload from outbox where event_id = ?").get(queuedPrice.event_id) as { payload: string }).payload) as { payload: { centavos: number; confirm_zero: boolean } };
    const priceBeforeCorrection = zeroBlocked.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number };
    const auditBefore = (zeroBlocked.prepare("select count(*) as n from reconciliation_audit where event_id = ?").get(queuedPrice.event_id) as { n: number }).n;
    zeroBlocked.close();
    assert.equal(unchangedPrice.payload.centavos, 2200);
    assert.equal(unchangedPrice.payload.confirm_zero, false);
    const refusedZero = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ conflictId: zeroConflict.id, reason: "Zero was typed without confirmation", action: "correct", replacement: { centavos: 0, confirm_zero: false, name: "Shelf crackers" } }) });
    assert.equal(refusedZero.status, 200);
    assert.equal((await refusedZero.json() as { held?: boolean }).held, true);
    const refusedState = openDb(dir);
    const refusedPayload = JSON.parse((refusedState.prepare("select payload, payload_hash, status, device_seq from outbox where event_id = ?").get(queuedPrice.event_id) as { payload: string }).payload) as { event_id: string; device_seq: number; payload: { centavos: number; confirm_zero: boolean } };
    assert.equal(refusedPayload.payload.centavos, 2200);
    assert.equal(refusedPayload.payload.confirm_zero, false);
    assert.equal(refusedPayload.event_id, queuedPrice.event_id);
    assert.equal(refusedPayload.device_seq, queuedPrice.device_seq);
    assert.equal((refusedState.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, priceBeforeCorrection.selling_price_centavos);
    assert.equal((refusedState.prepare("select count(*) as n from reconciliation_audit where event_id = ?").get(queuedPrice.event_id) as { n: number }).n, auditBefore);
    assert.equal((refusedState.prepare("select count(*) as n from pos_tasks").get() as { n: number }).n, tasksBefore);
    assert.equal((refusedState.prepare("select count(*) as n from product_costs").get() as { n: number }).n, costsBefore);
    refusedState.close();
    const confirmedZero = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ conflictId: zeroConflict.id, reason: "Confirm the free shelf price", action: "correct", replacement: { centavos: 0, confirm_zero: true, name: "Shelf crackers" } }) });
    assert.equal(confirmedZero.status, 200);
    assert.equal((await confirmedZero.json() as { held?: boolean }).held, false);
    const correctedZero = openDb(dir);
    const correctedRow = correctedZero.prepare("select payload, device_seq, status from outbox where event_id = ?").get(queuedPrice.event_id) as { payload: string; device_seq: number; status: string };
    const correctedEnvelope = JSON.parse(correctedRow.payload) as { event_id: string; device_seq: number; payload: { centavos: number; confirm_zero: boolean } };
    correctedZero.close();
    assert.equal(correctedEnvelope.event_id, queuedPrice.event_id);
    assert.equal(correctedEnvelope.device_seq, queuedPrice.device_seq);
    assert.equal(correctedRow.device_seq, queuedPrice.device_seq);
    assert.equal(correctedRow.status, "pending");
    assert.equal(correctedEnvelope.payload.centavos, 0);
    assert.equal(correctedEnvelope.payload.confirm_zero, true);
    const beforeSync = openDb(dir);
    assert.equal((beforeSync.prepare("select count(*) as n from pos_tasks where id = ?").get(queuedPrice.event_id) as { n: number }).n, 1);
    beforeSync.close();
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const priceStatus = probe.prepare("select status from outbox where event_id = ?").get(queuedPrice.event_id) as { status: string };
      probe.close();
      return priceStatus.status === "synced";
    });
    const zeroLocal = openDb(dir);
    const zeroLocalPrice = zeroLocal.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number };
    assert.equal((zeroLocal.prepare("select count(*) as n from pos_tasks where id = ?").get(queuedPrice.event_id) as { n: number }).n, 1);
    assert.equal((zeroLocal.prepare("select count(*) as n from product_costs").get() as { n: number }).n, costsBefore);
    assert.equal((zeroLocal.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, costBefore);
    zeroLocal.close();
    const zeroCloud = await fetch(`${env.API_URL}/rest/v1/products?id=eq.${productId}&select=selling_price_centavos`, {
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}` },
    });
    const zeroCloudRow = ((await zeroCloud.json()) as Array<{ selling_price_centavos: number | null }>)[0];
    assert.ok(zeroCloudRow);
    assert.equal(zeroLocalPrice.selling_price_centavos, 0);
    assert.notEqual(zeroCloudRow.selling_price_centavos, null);
    assert.equal(zeroCloudRow.selling_price_centavos, 0);
    const cloudCosts = await client.query("select cost_centavos from public.product_costs where product_id = $1 order by cost_centavos", [productId]);
    assert.deepEqual(cloudCosts.rows, cloudCostBefore.rows);
    const ordinaryPrice = await fetch(`${base}/api/products/active`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, name: "Shelf crackers", priceCentavos: 2100, category: "Snacks" }) });
    assert.equal(ordinaryPrice.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(zeroCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      const rejected = probe.prepare("select count(*) as n from outbox where status in ('rejected', 'conflict')").get() as { n: number };
      probe.close();
      return waiting.n === 0 && rejected.n === 0;
    });
    const ordinaryDb = openDb(dir);
    const ordinaryLocalPrice = ordinaryDb.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number };
    ordinaryDb.close();
    const ordinaryCloud = await fetch(`${env.API_URL}/rest/v1/products?id=eq.${productId}&select=selling_price_centavos`, {
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${priceAccess}` },
    });
    const ordinaryCloudRow = ((await ordinaryCloud.json()) as Array<{ selling_price_centavos: number | null }>)[0];
    assert.equal(ordinaryLocalPrice.selling_price_centavos, 2100);
    assert.equal(Number(ordinaryCloudRow?.selling_price_centavos), 2100);

    await client.query("update public.products set status = 'archived' where id = $1", [secondId]);
    const voidCookie = await signIn(`person-${profileId}`);
    const rejectedReceipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(voidCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId: secondId, quantity: 2, note: "Rejected delivery" }) });
    assert.equal(rejectedReceipt.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(voidCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select status from outbox where event_type = 'stock_receipt' and payload like ? order by device_seq desc limit 1").get(`%${secondId}%`) as { status: string } | undefined;
      probe.close();
      return row?.status === "rejected";
    });
    const voidLocal = openDb(dir);
    const voidEvent = voidLocal.prepare("select event_id, device_seq from outbox where status = 'rejected' order by device_seq desc limit 1").get() as { event_id: string; device_seq: number };
    const raised = (voidLocal.prepare("select quantity from stock_balances where product_id = ?").get(secondId) as { quantity: number }).quantity;
    voidLocal.close();
    assert.equal(raised, 6);
    const adminToken = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${env.ANON_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password }),
    });
    const access = ((await adminToken.json()) as { access_token?: string }).access_token ?? "";
    const voided = await fetch(`${env.API_URL}/rest/v1/rpc/admin_void_sequence`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({ p_device_id: deviceId, p_generation: 1, p_seq: voidEvent.device_seq, p_reason: "The delivery was counted twice." }),
    });
    const voidBody = await voided.json() as { ok?: boolean; error?: string };
    assert.equal(voidBody.ok, true, JSON.stringify(voidBody));
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(voidCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select cloud_void_confirmed from outbox where event_id = ?").get(voidEvent.event_id) as { cloud_void_confirmed: number } | undefined;
      probe.close();
      return row?.cloud_void_confirmed === 1;
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await fetch(`${base}/api/sync`, { method: "POST", headers: headers(voidCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    }
    await stopKiosk(child);
    child = startKiosk(dir, credentialPath);
    await ready();
    const restartedCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(restartedCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    const stillRaised = openDb(dir);
    assert.equal((stillRaised.prepare("select quantity from stock_balances where product_id = ?").get(secondId) as { quantity: number }).quantity, 6);
    const voidRow = stillRaised.prepare("select status, cloud_void_confirmed, device_seq from outbox where event_id = ?").get(voidEvent.event_id) as { status: string; cloud_void_confirmed: number; device_seq: number };
    assert.equal(voidRow.status, "void_confirmed");
    assert.equal(voidRow.cloud_void_confirmed, 1);
    const acknowledgedBefore = (stillRaised.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq;
    assert.ok(acknowledgedBefore < voidRow.device_seq);
    const revisionBefore = (stillRaised.prepare("select inventory_revision from stock_balances where product_id = ?").get(secondId) as { inventory_revision: number }).inventory_revision;
    const voidConflict = stillRaised.prepare("select id from sync_conflicts where event_id = ? and status = 'open'").get(voidEvent.event_id) as { id: string };
    const protectedEvent = stillRaised.prepare("select payload, payload_hash, status, cloud_void_confirmed from outbox where event_id = ?").get(voidEvent.event_id) as { payload: string; payload_hash: string; status: string; cloud_void_confirmed: number };
    const protectedBalance = stillRaised.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(secondId) as { quantity: number; inventory_revision: number };
    const protectedBatches = (stillRaised.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(secondId) as { quantity: number }).quantity;
    const protectedAudit = (stillRaised.prepare("select count(*) as n from reconciliation_audit").get() as { n: number }).n;
    const protectedMovements = (stillRaised.prepare("select count(*) as n from stock_movements").get() as { n: number }).n;
    const protectedReversals = (stillRaised.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n;
    stillRaised.close();
    const refuse = async (body: Record<string, unknown>) => fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(restartedCookie), body: JSON.stringify({ conflictId: voidConflict.id, ...body }) });
    assert.equal((await refuse({ reason: "Missing action" })).status, 422);
    assert.equal((await refuse({ reason: "Unknown action", action: "rewrite" })).status, 422);
    for (const action of ["correct", "accept-remote", "correct"]) {
      const refused = await refuse({ reason: "Rewrite the confirmed void", action, replacement: { quantity: 7 } });
      assert.equal(refused.status, 200);
      assert.equal((await refused.json() as { held?: boolean }).held, true);
    }
    const untouched = openDb(dir);
    const untouchedEvent = untouched.prepare("select payload, payload_hash, status, cloud_void_confirmed from outbox where event_id = ?").get(voidEvent.event_id) as { payload: string; payload_hash: string; status: string; cloud_void_confirmed: number };
    assert.deepEqual(untouchedEvent, protectedEvent);
    assert.deepEqual(untouched.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(secondId), protectedBalance);
    assert.equal((untouched.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(secondId) as { quantity: number }).quantity, protectedBatches);
    assert.equal((untouched.prepare("select count(*) as n from reconciliation_audit").get() as { n: number }).n, protectedAudit);
    assert.equal((untouched.prepare("select count(*) as n from stock_movements").get() as { n: number }).n, protectedMovements);
    assert.equal((untouched.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, protectedReversals);
    assert.equal((untouched.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, acknowledgedBefore);
    untouched.close();
    const reversal = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(restartedCookie), body: JSON.stringify({ conflictId: voidConflict.id, reason: "The cloud voided this sequence", action: "void" }) });
    assert.equal((await reversal.json() as { held?: boolean }).held, false);
    const restoredStock = openDb(dir);
    assert.equal((restoredStock.prepare("select quantity from stock_balances where product_id = ?").get(secondId) as { quantity: number }).quantity, 4);
    assert.equal((restoredStock.prepare("select status from outbox where event_id = ?").get(voidEvent.event_id) as { status: string }).status, "voided");
    assert.ok((restoredStock.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n >= 1);
    restoredStock.close();
    const cloudVoid = await client.query("select count(*)::int as n from public.sequence_voids where rejected_event_id = $1", [voidEvent.event_id]);
    assert.equal(cloudVoid.rows[0].n, 1);
    const reversalProbe = openDb(dir);
    const reversalCount = (reversalProbe.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n;
    reversalProbe.close();
    const duplicateVoid = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(restartedCookie), body: JSON.stringify({ conflictId: voidConflict.id, reason: "The cloud voided this sequence", action: "void" }) });
    assert.equal((await duplicateVoid.json() as { held?: boolean }).held, true);
    const aligned = openDb(dir);
    const alignedBalance = aligned.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(secondId) as { quantity: number; inventory_revision: number };
    const alignedBatches = aligned.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(secondId) as { quantity: number };
    aligned.close();
    assert.equal(alignedBalance.quantity, 4);
    assert.equal(Number(alignedBatches.quantity), 4);
    const cloudAligned = await fetch(`${env.API_URL}/rest/v1/stock_balances?product_id=eq.${secondId}&select=quantity,inventory_revision`, {
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${access}` },
    });
    const cloudAlignedRow = ((await cloudAligned.json()) as Array<{ quantity: number; inventory_revision: number }>)[0];
    assert.ok(cloudAlignedRow);
    assert.equal(alignedBalance.quantity, Number(cloudAlignedRow.quantity));
    assert.equal(alignedBalance.inventory_revision, Number(cloudAlignedRow.inventory_revision));
    assert.equal(alignedBalance.inventory_revision, revisionBefore - 1);
    const reversalAfter = openDb(dir);
    assert.equal((reversalAfter.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, reversalCount);
    reversalAfter.close();
    const sameCookie = await signIn(`person-${profileId}`);
    const readCloud = async (id: string) => {
      const stockHeaders = { apikey: env.ANON_KEY, authorization: `Bearer ${access}` };
      const balanceResponse = await fetch(`${env.API_URL}/rest/v1/stock_balances?product_id=eq.${id}&select=quantity,inventory_revision`, { headers: stockHeaders });
      const batchResponse = await fetch(`${env.API_URL}/rest/v1/stock_batches?product_id=eq.${id}&select=quantity`, { headers: stockHeaders });
      const balance = ((await balanceResponse.json()) as Array<{ quantity: number; inventory_revision: number }>)[0];
      const batches = (await batchResponse.json()) as Array<{ quantity: number }>;
      if (!balance || !Array.isArray(batches)) throw new Error("The cloud stock record is missing.");
      return {
        quantity: Number(balance.quantity),
        inventory_revision: Number(balance.inventory_revision),
        batches: batches.reduce((sum, item) => sum + Number(item.quantity), 0),
      };
    };
    const cloudStart = await readCloud(productId);
    const localStartDb = openDb(dir);
    const localStart = localStartDb.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    const localStartBatches = (localStartDb.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
    localStartDb.close();
    assert.equal(localStart.quantity, cloudStart.quantity);
    assert.equal(localStart.inventory_revision, cloudStart.inventory_revision);
    assert.equal(localStartBatches, cloudStart.batches);
    const sameReceipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(sameCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 2, note: "Same product delivery" }) });
    assert.equal(sameReceipt.status, 200);
    const pendingDb = openDb(dir);
    const pendingMove = pendingDb.prepare(`select stock_movements.id as id, outbox.event_id as event_id, outbox.device_seq as device_seq
      from stock_movements join outbox on outbox.event_id = stock_movements.event_id
      where outbox.event_type = 'stock_receipt' and outbox.status = 'pending' and stock_movements.product_id = ?
      order by outbox.device_seq desc limit 1`).get(productId) as { id: string; event_id: string; device_seq: number };
    pendingDb.close();
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query(
      "insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, affects_balance) values ($1, $2, $3, 'note', 0, 'note', false)",
      [pendingMove.id, productId, crypto.randomUUID()],
    );
    await client.query("commit");
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(sameCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select status from outbox where event_id = ?").get(pendingMove.event_id) as { status: string } | undefined;
      probe.close();
      return row?.status === "rejected";
    });
    const cloudRaised = await readCloud(productId);
    const raisedDb = openDb(dir);
    const raisedLocal = raisedDb.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    raisedDb.close();
    assert.equal(cloudRaised.quantity, cloudStart.quantity);
    assert.equal(cloudRaised.inventory_revision, cloudStart.inventory_revision);
    assert.equal(raisedLocal.quantity, localStart.quantity + 2);
    assert.equal(raisedLocal.inventory_revision, localStart.inventory_revision + 1);
    const sameVoid = await fetch(`${env.API_URL}/rest/v1/rpc/admin_void_sequence`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({ p_device_id: deviceId, p_generation: 1, p_seq: pendingMove.device_seq, p_reason: "The same-product delivery collided." }),
    });
    const sameVoidBody = await sameVoid.json() as { ok?: boolean; error?: string };
    assert.equal(sameVoidBody.ok, true, JSON.stringify(sameVoidBody));
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(sameCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const row = probe.prepare("select cloud_void_confirmed from outbox where event_id = ?").get(pendingMove.event_id) as { cloud_void_confirmed: number } | undefined;
      probe.close();
      return row?.cloud_void_confirmed === 1;
    });
    const sameConflictDb = openDb(dir);
    const sameConflict = sameConflictDb.prepare("select id from sync_conflicts where event_id = ? and status = 'open'").get(pendingMove.event_id) as { id: string };
    sameConflictDb.close();
    const sameReverse = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(sameCookie), body: JSON.stringify({ conflictId: sameConflict.id, reason: "Reverse the collided delivery", action: "void" }) });
    assert.equal((await sameReverse.json() as { held?: boolean }).held, false);
    const cloudRestored = await readCloud(productId);
    const restoredDb = openDb(dir);
    const restoredLocal = restoredDb.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    const restoredBatches = (restoredDb.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
    restoredDb.close();
    assert.equal(restoredLocal.quantity, cloudRestored.quantity);
    assert.equal(restoredLocal.inventory_revision, cloudRestored.inventory_revision);
    assert.equal(restoredBatches, cloudRestored.batches);
    assert.equal(restoredLocal.quantity, localStart.quantity);
    assert.equal(restoredLocal.inventory_revision, localStart.inventory_revision);
    const sameCountCookie = await signIn(`person-${profileId}`);
    const sameSubmission = crypto.randomUUID();
    const sameCount = await fetch(`${base}/api/stock/count`, { method: "POST", headers: headers(sameCountCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), submissionId: sameSubmission, productId, counted: restoredLocal.quantity }) });
    assert.equal(sameCount.status, 200, await sameCount.text());
    const sameFollow = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(sameCountCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "After the same-product void" }) });
    assert.equal(sameFollow.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(sameCountCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      const rejected = probe.prepare("select count(*) as n from outbox where status in ('rejected', 'conflict') and event_id != ? and payload like ?").get(pendingMove.event_id, `%${productId}%`) as { n: number };
      probe.close();
      return waiting.n === 0 && rejected.n === 0;
    });
    const finishedDb = openDb(dir);
    const finishedLocal = finishedDb.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
    const finishedBatches = (finishedDb.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity;
    finishedDb.close();
    const finishedCloud = await readCloud(productId);
    assert.equal(finishedLocal.quantity, restoredLocal.quantity + 1);
    assert.equal(finishedLocal.quantity, finishedCloud.quantity);
    assert.equal(finishedLocal.inventory_revision, finishedCloud.inventory_revision);
    assert.equal(finishedBatches, finishedCloud.batches);
    const nextCookie = await signIn(`person-${profileId}`);
    const beforeNext = openDb(dir);
    const beforeNextQuantity = (beforeNext.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    beforeNext.close();
    const nextReceipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(nextCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "After the void" }) });
    assert.equal(nextReceipt.status, 200);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(nextCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const waiting = probe.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      probe.close();
      return waiting.n === 0;
    });
    const afterNext = openDb(dir);
    assert.equal((afterNext.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, beforeNextQuantity + 1);
    afterNext.close();

    const countCookie = await signIn(`person-${profileId}`);
    const currentCount = openDb(dir);
    const countedQuantity = (currentCount.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    currentCount.close();
    const submissionId = crypto.randomUUID();
    const counted = await fetch(`${base}/api/stock/count`, { method: "POST", headers: headers(countCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), submissionId, productId, counted: countedQuantity }) });
    assert.equal(counted.status, 200, await counted.text());
    const beforeCommand = openDb(dir);
    const movementsBefore = (beforeCommand.prepare("select count(*) as n from stock_movements where product_id = ?").get(productId) as { n: number }).n;
    beforeCommand.close();
    await client.query("select app_private.enqueue_command('count_decision', $1::jsonb, null, 2)", [JSON.stringify({ submission_id: submissionId, product_id: productId, decision: "approved", counted: 9, movement_id: crypto.randomUUID(), inventory_revision: 1 })]);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(countCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const open = probe.prepare("select count(*) as n from sync_conflicts where reason = 'count' and status = 'open'").get() as { n: number };
      probe.close();
      return open.n === 1;
    });
    const afterCommand = openDb(dir);
    assert.equal((afterCommand.prepare("select count(*) as n from stock_movements where product_id = ?").get(productId) as { n: number }).n, movementsBefore);
    afterCommand.close();

    const expiry = openDb(dir);
    expiry.prepare("update offline_verifiers set verifier_expires_at = '2020-01-01T00:00:00.000Z' where identity_id = ?").run(profileId);
    expiry.close();
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(countCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const expired = openDb(dir);
    assert.equal((expired.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(profileId) as { verifier_expires_at: string }).verifier_expires_at, "2020-01-01T00:00:00.000Z");
    expired.prepare("update offline_verifiers set verifier_expires_at = ? where identity_id = ?").run(freshVerifier(), profileId);
    expired.close();
    await client.query("select app_private.enqueue_command('credential_epoch_changed', $1::jsonb, null, 1)", [JSON.stringify({ profile_id: profileId, credential_epoch: 2 })]);
    const beforeEpoch = openDb(dir);
    assert.ok(beforeEpoch.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId));
    beforeEpoch.close();
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(countCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const gone = probe.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId);
      probe.close();
      return gone === undefined;
    });
    const restoredVerifier = openDb(dir);
    restoredVerifier.prepare("update identities set credential_epoch = 2, active = 1 where id = ?").run(profileId);
    restoredVerifier.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 2, ?, 0)").run(profileId, freshVerifier());
    restoredVerifier.close();
    await client.query("select app_private.enqueue_command('employee_upsert', $1::jsonb, null, 2)", [JSON.stringify({ profile_id: profileId, employee_id: employeeId, display_name: "Process admin", role: "admin", disabled: true, credential_epoch: 2 })]);
    const disableCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(disableCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const gone = probe.prepare("select 1 from offline_verifiers where identity_id = ?").get(profileId);
      const held = probe.prepare("select count(*) as n from sync_conflicts where status = 'open'").get() as { n: number };
      probe.close();
      return gone === undefined && held.n >= 1;
    });

    const reopen = openDb(dir);
    reopen.prepare("update identities set active = 1, credential_epoch = 2 where id = ?").run(profileId);
    reopen.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 2, ?, 0)").run(profileId, freshVerifier());
    reopen.close();
    await client.query("update public.kiosk_devices set generation = generation + 1 where id = $1", [deviceId]);
    const staleCookie = await signIn(`person-${profileId}`);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(staleCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const fence = (probe.prepare("select fence_status from device_state where id = 1").get() as { fence_status: string }).fence_status;
      probe.close();
      return fence === "hold";
    });
    const heldReceipt = await fetch(`${base}/api/stock/receipt`, { method: "POST", headers: headers(staleCookie), body: JSON.stringify({ operationId: crypto.randomUUID(), productId, quantity: 1, note: "Held" }) });
    assert.notEqual(heldReceipt.status, 200);
    await client.query("update public.kiosk_devices set generation = 1, revoked_at = now(), origin_enabled = false, activation_state = 'disabled' where id = $1", [deviceId]);
    await fetch(`${base}/api/sync`, { method: "POST", headers: headers(staleCookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    await waitFor(() => {
      const probe = openDb(dir);
      const phase = (probe.prepare("select sync_phase from device_state where id = 1").get() as { sync_phase: string }).sync_phase;
      probe.close();
      return phase === "revoked";
    });
    const reading = await fetch(`${base}/api/state`, { headers: { host: `127.0.0.1:${port}`, cookie: `sylvia_session=${staleCookie}` } });
    assert.equal(reading.status, 200);

    await stopKiosk(child);
    child = null;
    const ordinary = openDb(dir);
    const ordinaryQuantity = (ordinary.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity;
    ordinary.close();
    child = startKiosk(dir, credentialPath);
    await ready();
    const reopened = openDb(dir);
    assert.equal((reopened.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, ordinaryQuantity);
    reopened.close();
    await stopKiosk(child);
    child = null;

    await client.query("delete from public.sku_leases where device_id in (select id from public.kiosk_devices where label in ('Lease filler', 'Exhausted kiosk'))");
    await client.query("delete from public.kiosk_devices where label in ('Lease filler', 'Exhausted kiosk')");
    const fillerEmail = `device-${crypto.randomUUID()}@example.test`;
    const emptyEmail = `device-${crypto.randomUUID()}@example.test`;
    const fillerAuth = await createUser(env, fillerEmail, password);
    const emptyAuth = await createUser(env, emptyEmail, password);
    const fillerDevice = ((await (await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST", headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: fillerAuth, label: "Lease filler", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    })).json()) as Array<{ id: string }>)[0]?.id ?? "";
    const emptyDevice = ((await (await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST", headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: emptyAuth, label: "Exhausted kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    })).json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(fillerDevice && emptyDevice);
    await client.query(`
      insert into public.sku_leases (device_id, generation, range_start, range_end, synthetic)
      select $1::uuid, 1, start_at, start_at + 99, false
      from (
        select start_at from generate_series(1, 89901, 100) as start_at
        union all
        select start_at from generate_series(91000, 99900, 100) as start_at
      ) candidates
      where not exists (
        select 1 from public.sku_leases other
        where start_at <= other.range_end and other.range_start <= start_at + 99
      )
      and not exists (
        select 1 from public.sku_consumptions consumed
        where substring(consumed.sku from 5) ~ '^[0-9]+$'
          and substring(consumed.sku from 5)::integer between start_at and start_at + 99
      )
      and not exists (
        select 1 from public.products products
        where products.sku is not null
          and substring(products.sku from 5) ~ '^[0-9]+$'
          and substring(products.sku from 5)::integer between start_at and start_at + 99
      )
    `, [fillerDevice]);
    const exhaustedDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-exhausted-"));
    const exhaustedCredential = path.join(os.tmpdir(), `sylvia-device-${crypto.randomUUID()}.json`);
    fs.writeFileSync(exhaustedCredential, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: emptyEmail, password, deviceId: emptyDevice }));
    child = startKiosk(exhaustedDir, exhaustedCredential, "", 3188);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const health = await fetch("http://127.0.0.1:3188/api/health");
        if ((await health.json() as { ready?: boolean }).ready) break;
      } catch { /* still opening */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await waitFor(() => {
      const probe = openDb(exhaustedDir);
      const error = (probe.prepare("select sync_error from device_state where id = 1").get() as { sync_error: string | null }).sync_error ?? "";
      const invented = probe.prepare("select 1 from sku_lease where range_start = 1 and range_end = 99999").get();
      probe.close();
      return error.includes("sku_exhausted") && !invented;
    });
    await stopKiosk(child);
    child = null;
    fs.rmSync(exhaustedCredential, { force: true });
    await client.query("delete from public.sku_leases where device_id = any($1::uuid[])", [[fillerDevice, emptyDevice]]);
    await client.query("delete from public.kiosk_devices where id = any($1::uuid[])", [[fillerDevice, emptyDevice]]);
    for (const id of [fillerAuth, emptyAuth]) {
      await fetch(`${env.API_URL}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}` } }).catch(() => undefined);
    }
  } finally {
    await stopKiosk(child);
    fs.rmSync(credentialPath, { force: true });
    await client.query("begin").catch(() => undefined);
    await client.query("select set_config('app.stock_write', 'on', true)").catch(() => undefined);
    if (deviceId) {
      await client.query("delete from public.stock_movements where event_id in (select event_id from public.applied_events where device_id = $1)", [deviceId]).catch(() => undefined);
      await client.query("delete from public.applied_events where device_id = $1", [deviceId]).catch(() => undefined);
      await client.query("delete from public.sync_rejections where device_id = $1", [deviceId]).catch(() => undefined);
      await client.query("delete from public.sequence_voids where device_id = $1", [deviceId]).catch(() => undefined);
      await client.query("delete from public.sku_consumptions where device_id = $1", [deviceId]).catch(() => undefined);
      await client.query("delete from public.sku_leases where device_id = $1", [deviceId]).catch(() => undefined);
      await client.query("delete from public.kiosk_devices where id = $1", [deviceId]).catch(() => undefined);
    }
    await client.query("delete from public.stock_batches where id = any($1::uuid[])", [[batchId, openingBatch]]).catch(() => undefined);
    await client.query("delete from public.stock_balances where product_id = any($1::uuid[])", [[productId, secondId, hiddenId]]).catch(() => undefined);
    await client.query("update public.products set status = 'archived' where id = any($1::uuid[])", [[productId, secondId, hiddenId]]).catch(() => undefined);
    await client.query("delete from public.employees where id = $1", [employeeId]).catch(() => undefined);
    await client.query("delete from public.profiles where id = $1", [profileId]).catch(() => undefined);
    await client.query("commit").catch(() => undefined);
    for (const id of [deviceAuth, adminAuth]) {
      if (!id) continue;
      await fetch(`${env.API_URL}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}` } }).catch(() => undefined);
    }
    await client.end();
  }
});
