import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { openKiosk } from "../db.js";
import { cloudFromCredential, type CloudApi } from "../cloud.js";
import { applySnapshot, runSync } from "../sync.js";
import { authenticateTestSession } from "./session-fixture.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function kiosk() {
  return openKiosk({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m44-")), runtime: "test", migrationsDir: migrations });
}

function product(db: ReturnType<typeof kiosk>["db"]) {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, name, status, base_unit, record_version) values (?, 'Crackers', 'active', 'piece', 1)").run(id);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 4, 1, 1)").run(id);
  return id;
}

test("adjustment commands keep the authoritative request identity and refuse contradictory ids", async () => {
  const handle = kiosk();
  const productId = product(handle.db);
  const requestId = crypto.randomUUID();
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  const acked: string[] = [];
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1, already_applied: [], voided: [] }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-21T03:00:00.000Z",
      commands: [{
        id: crypto.randomUUID(), cursor: 1, command_type: "adjustment_request", created_at: "2026-12-21T02:00:00.000Z", base_version: null,
        payload: { request_id: requestId, product_id: productId, quantity_delta: -1, note: "Authoritative" },
      }],
    }),
    ack: async (ids) => { acked.push(...ids); },
    lease: async () => null,
  };
  assert.equal(await runSync(handle.db, cloud, { force: true }), "ok");
  assert.equal((handle.db.prepare("select id from adjustment_requests where product_id = ?").get(productId) as { id: string }).id, requestId);
  const conflictCloud: CloudApi = {
    ...cloud,
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-21T03:00:00.000Z",
      commands: [{
        id: crypto.randomUUID(), cursor: 2, command_type: "adjustment_request", created_at: "2026-12-21T02:01:00.000Z", base_version: null,
        payload: { request_id: requestId, id: crypto.randomUUID(), product_id: productId, quantity_delta: -1, note: "Contradictory" },
      }],
    }),
  };
  assert.equal(await runSync(handle.db, conflictCloud, { force: true }), "conflict");
  assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests").get() as { n: number }).n, 1);
  handle.close();
});

test("snapshot and later command delivery do not duplicate an administrator adjustment request", async () => {
  const status = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as {
    API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string;
  };
  assert.ok(status.API_URL && status.ANON_KEY && status.SERVICE_ROLE_KEY && status.DB_URL);
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: status.DB_URL });
  await client.connect();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m44-"));
  const handle = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  let closed = false;
  const credentialPath = path.join(os.tmpdir(), `sylvia-m44-${crypto.randomUUID()}.json`);
  let deviceAuth = "";
  let adminAuth = "";
  let deviceId = "";
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  try {
    const createUser = async (email: string) => {
      const response = await fetch(`${status.API_URL}/auth/v1/admin/users`, {
        method: "POST",
        headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ email, password, email_confirm: true }),
      });
      const body = await response.json() as { id?: string };
      if (!response.ok || !body.id) throw new Error("Auth identity was not created.");
      return body.id;
    };
    deviceAuth = await createUser(`m44-device-${crypto.randomUUID()}@example.test`);
    adminAuth = await createUser(`m44-admin-${crypto.randomUUID()}@example.test`);
    const deviceResponse = await fetch(`${status.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "M4.4 kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    await fetch(`${status.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "M4.4 admin", credential_epoch: 1 }),
    });
    await fetch(`${status.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, record_version) select $1, 'M4.4 crackers', 'active', 'piece', id, true, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const filed = await client.query("select public.admin_file_adjustment($1, -1, 'Authenticated request') as result", [productId]);
    const requestId = (filed.rows[0].result as { id?: string }).id ?? "";
    assert.ok(requestId);
    await client.query("reset role");
    const email = (await client.query("select email from auth.users where id = $1", [deviceAuth])).rows[0].email as string;
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: status.API_URL, anonKey: status.ANON_KEY, email, password, deviceId }));
    const cloud = cloudFromCredential(credentialPath);
    assert.ok(cloud);
    const snapshot = await cloud.snapshot();
    applySnapshot(handle.db, snapshot as Parameters<typeof applySnapshot>[1]);
    assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 1);
    assert.equal(await runSync(handle.db, cloud, { force: true }), "ok");
    assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 1);
    assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where product_id = ?").get(productId) as { n: number }).n, 1);
    assert.equal(await runSync(handle.db, cloud, { force: true }), "ok");
    assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where product_id = ?").get(productId) as { n: number }).n, 1);
    assert.equal((handle.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, 4);
    handle.close();
    closed = true;
    const restarted = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
    try {
      assert.equal((restarted.db.prepare("select count(*) as n from adjustment_requests where id = ?").get(requestId) as { n: number }).n, 1);
      assert.equal(await runSync(restarted.db, cloud, { force: true }), "ok");
      assert.equal((restarted.db.prepare("select count(*) as n from adjustment_requests where product_id = ?").get(productId) as { n: number }).n, 1);
      assert.equal((restarted.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, 4);
    } finally {
      restarted.close();
    }
  } finally {
    if (!closed) handle.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(credentialPath, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});
