import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const root = process.cwd();
const laterMigrations = [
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
    throw new Error(`Item 7.1 migration hold conflicts with the live ${name} file.`);
  }
}

function holdMigrations() {
  for (const name of laterMigrations) {
    const live = livePath(name);
    const held = holdPath(name);
    if (!fs.existsSync(live)) {
      throw new Error(`Item 7.1 upgrade verification is blocked. ${name} is missing.`);
    }
    if (fs.existsSync(held)) {
      throw new Error(`Item 7.1 upgrade verification is blocked. A previous hold of ${name} is still present.`);
    }
    fs.renameSync(live, held);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

restoreMigrations();
for (const name of laterMigrations) {
  if (!fs.existsSync(livePath(name))) {
    console.error(`Item 7.1 upgrade verification is blocked. ${name} is missing.`);
    process.exit(2);
  }
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Item 7.1 upgrade verification is blocked. Docker is not available.");
  process.exit(2);
}

try {
  holdMigrations();
  if (run("npx", ["supabase", "start"]) !== 0) {
    throw new Error("Local Supabase did not start.");
  }
  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("The pre-Item-7.1 local reset failed.");
  }

  const status = capture("npx", ["supabase", "status", "-o", "env"]);
  if (status.status !== 0) throw new Error("Local Supabase status failed.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  if (!env.dbUrl) throw new Error("Local database URL is missing.");

  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  await client.query("begin");
  const missing = await client.query(`
    select proname from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'confirm_attendance_shift'
  `);
  assert(missing.rows.length === 0, "the pre-Item-7.1 schema already contains attendance confirmation");
  await client.query("select set_config('app.stock_write', 'on', true)");
  await client.query(`
    insert into public.products (id, sku, status, name, source_label, base_unit, location_id, selling_price_centavos, record_version)
    values ('6e171100-0000-4000-8000-000000000011', 'SYL-07111', 'active', 'Item 71 upgrade crackers', 'Item 71 upgrade crackers', 'piece', '10000000-0000-4000-8000-000000000001', 1200, 1)
  `);
  await client.query(`
    insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
    values ('6e171100-0000-4000-8000-000000000011', 6, true, 1)
  `);
  await client.query(`
    insert into public.stock_batches (id, product_id, quantity)
    values ('7e171100-0000-4000-8000-000000000011', '6e171100-0000-4000-8000-000000000011', 6)
  `);
  await client.query("select set_config('app.stock_write', 'off', true)");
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

  const verify = new pg.Client({ connectionString: env.dbUrl });
  await verify.connect();
  const counted = await verify.query(`select quantity, has_baseline from public.stock_balances where product_id = '6e171100-0000-4000-8000-000000000011'`);
  const confirmFn = await verify.query(`
    select proname from pg_proc
    join pg_namespace on pg_namespace.oid = pg_proc.pronamespace
    where nspname = 'public' and proname = 'confirm_attendance_shift'
  `);
  const table = await verify.query(`select to_regclass('public.attendance_confirmations') as name`);
  assert(Number(counted.rows[0]?.quantity) === 6 && counted.rows[0]?.has_baseline === true, "upgrade changed the counted stock balance");
  assert(confirmFn.rows.length === 1, "upgrade did not add attendance confirmation");
  assert(table.rows[0]?.name === "attendance_confirmations", "upgrade did not add the confirmation table");
  await verify.end();

  if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
    throw new Error("Disposable local cleanup reset after Item 7.1 upgrade verification failed.");
  }
  console.log("Item 7.1 populated Item 7 schema upgrade, confirmation schema, counted-stock preservation, and disposable local cleanup reset passed.");
} catch (error) {
  restoreMigrations();
  console.error(error instanceof Error ? error.message : "Item 7.1 upgrade verification failed.");
  process.exit(1);
} finally {
  restoreMigrations();
}
