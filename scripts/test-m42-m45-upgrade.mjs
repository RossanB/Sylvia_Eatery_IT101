import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
  "20261221000200_m42_command_isolation.sql",
  "20261221000300_m43_declarations.sql",
  "20261221000400_m44_conflicts_adjustments.sql",
  "20261221000500_m45_counts_openings.sql",
];
const heldAfterBatch1 = [
  "20261221000600_m4_batch11_correctness.sql",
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

function migrationPath(name) {
  return path.join(root, "supabase", "migrations", name);
}

function holdPath(name) {
  return path.join(root, "supabase", `${name}.hold`);
}

function restoreMigrations() {
  for (const name of [...laterMigrations, ...heldAfterBatch1]) {
    const live = migrationPath(name);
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
    throw new Error(`Batch 1 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of [...laterMigrations, ...heldAfterBatch1]) {
    const live = migrationPath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Batch 1 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Batch 1 upgrade verification is blocked. A previous hold of ${name} is still present.`);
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
  assert(typeof body.access_token === "string" && body.access_token.length > 0, "sign-in returned no access token");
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
for (const name of [...laterMigrations, ...heldAfterBatch1]) {
  if (!fs.existsSync(migrationPath(name))) {
    console.error(`Batch 1 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Batch 1 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `batch1-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `batch1-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `batch1-kiosk-${crypto.randomUUID()}@example.test`;
const secondEmail = `batch1-kiosk-b-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Batch-1 local reset failed.");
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
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sync_commands' and column_name = 'audience_device_id'
  `);
  assert(later.rows.length === 0, "the pre-Batch-1 schema already contains M4.2 command isolation");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3c000000-0000-4000-8000-000000000001', $1, 'admin', 'Batch 1 owner'),
       ('3c000000-0000-4000-8000-000000000002', $2, 'staff', 'Batch 1 cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4c000000-0000-4000-8000-000000000001', '3c000000-0000-4000-8000-000000000001'),
      ('4c000000-0000-4000-8000-000000000002', '3c000000-0000-4000-8000-000000000002')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled)
     values
       ('5c000000-0000-4000-8000-000000000003', $1, 'Batch 1 kiosk A', 2, 4, 'windows_kiosk', 'active', true),
       ('5c000000-0000-4000-8000-000000000004', $2, 'Batch 1 kiosk B', 1, 0, 'windows_kiosk', 'active', true)`,
    [kioskUserId, secondUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6c000000-0000-4000-8000-000000000001', 'SYL-00787', 'active', 'Batch 1 crackers', 'Batch 1 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6c000000-0000-4000-8000-000000000001', 7, true, 3)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7c000000-0000-4000-8000-000000000001', '6c000000-0000-4000-8000-000000000001', 7)
  `);
  await client.query(`
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
    values ('8c000000-0000-4000-8000-000000000001', '6c000000-0000-4000-8000-000000000001', '9c000000-0000-4000-8000-000000000001', 'stock_opening', 7, 'set', 'Opening count', '7c000000-0000-4000-8000-000000000001', true)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash)
    values ('9c000000-0000-4000-8000-000000000001', '5c000000-0000-4000-8000-000000000003', 2, 4, 'stock_opening', 'batch1-hash')
  `);
  await client.query(`
    insert into public.adjustment_requests (id, product_id, quantity_delta, note, status)
    values ('ac000000-0000-4000-8000-000000000001', '6c000000-0000-4000-8000-000000000001', -1, 'Historical waiting request', 'waiting')
  `);
  await client.query(`
    insert into public.attendance_shifts (id, employee_id, clock_in_at)
    values ('ae000000-0000-4000-8000-0000000000c1', '4c000000-0000-4000-8000-000000000001', '2026-12-20T00:00:00Z')
  `);
  await client.query(`
    insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
    values ('2026-12-20', 'closed', 'unsynced', '{}'::jsonb, 1)
  `);
  await client.query(`
    insert into public.sync_commands (id, cursor, command_type, payload, payload_version)
    values ('bc000000-0000-4000-8000-000000000001', 1, 'product_upsert', '{"product_id":"6c000000-0000-4000-8000-000000000001"}'::jsonb, 1)
  `);
  await client.query(`
    update public.sync_command_counter set next_cursor = 2 where id = 1
  `);
  await client.query(`
    insert into public.sync_command_receipts (device_id, command_id)
    values ('5c000000-0000-4000-8000-000000000003', 'bc000000-0000-4000-8000-000000000001')
  `);
  await client.query("commit");
  await client.end();

  restoreMigrations();
  const apply = new pg.Client({ connectionString: env.dbUrl });
  await apply.connect();
  try {
    for (const name of laterMigrations) {
      await apply.query(fs.readFileSync(migrationPath(name), "utf8"));
    }
  } finally {
    await apply.end();
  }

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const kiosk = await verify.query(`
    select device_class, activation_state, origin_enabled, generation, last_applied_seq, auth_user_id
    from public.kiosk_devices where id = '5c000000-0000-4000-8000-000000000003'
  `);
  const balance = await verify.query(`select quantity, inventory_revision from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'`);
  const appliedEvent = await verify.query(`select payload_hash, device_seq from public.applied_events where event_id = '9c000000-0000-4000-8000-000000000001'`);
  const request = await verify.query(`
    select id, status, quantity_delta, applied_event_id, applied_device_id, applied_at
    from public.adjustment_requests where id = 'ac000000-0000-4000-8000-000000000001'
  `);
  const command = await verify.query(`
    select command_type, audience_device_id, payload
    from public.sync_commands where id = 'bc000000-0000-4000-8000-000000000001'
  `);
  const receipt = await verify.query(`
    select command_id from public.sync_command_receipts
    where device_id = '5c000000-0000-4000-8000-000000000003'
      and command_id = 'bc000000-0000-4000-8000-000000000001'
  `);
  const shift = await verify.query(`select id from public.attendance_shifts where id = 'ae000000-0000-4000-8000-0000000000c1'`);
  const closing = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-20'`);
  const freshness = await verify.query(`select declaration_freshness_minutes from public.app_settings where id = 1`);
  const schema = await verify.query(`select schema_version from public.app_compatibility where id = 1`);
  const tables = await verify.query(`
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_name in ('device_declarations', 'device_declaration_history', 'stock_conflicts', 'business_sync_confirmations', 'stock_retry_authorizations')
    order by table_name
  `);
  const index = await verify.query(`
    select indexname from pg_indexes
    where schemaname = 'public' and indexname = 'stock_conflicts_product_status_idx'
  `);

  assert(kiosk.rows[0]?.device_class === "windows_kiosk", "upgrade changed the historical kiosk class");
  assert(kiosk.rows[0]?.activation_state === "active", "upgrade changed the historical kiosk activation");
  assert(kiosk.rows[0]?.origin_enabled === true, "upgrade changed the historical kiosk origin rights");
  assert(Number(kiosk.rows[0]?.generation) === 2, "upgrade changed the device generation");
  assert(Number(kiosk.rows[0]?.last_applied_seq) === 4, "upgrade changed the device sequence");
  assert(kiosk.rows[0]?.auth_user_id === kioskUserId, "upgrade changed the authentication binding");
  assert(Number(balance.rows[0]?.quantity) === 7, "upgrade changed the stock balance");
  assert(Number(balance.rows[0]?.inventory_revision) === 3, "upgrade changed the inventory revision");
  assert(appliedEvent.rows[0]?.payload_hash === "batch1-hash", "upgrade changed an applied event identity");
  assert(Number(appliedEvent.rows[0]?.device_seq) === 4, "upgrade changed an applied sequence");
  assert(request.rows[0]?.id === "ac000000-0000-4000-8000-000000000001", "upgrade changed the adjustment request identity");
  assert(request.rows[0]?.status === "waiting", "upgrade changed the historical adjustment status");
  assert(Number(request.rows[0]?.quantity_delta) === -1, "upgrade changed the historical adjustment quantity");
  assert(request.rows[0]?.applied_event_id == null, "upgrade marked a historical waiting request as applied");
  assert(request.rows[0]?.applied_device_id == null && request.rows[0]?.applied_at == null, "upgrade bound a historical waiting request");
  assert(command.rows[0]?.command_type === "product_upsert", "upgrade changed the historical command type");
  assert(command.rows[0]?.audience_device_id == null, "upgrade assigned a historical broadcast command to one device");
  assert(receipt.rows.length === 1, "upgrade lost the command receipt");
  assert(shift.rows.length === 1, "upgrade lost the attendance shift");
  assert(closing.rows[0]?.day_status === "closed" && closing.rows[0]?.sync_status === "unsynced", "upgrade changed the closing record");
  assert(Number(freshness.rows[0]?.declaration_freshness_minutes) === 30, "upgrade did not keep the synthetic 30-minute freshness window");
  assert(Number(schema.rows[0]?.schema_version) === 1, "upgrade changed schema_version");
  assert(tables.rows.length === 5, "upgrade did not create the Batch 1 declaration, conflict, and retry tables");
  assert(index.rows.length === 1, "upgrade did not create the count and opening conflict index");

  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const secondToken = await signIn(env, secondEmail, password, secondUserId);
  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const staffToken = await signIn(env, staffEmail, password, staffUserId);

  const snapshot = await rpc(env, kioskToken, "sync_snapshot");
  assert(snapshot.status === 200 && snapshot.json?.device_id === "5c000000-0000-4000-8000-000000000003", "historical kiosk snapshot was refused after upgrade");
  const snapshotRequest = (snapshot.json?.adjustments ?? []).find((row) => row.id === "ac000000-0000-4000-8000-000000000001");
  assert(snapshotRequest?.status === "waiting", "historical adjustment request identity was lost from the snapshot");
  const pullA = await rpc(env, kioskToken, "sync_pull", { p_cursor: 0 });
  const pullB = await rpc(env, secondToken, "sync_pull", { p_cursor: 0 });
  assert(pullA.status === 200 && pullB.status === 200, "historical kiosks could not pull after upgrade");
  assert((pullA.json?.commands ?? []).some((row) => row.id === "bc000000-0000-4000-8000-000000000001"), "historical broadcast command disappeared from kiosk A pull");
  assert((pullB.json?.commands ?? []).some((row) => row.id === "bc000000-0000-4000-8000-000000000001"), "historical broadcast command disappeared from kiosk B pull");
  const ackB = await rpc(env, secondToken, "sync_ack", { p_command_ids: ["bc000000-0000-4000-8000-000000000001"] });
  assert(ackB.status === 200 && ackB.json?.ok === true, "kiosk B could not acknowledge the historical broadcast command");
  const missingAck = await rpc(env, secondToken, "sync_ack", { p_command_ids: [crypto.randomUUID()] });
  assert(missingAck.status === 401 || missingAck.status === 403, `ineligible acknowledgement returned ${missingAck.status}`);
  const push = await rpc(env, kioskToken, "sync_push", { p_events: [] });
  assert(push.status === 200 && push.json?.ok === true, "historical kiosk push was refused after upgrade");

  const adminStatus = await rpc(env, adminToken, "sync_business_status");
  assert(adminStatus.status === 200 && adminStatus.json?.unknown_device === true, "missing declarations did not leave business status unknown after upgrade");
  assert(adminStatus.json?.business_synced === false, "missing declarations were treated as business-wide synced after upgrade");
  const declare = await rpc(env, kioskToken, "sync_declare_queue", {
    p_declaration: {
      generation: 2,
      declaration_seq: 1,
      business_date: "2026-12-20",
      close_attempt: 1,
      last_applied_seq: 4,
      last_acked_seq: 1,
      pending_count: 0,
      rejected_count: 0,
      held_count: 0,
      conflict_count: 0,
    },
  });
  assert(declare.status === 200 && declare.json?.ok === true, `historical kiosk declaration failed after upgrade (${declare.status})`);
  const conflicts = await rpc(env, adminToken, "admin_stock_conflicts");
  assert(conflicts.status === 200 && Array.isArray(conflicts.json), "administrator conflict list failed after upgrade");
  const staffConflicts = await rpc(env, staffToken, "admin_stock_conflicts");
  assert(staffConflicts.status === 401 || staffConflicts.status === 403, `staff conflict list returned ${staffConflicts.status}`);

  const afterKiosk = await verify.query(`
    select generation, last_applied_seq, auth_user_id, device_class, activation_state, origin_enabled
    from public.kiosk_devices where id = '5c000000-0000-4000-8000-000000000003'
  `);
  const afterBalance = await verify.query(`select quantity, inventory_revision from public.stock_balances where product_id = '6c000000-0000-4000-8000-000000000001'`);
  const afterEvent = await verify.query(`select payload_hash, device_seq from public.applied_events where event_id = '9c000000-0000-4000-8000-000000000001'`);
  const afterRequest = await verify.query(`select status, applied_event_id from public.adjustment_requests where id = 'ac000000-0000-4000-8000-000000000001'`);
  const afterReceiptA = await verify.query(`
    select command_id from public.sync_command_receipts
    where device_id = '5c000000-0000-4000-8000-000000000003'
      and command_id = 'bc000000-0000-4000-8000-000000000001'
  `);
  await verify.end();

  assert(Number(afterKiosk.rows[0]?.generation) === 2, "authorization checks changed the device generation");
  assert(Number(afterKiosk.rows[0]?.last_applied_seq) === 4, "authorization checks changed the device sequence");
  assert(afterKiosk.rows[0]?.auth_user_id === kioskUserId, "authorization checks changed the authentication binding");
  assert(afterKiosk.rows[0]?.device_class === "windows_kiosk" && afterKiosk.rows[0]?.activation_state === "active" && afterKiosk.rows[0]?.origin_enabled === true, "authorization checks changed the historical kiosk classification");
  assert(Number(afterBalance.rows[0]?.quantity) === 7, "authorization checks changed the stock balance");
  assert(Number(afterBalance.rows[0]?.inventory_revision) === 3, "authorization checks changed the inventory revision");
  assert(afterEvent.rows[0]?.payload_hash === "batch1-hash", "authorization checks changed an applied event identity");
  assert(Number(afterEvent.rows[0]?.device_seq) === 4, "authorization checks changed an applied sequence");
  assert(afterRequest.rows[0]?.status === "waiting" && afterRequest.rows[0]?.applied_event_id == null, "authorization checks applied the historical waiting request");
  assert(afterReceiptA.rows.length === 1, "authorization checks lost the historical command receipt");

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after upgrade verification failed.");
  }
  console.log("Batch 1 populated M4.1-schema upgrade, preservation, authorization, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Batch 1 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
