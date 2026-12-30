import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const migrationName = "20261221000100_m41_device_classification.sql";
const laterMigrations = [
  "20261221000200_m42_command_isolation.sql",
  "20261221000300_m43_declarations.sql",
  "20261221000400_m44_conflicts_adjustments.sql",
  "20261221000500_m45_counts_openings.sql",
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
const heldMigrations = [migrationName, ...laterMigrations];
const migrationPath = path.join(root, "supabase", "migrations", migrationName);

function livePath(name) {
  return path.join(root, "supabase", "migrations", name);
}

function heldPath(name) {
  return path.join(root, "supabase", `${name}.hold`);
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: true, stdio: "inherit" });
  return result.status ?? 1;
}

function capture(command, args) {
  return spawnSync(command, args, { encoding: "utf8", shell: true });
}

function restoreMigration() {
  for (const name of heldMigrations) {
    const live = livePath(name);
    const held = heldPath(name);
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
    throw new Error(`M4.1 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of heldMigrations) {
    const live = livePath(name);
    const held = heldPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`M4.1 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`M4.1 upgrade verification is blocked. A previous hold of ${name} is still present.`);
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

restoreMigration();
if (!fs.existsSync(migrationPath)) {
  console.error("M4.1 upgrade verification is blocked. The M4.1 migration file is missing.");
  process.exit(2);
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("M4.1 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `upgrade-admin-${crypto.randomUUID()}@example.test`;
const kioskEmail = `upgrade-kiosk-${crypto.randomUUID()}@example.test`;
const revokedEmail = `upgrade-revoked-${crypto.randomUUID()}@example.test`;
const pendingEmail = `upgrade-pending-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-M4.1 local reset failed.");
  }

  const status = capture("npx", ["supabase", "status", "-o", "env"]);
  if (status.status !== 0) throw new Error("Local Supabase status failed.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  if (!env.dbUrl) throw new Error("Local database URL is missing.");

  const adminUserId = await createAuthUser(env, adminEmail, password);
  const kioskUserId = await createAuthUser(env, kioskEmail, password);
  const revokedUserId = await createAuthUser(env, revokedEmail, password);

  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  await client.query("begin");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values ('3e000000-0000-4000-8000-000000000001', $1, 'admin', 'Upgrade owner')`,
    [adminUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values ('4e000000-0000-4000-8000-000000000001', '3e000000-0000-4000-8000-000000000001')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq)
     values
       ('5e000000-0000-4000-8000-000000000002', $1, 'Upgrade kiosk', 2, 4),
       ('5e000000-0000-4000-8000-000000000003', $2, 'Upgrade revoked kiosk', 1, 1)`,
    [kioskUserId, revokedUserId],
  );
  await client.query(`update public.kiosk_devices set revoked_at = now() where id = '5e000000-0000-4000-8000-000000000003'`);
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6e000000-0000-4000-8000-000000000001', 'SYL-00772', 'active', 'Upgrade crackers', 'Upgrade crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6e000000-0000-4000-8000-000000000001', 7, true, 3)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7e000000-0000-4000-8000-000000000001', '6e000000-0000-4000-8000-000000000001', 7)
  `);
  await client.query(`
    insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, note, batch_id, affects_balance)
    values ('8e000000-0000-4000-8000-000000000001', '6e000000-0000-4000-8000-000000000001', '9e000000-0000-4000-8000-000000000001', 'stock_opening', 7, 'set', 'Opening count', '7e000000-0000-4000-8000-000000000001', true)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.applied_events (event_id, device_id, generation, device_seq, event_type, payload_hash)
    values ('9e000000-0000-4000-8000-000000000001', '5e000000-0000-4000-8000-000000000002', 2, 4, 'stock_opening', 'upgrade-hash')
  `);
  await client.query(`
    insert into public.attendance_shifts (id, employee_id, clock_in_at)
    values ('ae000000-0000-4000-8000-000000000001', '4e000000-0000-4000-8000-000000000001', '2026-12-20T00:00:00Z')
  `);
  await client.query(`
    insert into public.closing_days (business_date, day_status, sync_status, checklist)
    values ('2026-12-20', 'closed', 'unsynced', '{}'::jsonb)
  `);
  await client.query(`
    insert into public.sync_commands (id, cursor, command_type, payload, payload_version)
    values ('be000000-0000-4000-8000-000000000001', 1, 'product_upsert', '{"product_id":"6e000000-0000-4000-8000-000000000001"}'::jsonb, 1)
  `);
  await client.query(`
    update public.sync_command_counter set next_cursor = 2 where id = 1
  `);
  await client.query(`
    insert into public.sync_command_receipts (device_id, command_id)
    values ('5e000000-0000-4000-8000-000000000002', 'be000000-0000-4000-8000-000000000001')
  `);
  await client.query("commit");
  await client.end();

  restoreMigration();
  for (const name of laterMigrations) {
    fs.renameSync(livePath(name), heldPath(name));
  }
  const sql = fs.readFileSync(migrationPath, "utf8");
  const apply = new pg.Client({ connectionString: env.dbUrl });
  await apply.connect();
  try {
    await apply.query(sql);
  } finally {
    await apply.end();
  }

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const active = await verify.query(`
    select device_class, activation_state, origin_enabled, generation, last_applied_seq, revoked_at, auth_user_id
    from public.kiosk_devices where id = '5e000000-0000-4000-8000-000000000002'
  `);
  const revoked = await verify.query(`
    select device_class, activation_state, origin_enabled, revoked_at is not null as revoked
    from public.kiosk_devices where id = '5e000000-0000-4000-8000-000000000003'
  `);
  const balance = await verify.query(`select quantity, inventory_revision from public.stock_balances where product_id = '6e000000-0000-4000-8000-000000000001'`);
  const appliedEvent = await verify.query(`select payload_hash, device_seq from public.applied_events where event_id = '9e000000-0000-4000-8000-000000000001'`);
  const shift = await verify.query(`select id from public.attendance_shifts where id = 'ae000000-0000-4000-8000-000000000001'`);
  const closing = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-20'`);
  const receipt = await verify.query(`select command_id from public.sync_command_receipts where device_id = '5e000000-0000-4000-8000-000000000002'`);
  const defaults = await verify.query(`
    select column_name, column_default
    from information_schema.columns
    where table_schema = 'public' and table_name = 'kiosk_devices'
      and column_name in ('device_class', 'activation_state', 'origin_enabled')
    order by column_name
  `);

  assert(active.rows[0]?.device_class === "windows_kiosk", "upgrade did not classify the legitimate kiosk");
  assert(active.rows[0]?.activation_state === "active", "upgrade did not keep the legitimate kiosk active");
  assert(active.rows[0]?.origin_enabled === true, "upgrade did not preserve kiosk origin rights");
  assert(Number(active.rows[0]?.generation) === 2, "upgrade changed the device generation");
  assert(Number(active.rows[0]?.last_applied_seq) === 4, "upgrade changed the device sequence");
  assert(active.rows[0]?.auth_user_id === kioskUserId, "upgrade changed the authentication binding");
  assert(revoked.rows[0]?.device_class === "windows_kiosk", "upgrade lost the revoked kiosk class");
  assert(revoked.rows[0]?.activation_state === "disabled", "upgrade reactivated a revoked kiosk");
  assert(revoked.rows[0]?.origin_enabled === false, "upgrade granted origin rights to a revoked kiosk");
  assert(revoked.rows[0]?.revoked === true, "upgrade cleared revoked_at");
  assert(Number(balance.rows[0]?.quantity) === 7, "upgrade changed the stock balance");
  assert(Number(balance.rows[0]?.inventory_revision) === 3, "upgrade changed the inventory revision");
  assert(appliedEvent.rows[0]?.payload_hash === "upgrade-hash", "upgrade changed an applied event identity");
  assert(Number(appliedEvent.rows[0]?.device_seq) === 4, "upgrade changed an applied sequence");
  assert(shift.rows.length === 1, "upgrade lost the attendance shift");
  assert(closing.rows[0]?.day_status === "closed" && closing.rows[0]?.sync_status === "unsynced", "upgrade changed the closing record");
  assert(receipt.rows.length === 1, "upgrade lost the command receipt");
  assert(defaults.rows.some((row) => row.column_name === "device_class" && String(row.column_default).includes("unclassified")), "fresh default for device_class is not unclassified");
  assert(defaults.rows.some((row) => row.column_name === "activation_state" && String(row.column_default).includes("pending")), "fresh default for activation_state is not pending");
  assert(defaults.rows.some((row) => row.column_name === "origin_enabled" && String(row.column_default).includes("false")), "fresh default for origin_enabled is not false");

  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const kioskSnapshot = await rpc(env, kioskToken, "sync_snapshot");
  assert(kioskSnapshot.status === 200 && kioskSnapshot.json?.device_id === "5e000000-0000-4000-8000-000000000002", "historical active kiosk snapshot was refused after upgrade");
  assert(Number(kioskSnapshot.json?.generation) === 2, "historical active kiosk snapshot changed generation");
  assert(Number(kioskSnapshot.json?.last_applied_seq) === 4, "historical active kiosk snapshot changed sequence");
  const kioskPull = await rpc(env, kioskToken, "sync_pull", { p_cursor: 0 });
  assert(kioskPull.status === 200 && kioskPull.json?.device_id === "5e000000-0000-4000-8000-000000000002", "historical active kiosk pull was refused after upgrade");
  const kioskPush = await rpc(env, kioskToken, "sync_push", { p_events: [] });
  assert(kioskPush.status === 200 && kioskPush.json?.ok === true, "historical active kiosk push was refused after upgrade");

  const revokedToken = await signIn(env, revokedEmail, password, revokedUserId);
  const revokedSnapshot = await rpc(env, revokedToken, "sync_snapshot");
  assert(revokedSnapshot.status === 200 && revokedSnapshot.json?.error === "device_unauthorized", "historical revoked kiosk snapshot was not refused after upgrade");
  const revokedPush = await rpc(env, revokedToken, "sync_push", { p_events: [] });
  assert(revokedPush.status === 401 || revokedPush.status === 403, `historical revoked kiosk push returned ${revokedPush.status}`);

  const pendingUserId = await createAuthUser(env, pendingEmail, password);
  await verify.query(
    `insert into public.kiosk_devices (id, auth_user_id, label)
     values ('5e000000-0000-4000-8000-000000000005', $1, 'Upgrade pending device')`,
    [pendingUserId],
  );
  const pendingRow = await verify.query(`
    select device_class, activation_state, origin_enabled, auth_user_id
    from public.kiosk_devices where id = '5e000000-0000-4000-8000-000000000005'
  `);
  assert(pendingRow.rows[0]?.device_class === "unclassified", "new pending device was not unclassified");
  assert(pendingRow.rows[0]?.activation_state === "pending", "new pending device was not pending");
  assert(pendingRow.rows[0]?.origin_enabled === false, "new pending device was origin-enabled");
  assert(pendingRow.rows[0]?.auth_user_id === pendingUserId, "new pending device Auth binding did not match");
  const pendingToken = await signIn(env, pendingEmail, password, pendingUserId);
  const pendingSnapshot = await rpc(env, pendingToken, "sync_snapshot");
  assert(pendingSnapshot.status === 200 && pendingSnapshot.json?.error === "device_unauthorized", "new pending device snapshot was not refused after upgrade");
  const pendingPull = await rpc(env, pendingToken, "sync_pull", { p_cursor: 0 });
  assert(pendingPull.status === 401 || pendingPull.status === 403, `new pending device pull returned ${pendingPull.status}`);

  const afterActive = await verify.query(`
    select generation, last_applied_seq, auth_user_id, device_class, activation_state, origin_enabled
    from public.kiosk_devices where id = '5e000000-0000-4000-8000-000000000002'
  `);
  const afterBalance = await verify.query(`select quantity, inventory_revision from public.stock_balances where product_id = '6e000000-0000-4000-8000-000000000001'`);
  const afterEvent = await verify.query(`select payload_hash, device_seq from public.applied_events where event_id = '9e000000-0000-4000-8000-000000000001'`);
  const afterShift = await verify.query(`select id from public.attendance_shifts where id = 'ae000000-0000-4000-8000-000000000001'`);
  const afterClosing = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-20'`);
  const afterReceipt = await verify.query(`select command_id from public.sync_command_receipts where device_id = '5e000000-0000-4000-8000-000000000002'`);
  await verify.end();

  assert(Number(afterActive.rows[0]?.generation) === 2, "authorization checks changed the device generation");
  assert(Number(afterActive.rows[0]?.last_applied_seq) === 4, "authorization checks changed the device sequence");
  assert(afterActive.rows[0]?.auth_user_id === kioskUserId, "authorization checks changed the authentication binding");
  assert(afterActive.rows[0]?.device_class === "windows_kiosk" && afterActive.rows[0]?.activation_state === "active" && afterActive.rows[0]?.origin_enabled === true, "authorization checks changed the historical kiosk classification");
  assert(Number(afterBalance.rows[0]?.quantity) === 7, "authorization checks changed the stock balance");
  assert(Number(afterBalance.rows[0]?.inventory_revision) === 3, "authorization checks changed the inventory revision");
  assert(afterEvent.rows[0]?.payload_hash === "upgrade-hash", "authorization checks changed an applied event identity");
  assert(Number(afterEvent.rows[0]?.device_seq) === 4, "authorization checks changed an applied sequence");
  assert(afterShift.rows.length === 1, "authorization checks lost the attendance shift");
  assert(afterClosing.rows[0]?.day_status === "closed" && afterClosing.rows[0]?.sync_status === "unsynced", "authorization checks changed the closing record");
  assert(afterReceipt.rows.length === 1, "authorization checks lost the command receipt");

  restoreMigration();
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after upgrade verification failed.");
  }
  console.log("M4.1 populated-schema upgrade, preservation, authorization, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigration();
  console.error(error instanceof Error ? error.message : "M4.1 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigration();
}
