import { spawnSync } from "node:child_process";
import pg from "pg";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";
import { provisionIdentity } from "./provision-auth.mjs";

const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
if (status.status !== 0) {
  console.error("Local Supabase is not running.");
  process.exit(1);
}
const env = localApiFromStatus(parseEnvText(status.stdout));
if (!env.dbUrl) throw new Error("Local database URL is missing.");
const password = `Synthetic-${crypto.randomUUID()}`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function signIn(email) {
  const response = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Sign-in failed (${response.status}).`);
  return body.access_token;
}

async function rpc(token, name, body) {
  const started = Date.now();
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
  return { status: response.status, json: text ? JSON.parse(text) : null, started, ended: Date.now() };
}

function event(id, seq, type, actor, payload, generation = 1) {
  return {
    event_id: id,
    generation,
    device_seq: seq,
    payload_version: 1,
    schema_version: 1,
    created_at: "2026-12-21T16:30:00Z",
    type,
    actor_profile_id: actor,
    payload,
  };
}

function declaration(seq, applied) {
  return {
    generation: 1,
    declaration_seq: seq,
    business_date: "2026-12-18",
    close_attempt: 1,
    last_applied_seq: applied,
    last_acked_seq: applied,
    pending_count: 0,
    rejected_count: 0,
    held_count: 0,
    conflict_count: 0,
  };
}

const staff = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b2-staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2 concurrent cashier",
});
const admin = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b2-admin-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Batch 2 concurrent owner",
});
const firstDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b2-kiosk-a-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2 concurrent kiosk A",
  kind: "device",
  label: "Batch 2 concurrent kiosk A",
});
const secondDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b2-kiosk-b-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2 concurrent kiosk B",
  kind: "device",
  label: "Batch 2 concurrent kiosk B",
});
const firstToken = await signIn(firstDevice.email);
const secondToken = await signIn(secondDevice.email);
const adminToken = await signIn(admin.email);

const setup = new pg.Client({ connectionString: env.dbUrl });
await setup.connect();
await setup.query("begin");
await setup.query("select set_config('app.stock_write', 'on', true)");
const product = (await setup.query(
  `insert into public.products (name, status, base_unit, location_id, track_stock)
   values ('Batch 2 concurrent crackers', 'active', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
await setup.query(`insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 8, true, 1)`, [product]);
await setup.query(`insert into public.stock_batches (product_id, quantity) values ($1, 8)`, [product]);
await setup.query(`
  insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
  values ('2026-12-18', 'closed', 'unsynced', '{}'::jsonb, 1)
  on conflict (business_date) do update set day_status = 'closed', record_version = 1
`);
await setup.query(
  `update public.kiosk_devices
   set origin_enabled = false, activation_state = 'disabled'
   where id not in ($1, $2)
     and device_class in ('windows_kiosk', 'admin_android')
     and activation_state = 'active'
     and origin_enabled`,
  [firstDevice.deviceId, secondDevice.deviceId],
);
await setup.query("commit");

const declareA = await rpc(firstToken, "sync_declare_queue", { p_declaration: declaration(1, 0) });
const declareB = await rpc(secondToken, "sync_declare_queue", { p_declaration: declaration(1, 0) });
assert(declareA.json?.ok === true && declareB.json?.ok === true, "concurrent closing declarations were refused");
const confirmed = await rpc(adminToken, "sync_business_status", { p_business_date: "2026-12-18" });
assert(confirmed.json?.business_synced === true, "the closed day was not confirmed before the late events");

const late = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 1, "stock_receipt", staff.profileId, { product_id: product, quantity: 1, note: "A late receipt" })] }),
  rpc(secondToken, "sync_push", { p_events: [event(crypto.randomUUID(), 1, "stock_receipt", staff.profileId, { product_id: product, quantity: 1, note: "B late receipt" })] }),
]);
assert(late[0].started < late[1].ended && late[1].started < late[0].ended, "the late pushes did not overlap");
assert(late.every((item) => item.json?.results?.[0]?.status === "applied"), `late winners: ${late.map((item) => item.json?.results?.[0]?.status).join(",")}`);
const afterLate = await setup.query("select quantity from public.stock_balances where product_id = $1", [product]);
assert(Number(afterLate.rows[0].quantity) === 10, `late quantity ended at ${afterLate.rows[0].quantity}`);
const day = await setup.query("select day_status from public.closing_days where business_date = '2026-12-18'");
assert(day.rows[0].day_status === "closed", "concurrent late events reopened the closed day");
const superseded = await rpc(adminToken, "sync_business_status", { p_business_date: "2026-12-18" });
assert(superseded.json?.business_synced === false, "concurrent late events kept business sync true");
const history = await setup.query("select count(*)::int as n, count(*) filter (where superseded_at is not null)::int as superseded from public.business_sync_confirmations where business_date = '2026-12-18'");
assert(history.rows[0].n >= 1 && history.rows[0].superseded >= 1, "concurrent late events did not preserve a superseded confirmation");

const issue = await Promise.all([
  rpc(adminToken, "admin_issue_generation", {
    p_device_id: firstDevice.deviceId,
    p_expected_generation: 1,
    p_reason: "Concurrent recovery A",
    p_operation_id: crypto.randomUUID(),
    p_quarantine_ack: true,
  }),
  rpc(adminToken, "admin_issue_generation", {
    p_device_id: firstDevice.deviceId,
    p_expected_generation: 1,
    p_reason: "Concurrent recovery B",
    p_operation_id: crypto.randomUUID(),
    p_quarantine_ack: true,
  }),
]);
assert(issue[0].started < issue[1].ended && issue[1].started < issue[0].ended, "the generation issuance calls did not overlap");
const winners = issue.filter((item) => item.json?.ok === true && item.json?.duplicate !== true);
const losers = issue.filter((item) => item.json?.ok !== true);
assert(winners.length === 1, `generation issuance winners: ${issue.map((item) => JSON.stringify(item.json)).join(" | ")}`);
assert(losers.length === 1 && (losers[0].json?.error === "stale_generation" || losers[0].json?.error === "recovery_conflict"), `generation issuance loser: ${JSON.stringify(losers[0]?.json)}`);
const device = await setup.query("select generation, last_applied_seq from public.kiosk_devices where id = $1", [firstDevice.deviceId]);
assert(Number(device.rows[0].generation) === 2, `generation ended at ${device.rows[0].generation}`);
assert(Number(device.rows[0].last_applied_seq) === 0, "issuance did not reset the current generation sequence");
const recoveries = await setup.query("select count(*)::int as n from public.generation_recoveries where device_id = $1", [firstDevice.deviceId]);
assert(recoveries.rows[0].n === 1, "concurrent issuance wrote more than one recovery row");
await setup.query("delete from public.business_sync_confirmations where business_date = '2026-12-18'");
await setup.query("delete from public.device_declarations where business_date = '2026-12-18'");
await setup.query("delete from public.closing_days where business_date = '2026-12-18'");
await setup.end();
console.log("Batch 2 concurrent late-event and generation-issuance checks passed against authenticated local HTTP.");
