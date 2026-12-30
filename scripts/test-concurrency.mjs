import { spawnSync } from "node:child_process";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
if (status.status !== 0) {
  console.error("Local Supabase is not running.");
  process.exit(1);
}
const env = localApiFromStatus(parseEnvText(status.stdout));
if (!env.dbUrl) throw new Error("Local database URL is missing.");

const client = () => new pg.Client({ connectionString: env.dbUrl });
const setup = client();
await setup.connect();
await setup.query("begin");
await setup.query("select set_config('app.stock_write', 'on', true)");
const product = await setup.query(
  `insert into public.products (name, status, sku, base_unit, location_id, track_stock)
   values ('Synthetic concurrent', 'active', 'SYL-00997', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
);
const productId = product.rows[0].id;
await setup.query(
  `insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision)
   values ($1, 5, true, 1)`,
  [productId]
);
await setup.query(
  `insert into public.stock_batches (id, product_id, quantity, expires_on)
   values ('70000000-0000-4000-8000-000000000001', $1, 5, current_date + 1)`,
  [productId]
);
await setup.query("commit");

const removals = await Promise.all([1, 2, 3, 4].map(async () => {
  const db = client();
  await db.connect();
  try {
    await db.query("begin");
    await db.query(
      `select app_private.apply_outbound($1, $2, 5, 'concurrent', 'stock_damage', '70000000-0000-4000-8000-000000000001')`,
      [crypto.randomUUID(), productId]
    );
    await db.query("commit");
    return "applied";
  } catch {
    await db.query("rollback");
    return "rejected";
  } finally {
    await db.end();
  }
}));
await setup.end();
const check = client();
await check.connect();
const balance = await check.query("select quantity from public.stock_balances where product_id = $1", [productId]);
if (removals.filter((item) => item === "applied").length !== 1 || Number(balance.rows[0].quantity) !== 0) {
  throw new Error(`Concurrent removals ended at ${balance.rows[0]?.quantity}: ${removals.join(",")}`);
}

const left = client();
const right = client();
await left.connect();
await right.connect();
await left.query("begin");
await right.query("begin");
const first = left.query(`select app_private.enqueue_command('restock_checkoff', '{"product_id":"left"}'::jsonb, null)`);
await new Promise((resolve) => setTimeout(resolve, 100));
const second = right.query(`select app_private.enqueue_command('restock_checkoff', '{"product_id":"right"}'::jsonb, null)`);
await new Promise((resolve) => setTimeout(resolve, 100));
const visible = await check.query("select count(*)::int as n from public.sync_commands where payload->>'product_id' in ('left', 'right')");
if (visible.rows[0].n !== 0) throw new Error("An uncommitted command cursor was visible.");
await left.query("commit");
await right.query("commit");
await first;
await second;
const cursors = await check.query(
  `select cursor from public.sync_commands where payload->>'product_id' in ('left', 'right') order by cursor`
);
if (cursors.rows.length !== 2 || Number(cursors.rows[1].cursor) !== Number(cursors.rows[0].cursor) + 1) {
  throw new Error("Command cursors were not contiguous.");
}
await left.end();
await right.end();
await check.end();

const reviewAdmin = "5a200000-0000-4000-8000-0000000000c1";
const reviewProfile = "5a300000-0000-4000-8000-0000000000c1";
const reviewJob = "5a500000-0000-4000-8000-0000000000c1";
const reviewRow = "5a600000-0000-4000-8000-0000000000c1";
const reviewProductA = "5a400000-0000-4000-8000-0000000000c1";
const reviewProductB = "5a400000-0000-4000-8000-0000000000c2";
const reviewSetup = client();
await reviewSetup.connect();
await reviewSetup.query("begin");
await reviewSetup.query("select set_config('app.stock_write', 'on', true)");
await reviewSetup.query(
  `insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change
  ) values (
    '00000000-0000-4000-8000-000000000000', $1, 'authenticated', 'authenticated',
    'phase5a-concurrent@example.test', 'not-a-copied-hash', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''
  ) on conflict (id) do nothing`,
  [reviewAdmin]
);
await reviewSetup.query(
  `insert into public.profiles (id, auth_user_id, role, display_name)
   values ($1, $2, 'admin', 'Concurrent reviewer') on conflict (id) do nothing`,
  [reviewProfile, reviewAdmin]
);
await reviewSetup.query(
  `insert into public.products (id, name, status, sku, base_unit, location_id, track_stock)
   select $1, 'Concurrent crackers', 'active', 'SYL-00995', 'piece', id, true from public.locations where is_default
   on conflict (id) do nothing`,
  [reviewProductA]
);
await reviewSetup.query(
  `insert into public.products (id, name, status, sku, base_unit, location_id, track_stock)
   select $1, 'Concurrent water', 'active', 'SYL-00996', 'piece', id, true from public.locations where is_default
   on conflict (id) do nothing`,
  [reviewProductB]
);
await reviewSetup.query(
  `insert into public.import_jobs (id, source_name, file_hash) values ($1, 'Concurrent', 'phase5a-concurrent') on conflict (id) do nothing`,
  [reviewJob]
);
await reviewSetup.query(
  `insert into public.import_rows (id, job_id, row_number, raw, review_status)
   values ($1, $2, 1, '{"source_name":"Concurrent","source_key":"code:CONCURRENT"}'::jsonb, 'pending')
   on conflict (id) do nothing`,
  [reviewRow, reviewJob]
);
await reviewSetup.query("commit");
await reviewSetup.end();

async function review(action, productId) {
  const db = client();
  await db.connect();
  try {
    const sessionId = crypto.randomUUID();
    await db.query("insert into auth.sessions (id, user_id, created_at, updated_at) values ($1, $2, now(), now())", [sessionId, reviewAdmin]);
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [reviewAdmin]);
    await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: reviewAdmin, role: "authenticated", session_id: sessionId })]);
    await db.query("set role authenticated");
    await db.query("select public.admin_review_import_row($1, $2, $3, 1)", [reviewRow, action, productId]);
    return "applied";
  } catch {
    return "rejected";
  } finally {
    await db.query("reset role").catch(() => undefined);
    await db.end();
  }
}
const raced = await Promise.all([review("link", reviewProductA), review("link", reviewProductB)]);
const reviewCheck = client();
await reviewCheck.connect();
const reviewState = await reviewCheck.query(
  "select review_status, record_version from public.import_rows where id = $1",
  [reviewRow]
);
const reviewMap = await reviewCheck.query(
  "select product_id from public.source_mappings where source_name = 'Concurrent' and external_kind = 'code' and external_value = 'CONCURRENT'"
);
await reviewCheck.end();
if (raced.filter((item) => item === "applied").length !== 1 || Number(reviewState.rows[0].record_version) !== 2) {
  throw new Error(`Concurrent import reviews both changed the row: ${raced.join(",")} version ${reviewState.rows[0]?.record_version}`);
}
if (reviewMap.rows.length !== 1 || ![reviewProductA, reviewProductB].includes(reviewMap.rows[0].product_id)) {
  throw new Error("Concurrent import reviews did not keep one product mapping.");
}
console.log("Concurrency checks passed against the local database.");
