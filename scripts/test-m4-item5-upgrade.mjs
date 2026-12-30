import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
  "20261222000100_m4_item5_registration.sql",
  "20261222000200_m4_item5_datasets.sql",
  "20261222000300_m4_item5_credentials.sql",
];
const heldAfterItem5 = [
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
  for (const name of [...laterMigrations, ...heldAfterItem5]) {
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
    throw new Error(`Item 5 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of [...laterMigrations, ...heldAfterItem5]) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Item 5 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Item 5 upgrade verification is blocked. A previous hold of ${name} is still present.`);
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
for (const name of [...laterMigrations, ...heldAfterItem5]) {
  if (!fs.existsSync(livePath(name))) {
    console.error(`Item 5 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Item 5 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `item5u-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `item5u-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `item5u-kiosk-${crypto.randomUUID()}@example.test`;
const phoneEmail = `item5u-phone-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Item-5 local reset failed.");
  }

  const status = capture("npx", ["supabase", "status", "-o", "env"]);
  if (status.status !== 0) throw new Error("Local Supabase status failed.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  if (!env.dbUrl) throw new Error("Local database URL is missing.");

  const adminUserId = await createAuthUser(env, adminEmail, password);
  const staffUserId = await createAuthUser(env, staffEmail, password);
  const kioskUserId = await createAuthUser(env, kioskEmail, password);
  const phoneUserId = await createAuthUser(env, phoneEmail, password);

  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  await client.query("begin");
  const later = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'admin_list_devices'
  `);
  assert(later.rows.length === 0, "the pre-Item-5 schema already contains device registration");
  const batch21 = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'sync_generation_outcomes'
  `);
  assert(batch21.rows.length === 1, "the pre-Item-5 schema is missing published Batch 2.1 generation outcomes");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3e150000-0000-4000-8000-000000000011', $1, 'admin', 'Item 5 upgrade owner'),
       ('3e150000-0000-4000-8000-000000000012', $2, 'staff', 'Item 5 upgrade cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4e150000-0000-4000-8000-000000000011', '3e150000-0000-4000-8000-000000000011'),
      ('4e150000-0000-4000-8000-000000000012', '3e150000-0000-4000-8000-000000000012')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled, database_id)
     values
       ('5e150000-0000-4000-8000-000000000013', $1, 'Item 5 upgrade kiosk', 1, 0, 'windows_kiosk', 'active', true, 'db150000-0000-4000-8000-000000000001'),
       ('5e150000-0000-4000-8000-000000000014', $2, 'Item 5 upgrade pending phone', 1, 0, 'unclassified', 'pending', false, null)`,
    [kioskUserId, phoneUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6e150000-0000-4000-8000-000000000011', 'SYL-00951', 'active', 'Item 5 upgrade crackers', 'Item 5 upgrade crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6e150000-0000-4000-8000-000000000011', 6, true, 1)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7e150000-0000-4000-8000-000000000011', '6e150000-0000-4000-8000-000000000011', 6)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
    values ('2026-12-22', 'closed', 'synced', '{}'::jsonb, 2)
  `);
  await client.query("commit");
  await client.end();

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
  const counted = await verify.query(`select quantity, inventory_revision, has_baseline from public.stock_balances where product_id = '6e150000-0000-4000-8000-000000000011'`);
  const closed = await verify.query(`select day_status, sync_status from public.closing_days where business_date = '2026-12-22'`);
  const kiosk = await verify.query(`select device_class, activation_state, origin_enabled, bound_profile_id from public.kiosk_devices where id = '5e150000-0000-4000-8000-000000000013'`);
  const pending = await verify.query(`select device_class, activation_state, origin_enabled, bound_profile_id from public.kiosk_devices where id = '5e150000-0000-4000-8000-000000000014'`);
  const epoch = await verify.query(`select credentials_changed_at is not null as stamped from public.profiles where id = '3e150000-0000-4000-8000-000000000012'`);
  assert(Number(counted.rows[0]?.quantity) === 6 && counted.rows[0]?.has_baseline === true, "upgrade changed the counted stock balance");
  assert(closed.rows[0]?.day_status === "closed" && closed.rows[0]?.sync_status === "synced", "upgrade changed the historical closing labels");
  assert(kiosk.rows[0]?.device_class === "windows_kiosk" && kiosk.rows[0]?.origin_enabled === true && kiosk.rows[0]?.bound_profile_id === null, "upgrade changed Windows kiosk origin rights");
  assert(pending.rows[0]?.device_class === "unclassified" && pending.rows[0]?.activation_state === "pending" && pending.rows[0]?.origin_enabled === false, "upgrade activated a pending phone");
  assert(epoch.rows[0]?.stamped === true, "upgrade did not stamp credential change times");
  await verify.end();

  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const staffToken = await signIn(env, staffEmail, password, staffUserId);
  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const phoneToken = await signIn(env, phoneEmail, password, phoneUserId);

  const snapshot = await rpc(env, kioskToken, "sync_snapshot");
  assert(snapshot.json?.device_id === "5e150000-0000-4000-8000-000000000013", "upgraded Windows kiosk snapshot failed");
  const hosted = await rpc(env, adminToken, "hosted_session_status");
  assert(hosted.json?.ok === true, "upgraded administrator hosted session failed");
  const staffHosted = await rpc(env, staffToken, "hosted_session_status");
  assert(staffHosted.json?.ok !== true, "upgraded staff hosted session was accepted");
  const requested = await rpc(env, phoneToken, "request_device_registration", { p_label: "Item 5 upgrade pending phone" });
  assert(requested.json?.ok === true, "upgraded pending phone could not request registration");
  const approved = await rpc(env, adminToken, "admin_approve_device_registration", {
    p_request_id: requested.json.request_id,
    p_device_class: "staff_android",
    p_profile_id: "3e150000-0000-4000-8000-000000000012",
  });
  assert(approved.json?.ok === true && approved.json?.origin_enabled === false, "upgraded administrator could not approve the staff phone");
  const dataset = await rpc(env, phoneToken, "sync_staff_android_dataset");
  assert(dataset.json?.dataset === "staff_android", "upgraded staff phone dataset failed");
  assert(!JSON.stringify(dataset.json).includes("cost_centavos"), "upgraded staff dataset included a cost field");
  const staffSnapshot = await rpc(env, phoneToken, "sync_snapshot");
  assert(staffSnapshot.json?.error === "device_unauthorized", "upgraded staff phone received the Windows snapshot");
  assert(!staffSnapshot.text.includes("cost_centavos"), "upgraded staff snapshot refusal included a cost field");

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Item 5 upgrade verification failed.");
  }
  console.log("Item 5 populated Batch 2.4 schema upgrade, preservation, registration, dataset isolation, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Item 5 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
