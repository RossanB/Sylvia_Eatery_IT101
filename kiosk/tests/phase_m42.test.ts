import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { openKiosk } from "../db.js";
import { cloudFromCredential, type CloudApi } from "../cloud.js";
import { runSync } from "../sync.js";
import { authenticateTestSession } from "./session-fixture.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function kiosk() {
  return openKiosk({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-m42-")), runtime: "test", migrationsDir: migrations });
}

function product(db: ReturnType<typeof kiosk>["db"]) {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, name, status, base_unit, record_version, selling_price_centavos) values (?, 'Crackers', 'active', 'piece', 1, 1000)").run(id);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 4, 1, 1)").run(id);
  return id;
}

function ready(db: ReturnType<typeof kiosk>["db"], deviceId: string) {
  db.prepare("update device_state set device_id = ?, generation = 1, bootstrap_completed = 1 where id = 1").run(deviceId);
}

function cloudFor(commands: Array<Record<string, unknown>>, acked: string[], generation = 1): CloudApi {
  return {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation, already_applied: [], voided: [] }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-21T03:00:00.000Z",
      commands,
    }),
    ack: async (ids) => { acked.push(...ids); },
    lease: async () => null,
  };
}

test("an unrelated device revocation is ignored, acknowledged, and does not block a later command", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  const productId = product(handle.db);
  ready(handle.db, deviceId);
  const revokeId = crypto.randomUUID();
  const priceId = crypto.randomUUID();
  const acked: string[] = [];
  const outcome = await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: otherId, generation: 1 } },
    { id: priceId, cursor: 2, command_type: "price_change", created_at: "2026-12-21T02:01:00.000Z", base_version: 1, payload: { product_id: productId, base_version: 1, record_version: 2, old_centavos: 1000, new_centavos: 1500, pos_task_id: priceId } },
  ], acked), { force: true });
  assert.equal(outcome, "ok");
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 0);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1500);
  assert.ok(handle.db.prepare("select 1 from inbox where id = ?").get(revokeId));
  assert.deepEqual(acked.sort(), [priceId, revokeId].sort());
  const replay = await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: otherId, generation: 1 } },
    { id: priceId, cursor: 2, command_type: "price_change", created_at: "2026-12-21T02:01:00.000Z", base_version: 1, payload: { product_id: productId, base_version: 1, record_version: 2, old_centavos: 1000, new_centavos: 1500, pos_task_id: priceId } },
  ], acked), { force: true });
  assert.equal(replay, "ok");
  assert.equal((handle.db.prepare("select count(*) as n from inbox").get() as { n: number }).n, 2);
  handle.close();
});

test("a matching device revocation still revokes this kiosk", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  ready(handle.db, deviceId);
  const acked: string[] = [];
  const revokeId = crypto.randomUUID();
  const outcome = await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: deviceId, generation: 1 } },
  ], acked), { force: true });
  assert.equal(outcome, "revoked");
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 1);
  handle.close();
});

test("a malformed revocation is not acknowledged as applied", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  ready(handle.db, deviceId);
  const acked: string[] = [];
  const revokeId = crypto.randomUUID();
  await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: deviceId } },
  ], acked), { force: true });
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 0);
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(revokeId), undefined);
  assert.deepEqual(acked, []);
  handle.close();
});

test("the security lane still applies a matching revocation while the main lane is held", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  const productId = product(handle.db);
  ready(handle.db, deviceId);
  const acked: string[] = [];
  const priceId = crypto.randomUUID();
  const revokeId = crypto.randomUUID();
  const outcome = await runSync(handle.db, cloudFor([
    { id: priceId, cursor: 1, command_type: "price_change", created_at: "2026-12-21T02:00:00.000Z", base_version: 9, payload: { product_id: productId, base_version: 9, record_version: 10, old_centavos: 1000, new_centavos: 1500, pos_task_id: priceId } },
    { id: revokeId, cursor: 2, command_type: "device_revoked", created_at: "2026-12-21T02:01:00.000Z", base_version: null, payload: { device_id: deviceId, generation: 1 } },
  ], acked), { force: true });
  assert.equal(outcome, "revoked");
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 1);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1000);
  assert.ok(acked.includes(revokeId));
  handle.close();
});

test("a stale generation revocation for this identity does not revoke the current generation", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  ready(handle.db, deviceId);
  handle.db.prepare("update device_state set generation = 2 where id = 1").run();
  const acked: string[] = [];
  const revokeId = crypto.randomUUID();
  const outcome = await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: deviceId, generation: 1 } },
  ], acked, 2), { force: true });
  assert.equal(outcome, "ok");
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 0);
  assert.ok(acked.includes(revokeId));
  handle.close();
});

test("revoking one authenticated kiosk leaves the other able to synchronize", async () => {
  const status = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as {
    API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string;
  };
  assert.ok(status.API_URL && status.ANON_KEY && status.SERVICE_ROLE_KEY && status.DB_URL);
  const password = crypto.randomUUID();
  const client = new pg.Client({ connectionString: status.DB_URL });
  await client.connect();
  const first = kiosk();
  const second = kiosk();
  const firstCredential = path.join(os.tmpdir(), `sylvia-m42-a-${crypto.randomUUID()}.json`);
  const secondCredential = path.join(os.tmpdir(), `sylvia-m42-b-${crypto.randomUUID()}.json`);
  let firstAuth = "";
  let secondAuth = "";
  let adminAuth = "";
  let firstDevice = "";
  let secondDevice = "";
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
    firstAuth = await createUser(`m42-a-${crypto.randomUUID()}@example.test`);
    secondAuth = await createUser(`m42-b-${crypto.randomUUID()}@example.test`);
    adminAuth = await createUser(`m42-admin-${crypto.randomUUID()}@example.test`);
    const insertDevice = async (authId: string, label: string) => {
      const response = await fetch(`${status.API_URL}/rest/v1/kiosk_devices`, {
        method: "POST",
        headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
        body: JSON.stringify({ auth_user_id: authId, label, device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
      });
      const body = await response.json() as Array<{ id: string }>;
      assert.ok(body[0]?.id);
      return body[0].id;
    };
    firstDevice = await insertDevice(firstAuth, "M4.2 process A");
    secondDevice = await insertDevice(secondAuth, "M4.2 process B");
    await fetch(`${status.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "M4.2 admin", credential_epoch: 1 }),
    });
    await fetch(`${status.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: status.SERVICE_ROLE_KEY!, authorization: `Bearer ${status.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock, selling_price_centavos, record_version) select $1, 'M4.2 crackers', 'active', 'piece', id, true, 1000, 1 from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [crypto.randomUUID(), productId]);
    await client.query("commit");
    const firstEmail = (await client.query("select email from auth.users where id = $1", [firstAuth])).rows[0].email as string;
    const secondEmail = (await client.query("select email from auth.users where id = $1", [secondAuth])).rows[0].email as string;
    fs.writeFileSync(firstCredential, JSON.stringify({ apiUrl: status.API_URL, anonKey: status.ANON_KEY, email: firstEmail, password, deviceId: firstDevice }));
    fs.writeFileSync(secondCredential, JSON.stringify({ apiUrl: status.API_URL, anonKey: status.ANON_KEY, email: secondEmail, password, deviceId: secondDevice }));
    const firstCloud = cloudFromCredential(firstCredential);
    const secondCloud = cloudFromCredential(secondCredential);
    assert.ok(firstCloud && secondCloud);
    assert.equal(await runSync(first.db, firstCloud, { force: true }), "ok");
    assert.equal(await runSync(second.db, secondCloud, { force: true }), "ok");
    await authenticateTestSession(client, adminAuth);
    await client.query("set role authenticated");
    const revoked = await client.query("select public.admin_revoke_device($1) as result", [firstDevice]);
    assert.equal((revoked.rows[0].result as { ok?: boolean }).ok, true);
    await client.query("reset role");
    await client.query("select app_private.enqueue_command('price_change', $1::jsonb, 1, 2)", [JSON.stringify({
      product_id: productId, base_version: 1, record_version: 2, old_centavos: 1000, new_centavos: 1700, pos_task_id: crypto.randomUUID(),
    })]);
    assert.equal(await runSync(first.db, firstCloud, { force: true }), "revoked");
    assert.equal((first.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 1);
    assert.equal(await runSync(second.db, secondCloud, { force: true }), "ok");
    assert.equal((second.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 0);
    assert.equal((second.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1700);
  } finally {
    first.close();
    second.close();
    fs.rmSync(firstCredential, { force: true });
    fs.rmSync(secondCredential, { force: true });
    await client.query("reset role").catch(() => undefined);
    await client.end();
  }
});
