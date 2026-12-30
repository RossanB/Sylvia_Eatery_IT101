import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
  "20261227000100_m4_item6_safeguards.sql",
  "20261227000200_m4_item6_origin.sql",
  "20261227000300_m4_item6_catalog.sql",
  "20261227000400_m4_item6_low_stock.sql",
  "20261227000500_m4_item6_alias_unique.sql",
];
const heldAfterItem6 = [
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
  for (const name of [...laterMigrations, ...heldAfterItem6]) {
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
    throw new Error(`Item 6 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of [...laterMigrations, ...heldAfterItem6]) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Item 6 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Item 6 upgrade verification is blocked. A previous hold of ${name} is still present.`);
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
for (const name of [...laterMigrations, ...heldAfterItem6]) {
  if (!fs.existsSync(livePath(name))) {
    console.error(`Item 6 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Item 6 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

const password = `Synthetic-${crypto.randomUUID()}`;
const adminEmail = `item6u-admin-${crypto.randomUUID()}@example.test`;
const staffEmail = `item6u-staff-${crypto.randomUUID()}@example.test`;
const kioskEmail = `item6u-kiosk-${crypto.randomUUID()}@example.test`;
const adminPhoneEmail = `item6u-admin-phone-${crypto.randomUUID()}@example.test`;
const staffPhoneEmail = `item6u-staff-phone-${crypto.randomUUID()}@example.test`;
const pendingEmail = `item6u-pending-${crypto.randomUUID()}@example.test`;

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Item-6 local reset failed.");
  }

  const status = capture("npx", ["supabase", "status", "-o", "env"]);
  if (status.status !== 0) throw new Error("Local Supabase status failed.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  if (!env.dbUrl) throw new Error("Local database URL is missing.");

  const adminUserId = await createAuthUser(env, adminEmail, password);
  const staffUserId = await createAuthUser(env, staffEmail, password);
  const kioskUserId = await createAuthUser(env, kioskEmail, password);
  const adminPhoneUserId = await createAuthUser(env, adminPhoneEmail, password);
  const staffPhoneUserId = await createAuthUser(env, staffPhoneEmail, password);
  const pendingUserId = await createAuthUser(env, pendingEmail, password);

  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  await client.query("begin");
  const originFn = await client.query(`
    select proname
    from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'sync_android_push'
  `);
  assert(originFn.rows.length === 0, "the pre-Item-6 schema already contains Android origin push");
  const item51 = await client.query(`
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'device_registration_requests' and column_name = 'pairing_expires_at'
  `);
  assert(item51.rows.length === 1, "the pre-Item-6 schema is missing published Item 5.1 registration hardening");
  await client.query(
    `insert into public.profiles (id, auth_user_id, role, display_name)
     values
       ('3e161000-0000-4000-8000-000000000011', $1, 'admin', 'Item 6 upgrade owner'),
       ('3e161000-0000-4000-8000-000000000012', $2, 'staff', 'Item 6 upgrade cashier')`,
    [adminUserId, staffUserId],
  );
  await client.query(`
    insert into public.employees (id, profile_id)
    values
      ('4e161000-0000-4000-8000-000000000011', '3e161000-0000-4000-8000-000000000011'),
      ('4e161000-0000-4000-8000-000000000012', '3e161000-0000-4000-8000-000000000012')
  `);
  await client.query(
    `insert into public.kiosk_devices (id, auth_user_id, label, generation, last_applied_seq, device_class, activation_state, origin_enabled, database_id, bound_profile_id, bound_credential_epoch)
     values
       ('5e161000-0000-4000-8000-000000000013', $1, 'Item 6 upgrade kiosk', 1, 0, 'windows_kiosk', 'active', true, 'db161000-0000-4000-8000-000000000001', null, null),
       ('5e161000-0000-4000-8000-000000000014', $2, 'Item 6 upgrade admin phone', 1, 0, 'admin_android', 'active', false, null, '3e161000-0000-4000-8000-000000000011', 1),
       ('5e161000-0000-4000-8000-000000000015', $3, 'Item 6 upgrade staff phone', 1, 0, 'staff_android', 'active', false, null, '3e161000-0000-4000-8000-000000000012', 1),
       ('5e161000-0000-4000-8000-000000000016', $4, 'Item 6 upgrade pending phone', 1, 0, 'unclassified', 'pending', false, null, null, null)`,
    [kioskUserId, adminPhoneUserId, staffPhoneUserId, pendingUserId],
  );
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, record_version)
    values ('6e161000-0000-4000-8000-000000000011', 'SYL-00962', 'active', 'Item 6 upgrade crackers', 'Item 6 upgrade crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6e161000-0000-4000-8000-000000000011', 6, true, 1)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7e161000-0000-4000-8000-000000000011', '6e161000-0000-4000-8000-000000000011', 6)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
  await client.query(`
    insert into public.product_aliases (id, product_id, alias)
    values
      ('8e161000-0000-4000-8000-000000000011', '6e161000-0000-4000-8000-000000000011', 'Upgrade cracker'),
      ('8e161000-0000-4000-8000-000000000012', '6e161000-0000-4000-8000-000000000011', 'upgrade cracker')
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
  const counted = await verify.query(`select quantity, has_baseline from public.stock_balances where product_id = '6e161000-0000-4000-8000-000000000011'`);
  const kiosk = await verify.query(`select device_class, activation_state, origin_enabled from public.kiosk_devices where id = '5e161000-0000-4000-8000-000000000013'`);
  const adminPhone = await verify.query(`select device_class, activation_state, origin_enabled, bound_profile_id from public.kiosk_devices where id = '5e161000-0000-4000-8000-000000000014'`);
  const staffPhone = await verify.query(`select device_class, activation_state, origin_enabled from public.kiosk_devices where id = '5e161000-0000-4000-8000-000000000015'`);
  const pending = await verify.query(`select activation_state, origin_enabled from public.kiosk_devices where id = '5e161000-0000-4000-8000-000000000016'`);
  const aliases = await verify.query(`select count(*)::int as n from public.product_aliases where product_id = '6e161000-0000-4000-8000-000000000011'`);
  const pushFn = await verify.query(`
    select proname from pg_proc join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'sync_android_push'
  `);
  assert(Number(counted.rows[0]?.quantity) === 6 && counted.rows[0]?.has_baseline === true, "upgrade changed the counted stock balance");
  assert(kiosk.rows[0]?.device_class === "windows_kiosk" && kiosk.rows[0]?.origin_enabled === true, "upgrade changed Windows kiosk origin rights");
  assert(adminPhone.rows[0]?.device_class === "admin_android" && adminPhone.rows[0]?.origin_enabled === true, "upgrade did not enable origin on the active administrator phone");
  assert(staffPhone.rows[0]?.origin_enabled === false, "upgrade enabled staff Android origin");
  assert(pending.rows[0]?.activation_state === "pending" && pending.rows[0]?.origin_enabled === false, "upgrade activated a pending phone");
  assert(aliases.rows[0]?.n === 1, "upgrade did not collapse duplicate aliases");
  assert(pushFn.rows.length === 1, "upgrade did not install Android origin push");
  await verify.end();

  const adminToken = await signIn(env, adminEmail, password, adminUserId);
  const staffToken = await signIn(env, staffEmail, password, staffUserId);
  const kioskToken = await signIn(env, kioskEmail, password, kioskUserId);
  const adminPhoneToken = await signIn(env, adminPhoneEmail, password, adminPhoneUserId);
  const staffPhoneToken = await signIn(env, staffPhoneEmail, password, staffPhoneUserId);

  const snapshot = await rpc(env, kioskToken, "sync_snapshot");
  assert(snapshot.json?.device_id === "5e161000-0000-4000-8000-000000000013", "upgraded Windows kiosk snapshot failed");
  const hosted = await rpc(env, adminToken, "hosted_session_status");
  assert(hosted.json?.ok === true, "upgraded administrator hosted session failed");
  const staffHosted = await rpc(env, staffToken, "hosted_session_status");
  assert(staffHosted.json?.ok !== true, "upgraded staff hosted session was accepted");
  const adminDataset = await rpc(env, adminPhoneToken, "sync_admin_android_dataset");
  assert(adminDataset.json?.dataset === "admin_android" && adminDataset.json?.origin_enabled === true, "upgraded administrator phone dataset failed");
  assert(Array.isArray(adminDataset.json?.costs), "upgraded administrator dataset omitted costs");
  const staffDataset = await rpc(env, staffPhoneToken, "sync_staff_android_dataset");
  assert(staffDataset.json?.dataset === "staff_android", "upgraded staff phone dataset failed");
  assert(!JSON.stringify(staffDataset.json).includes("cost_centavos"), "upgraded staff dataset included a cost field");
  const staffPush = await rpc(env, staffPhoneToken, "sync_android_push", { p_events: [] });
  assert(staffPush.status === 401 || staffPush.status === 403, "upgraded staff phone origin push was accepted");
  const aliasRetry = await rpc(env, adminToken, "admin_add_alias", {
    p_product_id: "6e161000-0000-4000-8000-000000000011",
    p_alias: "Upgrade cracker",
  });
  assert(aliasRetry.json?.ok === true, "upgraded alias retry failed");

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Item 6 upgrade verification failed.");
  }
  console.log("Item 6 populated Item 5.1 schema upgrade, preservation, origin authorization, alias uniqueness, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Item 6 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
