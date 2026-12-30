import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
  "20261221000700_m4_batch2_adjust_baseline.sql",
  "20261221000800_m4_batch2_snapshot_audience.sql",
  "20261221000900_m46_closing_facts.sql",
  "20261221001000_m47_generation_recovery.sql",
  "20261221001100_m4_batch21_recovery_closing.sql",
  "20261222000100_m4_item5_registration.sql",
  "20261222000200_m4_item5_datasets.sql",
  "20261222000300_m4_item5_credentials.sql",
  "20261226000100_m4_item5_1_hardening.sql",
  "20261227000100_m4_item6_safeguards.sql",
  "20261227000200_m4_item6_origin.sql",
  "20261227000300_m4_item6_catalog.sql",
  "20261227000400_m4_item6_low_stock.sql",
  "20261227000500_m4_item6_alias_unique.sql",
  "20261228000100_m4_item7_staff_origin.sql",
  "20261228000200_m4_item71_attendance_confirmation.sql",
];

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: true, stdio: "inherit" });
  return result.status ?? 1;
}

function capture(command, args) {
  return spawnSync(command, args, { encoding: "utf8", shell: true });
}

function livePath(name) {
  return path.join(root, "supabase", "migrations", name);
}

function holdPath(name) {
  return path.join(root, "supabase", `${name}.hold`);
}

function restoreMigrations() {
  for (const name of laterMigrations) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(held)) continue;
    if (!fs.existsSync(live)) {
      fs.renameSync(held, live);
      continue;
    }
    const current = fs.readFileSync(live);
    const previous = fs.readFileSync(held);
    if (current.equals(previous)) {
      fs.unlinkSync(held);
      continue;
    }
    throw new Error(`Batch 2 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of laterMigrations) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Batch 2 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Batch 2 upgrade verification is blocked. A previous hold of ${name} is still present.`);
    }
    fs.renameSync(live, held);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function createAuthUser(env, email, password) {
  const response = await fetch(`${env.apiUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: env.serviceRoleKey,
      authorization: `Bearer ${env.serviceRoleKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await response.json();
  assert(response.ok && typeof body.id === "string" && body.id.length > 0, `Auth identity was not created (${response.status})`);
  return body.id;
}

async function signIn(env, email, password, expectedId) {
  const response = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json();
  assert(response.ok, `sign-in failed (${response.status})`);
  assert(body.user?.id === expectedId, "sign-in did not match the intended Auth binding");
  return body.access_token;
}

async function rpc(env, token, name, body = {}) {
  const response = await fetch(`${env.apiUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: env.anonKey,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, text, json };
}

restoreMigrations();
for (const name of laterMigrations) {
  if (!fs.existsSync(livePath(name))) {
    console.error(`Batch 2 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Batch 2 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `b2-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `b2-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `b2-kiosk-${crypto.randomUUID()}@example.test`;
const secondEmail = `b2-kiosk-b-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Batch-2 local reset failed.");
  }

  const status = capture("npx", ["supabase", "status", "-o", "env"]);
  if (status.status !== 0) throw new Error("Local Supabase status failed.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  if (!env.dbUrl) throw new Error("Local database URL is missing.");

  const adminUserId = await createAuthUser(env, adminEmail, password);
  const staffUserId = await createAuthUser(env, staffEmail, password);
  const kioskUserId = await createAuthUser(env, kioskEmail, password);
  const secondUserId = await createAuthUser(env, secondEmail, password);

  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  await client.query("begin");
  const later = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'admin_issue_generation'
  `);
  assert(later.rows.length === 0, "the pre-Batch-2 schema already contains generation issuance");
  const batch11 = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'app_private' and proname = 'declaration_sequence_error'
  `);
  assert(batch11.rows.length === 1, "the pre-Batch-2 schema is missing published Batch 1.1 declaration checks");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3b200000-0000-4000-8000-000000000011', $1, 'admin', 'Batch 2 owner'),
       ('3b200000-0000-4000-8000-000000000012', $2, 'staff', 'Batch 2 cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4b200000-0000-4000-8000-000000000011', '3b200000-0000-4000-8000-000000000011'),
      ('4b200000-0000-4000-8000-000000000012', '3b200000-0000-4000-8000-000000000012')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled, database_id)
     values
       ('5b200000-0000-4000-8000-000000000013', $1, 'Batch 2 kiosk A', 1, 1, 'windows_kiosk', 'active', true, 'db200000-0000-4000-8000-000000000001'),
       ('5b200000-0000-4000-8000-000000000014', $2, 'Batch 2 kiosk B', 1, 0, 'windows_kiosk', 'active', true, 'db200000-0000-4000-8000-000000000002')`,
    [kioskUserId, secondUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values
      ('6b200000-0000-4000-8000-000000000011', 'SYL-00931', 'active', 'Batch 2 counted crackers', 'Batch 2 counted crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1),
      ('6b200000-0000-4000-8000-000000000012', 'SYL-00932', 'active', 'Batch 2 unknown crackers', 'Batch 2 unknown crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values
      ('6b200000-0000-4000-8000-000000000011', 7, true, 3),
      ('6b200000-0000-4000-8000-000000000012', null, false, 0)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7b200000-0000-4000-8000-000000000011', '6b200000-0000-4000-8000-000000000011', 7)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.adjustment_requests (id, product_id, quantity_delta, note, status)
    values
      ('ab200000-0000-4000-8000-000000000011', '6b200000-0000-4000-8000-000000000011', -2, 'Historical broadcast request', 'waiting'),
      ('ab200000-0000-4000-8000-000000000012', '6b200000-0000-4000-8000-000000000012', 1, 'Historical unknown request', 'waiting'),
      ('ab200000-0000-4000-8000-000000000013', '6b200000-0000-4000-8000-000000000011', -1, 'Historical targeted request', 'waiting')
  `);
  await client.query(`
    insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
    values
      ('bb200000-0000-4000-8000-000000000011', 1, 'adjustment_request', '{"request_id":"ab200000-0000-4000-8000-000000000011","product_id":"6b200000-0000-4000-8000-000000000011","quantity_delta":-2}'::jsonb, 2, null),
      ('bb200000-0000-4000-8000-000000000012', 2, 'adjustment_request', '{"request_id":"ab200000-0000-4000-8000-000000000012","product_id":"6b200000-0000-4000-8000-000000000012","quantity_delta":1}'::jsonb, 2, null),
      ('bb200000-0000-4000-8000-000000000013', 3, 'adjustment_request', '{"request_id":"ab200000-0000-4000-8000-000000000013","product_id":"6b200000-0000-4000-8000-000000000011","quantity_delta":-1}'::jsonb, 2, '5b200000-0000-4000-8000-000000000013')
  `);
  await client.query(`update public.sync_command_counter set next_cursor = 4 where id = 1`);
  await client.query(`
    insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash, result)
    values ('8b200000-0000-4000-8000-000000000011', '5b200000-0000-4000-8000-000000000013', 1, 1, 'stock_receipt', 'batch2-hash', 'applied')
  `);
  await client.query(`
    insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
    values ('2026-12-21', 'closed', 'synced', '{}'::jsonb, 1)
  `);
  await client.query("commit");
  await client.end();

  restoreMigrations();
  const apply = new pg.Client({ connectionString: env.dbUrl });
  await apply.connect();
  try {
    for (const name of laterMigrations.filter((item) => item !== "20261221001100_m4_batch21_recovery_closing.sql")) {
      await apply.query(fs.readFileSync(livePath(name), "utf8"));
    }
  } finally {
    await apply.end();
  }

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const kiosk = await verify.query(`select last_applied_seq, generation, database_id from public.kiosk_devices where id = '5b200000-0000-4000-8000-000000000013'`);
  const counted = await verify.query(`select quantity, inventory_revision, has_baseline from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000011'`);
  const unknown = await verify.query(`select quantity, has_baseline from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000012'`);
  const request = await verify.query(`select status, quantity_delta, applied_event_id from public.adjustment_requests where id = 'ab200000-0000-4000-8000-000000000011'`);
  const applied = await verify.query(`select payload_hash, generation, device_seq from public.applied_events where event_id = '8b200000-0000-4000-8000-000000000011'`);
  const closed = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-21'`);
  assert(Number(kiosk.rows[0]?.last_applied_seq) === 1 && Number(kiosk.rows[0]?.generation) === 1, "upgrade changed the historical device sequence");
  assert(kiosk.rows[0]?.database_id === "db200000-0000-4000-8000-000000000001", "upgrade changed the bound database identity");
  assert(Number(counted.rows[0]?.quantity) === 7 && counted.rows[0]?.has_baseline === true, "upgrade changed the counted stock balance");
  assert(unknown.rows[0]?.quantity == null && unknown.rows[0]?.has_baseline === false, "upgrade opened unknown stock");
  assert(request.rows[0]?.status === "waiting" && Number(request.rows[0]?.quantity_delta) === -2 && request.rows[0]?.applied_event_id == null, "upgrade changed the historical waiting adjustment");
  assert(applied.rows[0]?.payload_hash === "batch2-hash" && Number(applied.rows[0]?.device_seq) === 1, "upgrade rewrote the historical applied event");
  assert(closed.rows[0]?.day_status === "closed" && closed.rows[0]?.sync_status === "synced", "upgrade changed the historical closing labels");

  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const secondToken = await signIn(env, secondEmail, password, secondUserId);
  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const snapshotA = await rpc(env, kioskToken, "sync_snapshot");
  const snapshotB = await rpc(env, secondToken, "sync_snapshot");
  const targetedA = (snapshotA.json?.adjustments ?? []).find((row) => row.id === "ab200000-0000-4000-8000-000000000013");
  const targetedB = (snapshotB.json?.adjustments ?? []).find((row) => row.id === "ab200000-0000-4000-8000-000000000013");
  const broadcastB = (snapshotB.json?.adjustments ?? []).find((row) => row.id === "ab200000-0000-4000-8000-000000000011");
  assert(targetedA?.quantity_delta === -1, "upgraded intended kiosk did not receive the targeted adjustment");
  assert(!targetedB, "upgraded unrelated kiosk received the targeted adjustment");
  assert(broadcastB?.quantity_delta === -2, "upgraded unrelated kiosk lost the broadcast adjustment");
  const statusFacts = await rpc(env, adminToken, "sync_business_status", { p_business_date: "2026-12-21" });
  assert(statusFacts.json?.legacy_sync_status === "synced" && statusFacts.json?.business_synced === false, "upgraded legacy synced status confirmed business-wide sync");
  const unknownApply = await rpc(env, kioskToken, "sync_push", {
    p_events: [{
      event_id: "8b200000-0000-4000-8000-000000000012",
      generation: 1,
      device_seq: 2,
      payload_version: 1,
      schema_version: 1,
      created_at: "2026-12-21T00:00:00Z",
      type: "stock_receipt",
      actor_profile_id: "3b200000-0000-4000-8000-000000000012",
      payload: { product_id: "6b200000-0000-4000-8000-000000000012", quantity: 1, note: "unknown named adjustment", request_id: "ab200000-0000-4000-8000-000000000012" },
    }],
  });
  assert(unknownApply.json?.results?.[0]?.reason === "needs_baseline", "upgraded unknown-stock adjustment was not refused");
  const stillUnknown = await verify.query(`select quantity, has_baseline from public.stock_balances where product_id = '6b200000-0000-4000-8000-000000000012'`);
  const stillWaiting = await verify.query(`select status, applied_event_id from public.adjustment_requests where id = 'ab200000-0000-4000-8000-000000000012'`);
  assert(stillUnknown.rows[0]?.quantity == null && stillUnknown.rows[0]?.has_baseline === false, "upgraded unknown adjustment opened quantity");
  assert(stillWaiting.rows[0]?.status === "waiting" && stillWaiting.rows[0]?.applied_event_id == null, "upgraded unknown adjustment bound the request");
  const issued = await rpc(env, adminToken, "admin_issue_generation", {
    p_device_id: "5b200000-0000-4000-8000-000000000013",
    p_expected_generation: 1,
    p_reason: "Upgrade recovery",
    p_operation_id: "9b200000-0000-4000-8000-000000000011",
    p_quarantine_ack: true,
  });
  assert(issued.json?.ok === true && issued.json?.generation === 2, "upgraded generation issuance failed");
  const recover = await rpc(env, kioskToken, "sync_report", {
    p_report: { generation: 1, last_applied_seq: 1, database_id: "db200000-0000-4000-8000-000000000001", schema_version: 1, pending: [] },
  });
  assert(recover.json?.status === "recover" && recover.json?.generation === 2, "upgraded bound database could not adopt the issued generation");
  const mismatch = await rpc(env, kioskToken, "sync_report", {
    p_report: { generation: 1, last_applied_seq: 1, database_id: "db200000-0000-4000-8000-000000000099", schema_version: 1, pending: [] },
  });
  assert(mismatch.json?.reason === "uncertain_restore", "upgraded mismatched database adopted the issued generation");
  await verify.end();

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Batch 2 upgrade verification failed.");
  }
  console.log("Batch 2 populated Batch 1.1 schema upgrade, preservation, authorization, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Batch 2 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
