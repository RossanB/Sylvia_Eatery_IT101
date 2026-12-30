import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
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
    throw new Error(`Batch 2.1 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of laterMigrations) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Batch 2.1 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Batch 2.1 upgrade verification is blocked. A previous hold of ${name} is still present.`);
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
    console.error(`Batch 2.1 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Batch 2.1 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `b21-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `b21-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `b21-kiosk-${crypto.randomUUID()}@example.test`;
const secondEmail = `b21-kiosk-b-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Batch-2.1 local reset failed.");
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
    where nspname = 'public' and proname = 'sync_generation_outcomes'
  `);
  assert(later.rows.length === 0, "the pre-Batch-2.1 schema already contains generation outcomes");
  const batch2 = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'admin_issue_generation'
  `);
  assert(batch2.rows.length === 1, "the pre-Batch-2.1 schema is missing published Batch 2 generation issuance");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3b210000-0000-4000-8000-000000000011', $1, 'admin', 'Batch 2.1 owner'),
       ('3b210000-0000-4000-8000-000000000012', $2, 'staff', 'Batch 2.1 cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4b210000-0000-4000-8000-000000000011', '3b210000-0000-4000-8000-000000000011'),
      ('4b210000-0000-4000-8000-000000000012', '3b210000-0000-4000-8000-000000000012')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled, database_id)
     values
       ('5b210000-0000-4000-8000-000000000013', $1, 'Batch 2.1 kiosk A', 1, 0, 'windows_kiosk', 'active', true, 'db210000-0000-4000-8000-000000000001'),
       ('5b210000-0000-4000-8000-000000000014', $2, 'Batch 2.1 kiosk B', 1, 0, 'windows_kiosk', 'active', true, 'db210000-0000-4000-8000-000000000002')`,
    [kioskUserId, secondUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6b210000-0000-4000-8000-000000000011', 'SYL-00941', 'active', 'Batch 2.1 counted crackers', 'Batch 2.1 counted crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6b210000-0000-4000-8000-000000000011', 4, true, 1)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7b210000-0000-4000-8000-000000000011', '6b210000-0000-4000-8000-000000000011', 4)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
    values ('2026-12-21', 'closed', 'synced', '{}'::jsonb, 2)
  `);
  await client.query("commit");
  await client.end();

  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const secondToken = await signIn(env, secondEmail, password, secondUserId);
  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const declaration = (seq) => ({
    generation: 1,
    declaration_seq: seq,
    business_date: "2026-12-21",
    close_attempt: 2,
    last_applied_seq: 0,
    last_acked_seq: 0,
    pending_count: 0,
    rejected_count: 0,
    held_count: 0,
    conflict_count: 0,
  });
  const declareA = await rpc(env, kioskToken, "sync_declare_queue", { p_declaration: declaration(1) });
  const declareB = await rpc(env, secondToken, "sync_declare_queue", { p_declaration: declaration(1) });
  assert(declareA.json?.ok === true && declareB.json?.ok === true, "pre-upgrade declarations were refused");
  const confirmed = await rpc(env, adminToken, "sync_business_status", { p_business_date: "2026-12-21" });
  assert(confirmed.json?.business_synced === true, "the pre-upgrade closed day was not confirmed");

  restoreMigrations();
  const apply = new pg.Client({ connectionString: env.dbUrl });
  await apply.connect();
  try {
    for (const name of laterMigrations) {
      await apply.query(fs.readFileSync(livePath(name), "utf8"));
    }
    await apply.query("notify pgrst, 'reload schema'");
  } finally {
    await apply.end();
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const preserved = await verify.query(`select count(*)::int as n, count(*) filter (where superseded_at is null)::int as current from public.business_sync_confirmations where business_date = '2026-12-21'`);
  const counted = await verify.query(`select quantity, inventory_revision, has_baseline from public.stock_balances where product_id = '6b210000-0000-4000-8000-000000000011'`);
  const closed = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-21'`);
  assert(preserved.rows[0].n === 1 && preserved.rows[0].current === 1, "upgrade changed the historical confirmation");
  assert(Number(counted.rows[0]?.quantity) === 4 && counted.rows[0]?.has_baseline === true, "upgrade changed the counted stock balance");
  assert(closed.rows[0]?.day_status === "closed" && closed.rows[0]?.sync_status === "synced", "upgrade changed the historical closing labels");
  await verify.end();
  if (run("npx", ["supabase", "stop"]) !== 0) {
    throw new Error("The local database restart stop failed.");
  }
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("The local database restart start failed.");
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const restarted = new pg.Client({ connectionString: env.dbUrl });
  await restarted.connect();
  const persisted = await restarted.query(`select count(*)::int as n, count(*) filter (where superseded_at is null)::int as current from public.business_sync_confirmations where business_date = '2026-12-21'`);
  assert(persisted.rows[0].n === 1 && persisted.rows[0].current === 1, "database restart lost the historical confirmation");
  await restarted.end();
  const afterRestart = new pg.Client({ connectionString: env.dbUrl });
  await afterRestart.connect();

  const late = await rpc(env, kioskToken, "sync_push", {
    p_events: [{
      event_id: "8b210000-0000-4000-8000-000000000011",
      generation: 1,
      device_seq: 1,
      payload_version: 1,
      schema_version: 1,
      created_at: "2026-12-21T16:30:00Z",
      type: "stock_receipt",
      actor_profile_id: "3b210000-0000-4000-8000-000000000012",
      payload: { product_id: "6b210000-0000-4000-8000-000000000011", quantity: 1, note: "upgrade late receipt" },
    }],
  });
  assert(late.json?.results?.[0]?.status === "applied", "upgraded late receipt was not applied");
  const superseded = await afterRestart.query(`select superseded_at from public.business_sync_confirmations where business_date = '2026-12-21'`);
  assert(superseded.rows[0]?.superseded_at, "upgraded late receipt did not persist supersession without a status read");
  const outcomes = await rpc(env, kioskToken, "sync_generation_outcomes", {
    p_generation: 1,
    p_events: [{ event_id: "8b210000-0000-4000-8000-000000000011", device_seq: 1, payload_hash: late.json?.results?.[0]?.payload_hash }],
  });
  assert(outcomes.status >= 400 && /stale_generation/.test(outcomes.text), "current-generation outcomes were accepted after upgrade");
  await afterRestart.query(`update public.kiosk_devices set generation = 2, last_applied_seq = 0 where id = '5b210000-0000-4000-8000-000000000013'`);
  const oldOutcomes = await rpc(env, kioskToken, "sync_generation_outcomes", {
    p_generation: 1,
    p_events: [{ event_id: "8b210000-0000-4000-8000-000000000011", device_seq: 1, payload_hash: late.json?.results?.[0]?.payload_hash }],
  });
  assert(oldOutcomes.json?.results?.[0]?.outcome === "applied", "upgraded device could not read the committed old-generation outcome");
  await afterRestart.end();

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Batch 2.1 upgrade verification failed.");
  }
  console.log("Batch 2.1 populated Batch 2 schema upgrade, preservation, durable supersession, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Batch 2.1 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
