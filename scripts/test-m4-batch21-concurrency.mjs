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

function event(id, seq, actor, product, note) {
  return {
    event_id: id,
    generation: 1,
    device_seq: seq,
    payload_version: 1,
    schema_version: 1,
    created_at: "2026-12-21T16:30:00Z",
    type: "stock_receipt",
    actor_profile_id: actor,
    payload: { product_id: product, quantity: 1, note },
  };
}

function declaration(seq, applied) {
  return {
    generation: 1,
    declaration_seq: seq,
    business_date: "2026-12-19",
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
  email: `b21-staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2.1 concurrent cashier",
});
const admin = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b21-admin-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Batch 2.1 concurrent owner",
});
const firstDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b21-kiosk-a-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2.1 concurrent kiosk A",
  kind: "device",
  label: "Batch 2.1 concurrent kiosk A",
});
const secondDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b21-kiosk-b-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 2.1 concurrent kiosk B",
  kind: "device",
  label: "Batch 2.1 concurrent kiosk B",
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
   values ('Batch 2.1 concurrent crackers', 'active', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
await setup.query(`insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 8, true, 1)`, [product]);
await setup.query(`insert into public.stock_batches (product_id, quantity) values ($1, 8)`, [product]);
await setup.query(`
  insert into public.closing_days (business_date, day_status, sync_status, checklist, record_version)
  values ('2026-12-19', 'closed', 'unsynced', '{}'::jsonb, 1)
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
const confirmed = await rpc(adminToken, "sync_business_status", { p_business_date: "2026-12-19" });
assert(confirmed.json?.business_synced === true, "the closed day was not confirmed before the concurrent late event");

const raced = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 1, staff.profileId, product, "Concurrent late receipt")] }),
  rpc(secondToken, "sync_declare_queue", { p_declaration: declaration(2, 0) }),
]);
assert(raced[0].started < raced[1].ended && raced[1].started < raced[0].ended, "the late event and declaration did not overlap");
assert(raced[0].json?.results?.[0]?.status === "applied", `late winner: ${JSON.stringify(raced[0].json)}`);
const afterRace = await setup.query("select count(*)::int as n, count(*) filter (where superseded_at is null)::int as current from public.business_sync_confirmations where business_date = '2026-12-19'");
assert(afterRace.rows[0].n >= 1 && afterRace.rows[0].current === 0, "concurrent late event and declaration reused the obsolete confirmation");
const firstApplied = await setup.query("select last_applied_seq from public.kiosk_devices where id = $1", [firstDevice.deviceId]);
const freshA = await rpc(firstToken, "sync_declare_queue", { p_declaration: declaration(2, Number(firstApplied.rows[0].last_applied_seq)) });
const freshB = await rpc(secondToken, "sync_declare_queue", { p_declaration: declaration(3, 0) });
assert(freshA.json?.ok === true && freshB.json?.ok === true, "fresh declarations after the concurrent late event were refused");
const reconfirmed = await rpc(adminToken, "sync_business_status", { p_business_date: "2026-12-19" });
assert(reconfirmed.json?.business_synced === true, "fresh declarations did not establish a new confirmation");
const history = await setup.query("select count(*)::int as n, count(*) filter (where superseded_at is null)::int as current from public.business_sync_confirmations where business_date = '2026-12-19'");
assert(history.rows[0].current === 1 && history.rows[0].n >= 2, "reconfirmation did not keep a distinct current confirmation");
await setup.query("delete from public.business_sync_confirmations where business_date = '2026-12-19'");
await setup.query("delete from public.device_declarations where business_date = '2026-12-19'");
await setup.query("delete from public.closing_days where business_date = '2026-12-19'");
await setup.end();
console.log("Batch 2.1 concurrent late-event and declaration checks passed against authenticated local HTTP.");
