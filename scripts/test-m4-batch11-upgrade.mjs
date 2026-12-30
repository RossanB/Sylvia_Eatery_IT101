import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const migrationName = "20261221000600_m4_batch11_correctness.sql";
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

function migrationPath() {
  return path.join(root, "supabase", "migrations", migrationName);
}

function holdPath() {
  return path.join(root, "supabase", `${migrationName}.hold`);
}

function livePath(name) {
  return path.join(root, "supabase", "migrations", name);
}

function laterHoldPath(name) {
  return path.join(root, "supabase", `${name}.hold`);
}

function restoreMigration() {
  const live = migrationPath();
  const held = holdPath();
  if (fs.existsSync(held)) {
    if (!fs.existsSync(live)) {
      fs.renameSync(held, live);
    } else {
      const current = fs.readFileSync(live);
      const previous = fs.readFileSync(held);
      if (current.equals(previous)) {
        fs.unlinkSync(held);
      } else {
        throw new Error(`Batch 1.1 migration hold conflicts with the live ${migrationName} file.`);
      }
    }
  }
  for (const name of laterMigrations) {
    const laterLive = livePath(name);
    const laterHeld = laterHoldPath(name);
    if (!fs.existsSync(laterHeld)) continue;
    if (!fs.existsSync(laterLive)) {
      fs.renameSync(laterHeld, laterLive);
      continue;
    }
    const current = fs.readFileSync(laterLive);
    const previous = fs.readFileSync(laterHeld);
    if (current.equals(previous)) {
      fs.unlinkSync(laterHeld);
      continue;
    }
    throw new Error(`Batch 1.1 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigration() {
  if (!fs.existsSync(migrationPath())) {
    throw new Error(`Batch 1.1 upgrade verification is blocked. ${migrationName} is missing.`);
  }
  if (fs.existsSync(holdPath())) {
    throw new Error(`Batch 1.1 upgrade verification is blocked. A previous hold of ${migrationName} is still present.`);
  }
  fs.renameSync(migrationPath(), holdPath());
  for (const name of laterMigrations) {
    const laterLive = livePath(name);
    const laterHeld = laterHoldPath(name);
    if (!fs.existsSync(laterLive)) {
      throw new Error(`Batch 1.1 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(laterHeld)) {
      throw new Error(`Batch 1.1 upgrade verification is blocked. A previous hold of ${name} is still present.`);
    }
    fs.renameSync(laterLive, laterHeld);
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

restoreMigration();
if (!fs.existsSync(migrationPath())) {
  console.error(`Batch 1.1 upgrade verification is blocked. ${migrationName} is missing.`);
  process.exit(2);
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Batch 1.1 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `b11-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `b11-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `b11-kiosk-${crypto.randomUUID()}@example.test`;
const secondEmail = `b11-kiosk-b-${crypto.randomUUID()}@example.test`;

try {
  holdMigration();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Batch-1.1 local reset failed.");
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
    where nspname = 'app_private' and proname = 'declaration_sequence_error'
  `);
  assert(later.rows.length === 0, "the pre-Batch-1.1 schema already contains the Batch 1.1 declaration check");
  const batch1 = await client.query(`
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sync_commands' and column_name = 'audience_device_id'
  `);
  assert(batch1.rows.length === 1, "the pre-Batch-1.1 schema is missing published Batch 1 command isolation");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3b110000-0000-4000-8000-000000000001', $1, 'admin', 'Batch 1.1 owner'),
       ('3b110000-0000-4000-8000-000000000002', $2, 'staff', 'Batch 1.1 cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4b110000-0000-4000-8000-000000000001', '3b110000-0000-4000-8000-000000000001'),
      ('4b110000-0000-4000-8000-000000000002', '3b110000-0000-4000-8000-000000000002')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled)
     values
       ('5b110000-0000-4000-8000-000000000003', $1, 'Batch 1.1 kiosk A', 1, 2, 'windows_kiosk', 'active', true),
       ('5b110000-0000-4000-8000-000000000004', $2, 'Batch 1.1 kiosk B', 1, 0, 'windows_kiosk', 'active', true)`,
    [kioskUserId, secondUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6b110000-0000-4000-8000-000000000001', 'SYL-00795', 'active', 'Batch 1.1 crackers', 'Batch 1.1 crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6b110000-0000-4000-8000-000000000001', 7, true, 3)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7b110000-0000-4000-8000-000000000001', '6b110000-0000-4000-8000-000000000001', 7)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.adjustment_requests (id, product_id, quantity_delta, note, status)
    values ('ab110000-0000-4000-8000-000000000001', '6b110000-0000-4000-8000-000000000001', -9, 'Historical waiting request', 'waiting')
  `);
  await client.query(`
    insert into public.sync_commands (id, cursor, command_type, payload, payload_version, audience_device_id)
    values (
      'bb110000-0000-4000-8000-000000000001',
      1,
      'price_change',
      '{"product_id":"6b110000-0000-4000-8000-000000000001","new_centavos":1900}'::jsonb,
      2,
      '5b110000-0000-4000-8000-000000000003'
    )
  `);
  await client.query(`update public.sync_command_counter set next_cursor = 2 where id = 1`);
  await client.query(`
    insert into public.stock_conflicts (
      event_id, device_id, generation, device_seq, payload_hash, product_id,
      requested_quantity, cloud_quantity, inventory_revision, reason, original_quantity, original_product_id
    ) values (
      '8b110000-0000-4000-8000-000000000001',
      '5b110000-0000-4000-8000-000000000004',
      1, 1, 'batch11-hash',
      '6b110000-0000-4000-8000-000000000001',
      9, 7, 3, 'batch_cannot_absorb', 9, '6b110000-0000-4000-8000-000000000001'
    )
  `);
  await client.query("commit");
  await client.end();

  restoreMigration();
  const apply = new pg.Client({ connectionString: env.dbUrl });
  await apply.connect();
  try {
    await apply.query(fs.readFileSync(migrationPath(), "utf8"));
  } finally {
    await apply.end();
  }

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const kiosk = await verify.query(`select last_applied_seq, generation from public.kiosk_devices where id = '5b110000-0000-4000-8000-000000000003'`);
  const balance = await verify.query(`select quantity, inventory_revision from public.stock_balances where product_id = '6b110000-0000-4000-8000-000000000001'`);
  const request = await verify.query(`select status, quantity_delta, applied_event_id from public.adjustment_requests where id = 'ab110000-0000-4000-8000-000000000001'`);
  const conflict = await verify.query(`select status, reason, original_reason, original_payload_hash, original_quantity from public.stock_conflicts where event_id = '8b110000-0000-4000-8000-000000000001'`);
  const command = await verify.query(`select audience_device_id, payload from public.sync_commands where id = 'bb110000-0000-4000-8000-000000000001'`);
  assert(Number(kiosk.rows[0]?.last_applied_seq) === 2, "upgrade changed the historical device sequence");
  assert(Number(balance.rows[0]?.quantity) === 7, "upgrade changed the stock balance");
  assert(request.rows[0]?.status === "waiting" && Number(request.rows[0]?.quantity_delta) === -9 && request.rows[0]?.applied_event_id == null, "upgrade changed the historical waiting adjustment");
  assert(conflict.rows[0]?.status === "open" && conflict.rows[0]?.original_reason === "batch_cannot_absorb", "upgrade lost the historical oversell evidence");
  assert(conflict.rows[0]?.original_payload_hash === "batch11-hash" && Number(conflict.rows[0]?.original_quantity) === 9, "upgrade lost the historical conflict identity");
  assert(command.rows[0]?.audience_device_id === "5b110000-0000-4000-8000-000000000003", "upgrade changed the targeted command audience");

  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const secondToken = await signIn(env, secondEmail, password, secondUserId);
  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const pullA = await rpc(env, kioskToken, "sync_pull", { p_cursor: 0 });
  const pullB = await rpc(env, secondToken, "sync_pull", { p_cursor: 0 });
  const targetedA = (pullA.json?.commands ?? []).find((row) => row.id === "bb110000-0000-4000-8000-000000000001");
  const targetedB = (pullB.json?.commands ?? []).find((row) => row.id === "bb110000-0000-4000-8000-000000000001");
  assert(targetedA?.payload?.new_centavos === 1900 && targetedA?.eligible === true, "upgraded targeted kiosk did not receive the business payload");
  assert(targetedB?.eligible === false && JSON.stringify(targetedB?.payload) === "{}", "upgraded unrelated kiosk received the targeted business payload");
  const declare = await rpc(env, kioskToken, "sync_declare_queue", {
    p_declaration: {
      generation: 1,
      declaration_seq: 1,
      business_date: "2026-12-21",
      close_attempt: 0,
      last_applied_seq: 2,
      last_acked_seq: 2,
      pending_count: 0,
      rejected_count: 0,
      held_count: 0,
      conflict_count: 0,
    },
  });
  assert(declare.status === 200 && declare.json?.ok === true, `historical kiosk declaration failed after Batch 1.1 upgrade (${declare.status}: ${declare.text.slice(0, 200)})`);
  const stale = await rpc(env, kioskToken, "sync_declare_queue", {
    p_declaration: {
      generation: 1,
      declaration_seq: 2,
      business_date: "2026-12-21",
      close_attempt: 0,
      last_applied_seq: 0,
      last_acked_seq: 0,
      pending_count: 0,
      rejected_count: 0,
      held_count: 0,
      conflict_count: 0,
    },
  });
  assert(stale.json?.error === "stale_sequence", "upgraded declaration still accepted stale sequence evidence");
  const resolve = await rpc(env, adminToken, "admin_resolve_stock_conflict", {
    p_conflict_id: (await verify.query(`select id from public.stock_conflicts where event_id = '8b110000-0000-4000-8000-000000000001'`)).rows[0].id,
    p_reason: "Looks fine",
  });
  assert(resolve.json?.error === "unsupported_resolution", "upgraded conflict resolution still accepted a reason alone");
  await verify.end();

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Batch 1.1 upgrade verification failed.");
  }
  console.log("Batch 1.1 populated Batch 1 schema upgrade, preservation, authorization, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigration();
  console.error(error instanceof Error ? error.message : "Batch 1.1 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigration();
}
