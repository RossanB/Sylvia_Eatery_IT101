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

function event(id, seq, type, actor, payload) {
  return {
    event_id: id,
    generation: 1,
    device_seq: seq,
    payload_version: 1,
    schema_version: 1,
    created_at: "2026-12-21T00:00:00Z",
    type,
    actor_profile_id: actor,
    payload,
  };
}

const staff = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b11-staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 1.1 concurrent cashier",
});
const admin = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b11-admin-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Batch 1.1 concurrent owner",
});
const firstDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b11-kiosk-a-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 1.1 concurrent kiosk A",
  kind: "device",
  label: "Batch 1.1 concurrent kiosk A",
});
const secondDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `b11-kiosk-b-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Batch 1.1 concurrent kiosk B",
  kind: "device",
  label: "Batch 1.1 concurrent kiosk B",
});
const firstToken = await signIn(firstDevice.email);
const secondToken = await signIn(secondDevice.email);
const adminToken = await signIn(admin.email);

const setup = new pg.Client({ connectionString: env.dbUrl });
await setup.connect();
await setup.query("begin");
await setup.query("select set_config('app.stock_write', 'on', true)");
const oversellProduct = (await setup.query(
  `insert into public.products (name, status, sku, base_unit, location_id, track_stock)
   values ('Batch 1.1 concurrent oversell', 'active', 'SYL-00891', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
const adjustProduct = (await setup.query(
  `insert into public.products (name, status, sku, base_unit, location_id, track_stock)
   values ('Batch 1.1 concurrent adjust', 'active', 'SYL-00892', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
const countProduct = (await setup.query(
  `insert into public.products (name, status, sku, base_unit, location_id, track_stock)
   values ('Batch 1.1 concurrent count', 'active', 'SYL-00893', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
const openingProduct = (await setup.query(
  `insert into public.products (name, status, sku, base_unit, location_id, track_stock)
   values ('Batch 1.1 concurrent opening', 'active', 'SYL-00894', 'piece', '10000000-0000-4000-8000-000000000001', true)
   returning id`
)).rows[0].id;
await setup.query(`insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 1, true, 1), ($2, 4, true, 1), ($3, 8, true, 1), ($4, null, false, 0)`, [oversellProduct, adjustProduct, countProduct, openingProduct]);
const countBatch = (await setup.query(`insert into public.stock_batches (product_id, quantity) values ($1, 8) returning id`, [countProduct])).rows[0].id;
await setup.query(`insert into public.stock_batches (product_id, quantity) values ($1, 1), ($2, 4)`, [oversellProduct, adjustProduct]);
await setup.query("commit");

async function releaseLosers(results, seq) {
  const devices = [firstDevice.deviceId, secondDevice.deviceId];
  for (let index = 0; index < results.length; index += 1) {
    if (results[index].json?.results?.[0]?.status === "applied") continue;
    const voided = await rpc(adminToken, "admin_void_sequence", {
      p_device_id: devices[index],
      p_generation: 1,
      p_seq: seq,
      p_reason: "Release the losing concurrent head",
    });
    assert(voided.json?.ok === true, `losing concurrent head ${seq} was not voided`);
  }
}

const oversell = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 1, "stock_damage", staff.profileId, { product_id: oversellProduct, quantity: 1, note: "A final unit" })] }),
  rpc(secondToken, "sync_push", { p_events: [event(crypto.randomUUID(), 1, "stock_damage", staff.profileId, { product_id: oversellProduct, quantity: 1, note: "B final unit" })] }),
]);
assert(oversell[0].started < oversell[1].ended && oversell[1].started < oversell[0].ended, "the oversell pushes did not overlap");
const oversellStatuses = oversell.map((item) => item.json?.results?.[0]?.status);
assert(oversellStatuses.filter((item) => item === "applied").length === 1, `oversell winners: ${oversellStatuses.join(",")}`);
assert(oversellStatuses.filter((item) => item === "rejected").length === 1, `oversell losers: ${oversellStatuses.join(",")}`);
const oversellBalance = await setup.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [oversellProduct]);
assert(Number(oversellBalance.rows[0].quantity) === 0, `oversell quantity ended at ${oversellBalance.rows[0].quantity}`);
const oversellConflicts = await setup.query("select count(*)::int as n from public.stock_conflicts where product_id = $1 and status = 'open'", [oversellProduct]);
assert(oversellConflicts.rows[0].n === 1, "the losing oversell was not retained as one open conflict");
await releaseLosers(oversell, 1);

const filed = await rpc(adminToken, "admin_file_adjustment", { p_product_id: adjustProduct, p_delta: -2, p_note: "Concurrent adjustment" });
assert(filed.json?.ok === true && filed.json?.id, "the concurrent adjustment request was not filed");
const requestId = filed.json.id;
const adjustments = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 2, "stock_damage", staff.profileId, { product_id: adjustProduct, quantity: 2, note: "A apply", request_id: requestId })] }),
  rpc(secondToken, "sync_push", { p_events: [event(crypto.randomUUID(), 2, "stock_damage", staff.profileId, { product_id: adjustProduct, quantity: 2, note: "B apply", request_id: requestId })] }),
]);
assert(adjustments[0].started < adjustments[1].ended && adjustments[1].started < adjustments[0].ended, "the adjustment pushes did not overlap");
const adjustmentStatuses = adjustments.map((item) => item.json?.results?.[0]?.status);
assert(adjustmentStatuses.filter((item) => item === "applied").length === 1, `adjustment winners: ${adjustmentStatuses.join(",")}`);
const adjustBalance = await setup.query("select quantity from public.stock_balances where product_id = $1", [adjustProduct]);
assert(Number(adjustBalance.rows[0].quantity) === 2, `adjustment quantity ended at ${adjustBalance.rows[0].quantity}`);
const bound = await setup.query("select applied_event_id, status from public.adjustment_requests where id = $1", [requestId]);
assert(bound.rows[0].status === "accepted" && bound.rows[0].applied_event_id, "the concurrent adjustment was not bound once");
const appliedAdjust = await setup.query("select count(*)::int as n from public.applied_events where event_type = 'stock_damage' and event_id = $1", [bound.rows[0].applied_event_id]);
assert(appliedAdjust.rows[0].n === 1, "the winning adjustment event was not stored once");
await releaseLosers(adjustments, 2);

const counts = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 3, "stock_count_adjustment", staff.profileId, { product_id: countProduct, counted: 6, inventory_revision: 1, batch_id: countBatch, decision: "approved" })] }),
  rpc(secondToken, "sync_push", { p_events: [event(crypto.randomUUID(), 3, "stock_count_adjustment", staff.profileId, { product_id: countProduct, counted: 5, inventory_revision: 1, batch_id: countBatch, decision: "approved" })] }),
]);
assert(counts[0].started < counts[1].ended && counts[1].started < counts[0].ended, "the count pushes did not overlap");
const countStatuses = counts.map((item) => item.json?.results?.[0]?.status);
assert(countStatuses.filter((item) => item === "applied").length === 1, `count winners: ${countStatuses.join(",")}`);
const countBalance = await setup.query("select quantity, inventory_revision from public.stock_balances where product_id = $1", [countProduct]);
assert([5, 6].includes(Number(countBalance.rows[0].quantity)), `count quantity ended at ${countBalance.rows[0].quantity}`);
assert(Number(countBalance.rows[0].inventory_revision) === 2, `count revision ended at ${countBalance.rows[0].inventory_revision}`);
const staleCounts = await setup.query("select count(*)::int as n from public.stock_conflicts where product_id = $1 and reason = 'stale_revision'", [countProduct]);
assert(staleCounts.rows[0].n === 1, "the losing count was not retained as stale_revision evidence");
await releaseLosers(counts, 3);

const openings = await Promise.all([
  rpc(firstToken, "sync_push", { p_events: [event(crypto.randomUUID(), 4, "stock_opening", staff.profileId, { product_id: openingProduct, counted: 7, confirm_zero: false })] }),
  rpc(secondToken, "sync_push", { p_events: [event(crypto.randomUUID(), 4, "stock_opening", staff.profileId, { product_id: openingProduct, counted: 9, confirm_zero: false })] }),
]);
assert(openings[0].started < openings[1].ended && openings[1].started < openings[0].ended, "the opening pushes did not overlap");
const openingStatuses = openings.map((item) => item.json?.results?.[0]?.status);
assert(openingStatuses.filter((item) => item === "applied").length === 1, `opening winners: ${openingStatuses.join(",")}`);
const openingBalance = await setup.query("select quantity, inventory_revision, has_baseline from public.stock_balances where product_id = $1", [openingProduct]);
assert([7, 9].includes(Number(openingBalance.rows[0].quantity)), `opening quantity ended at ${openingBalance.rows[0].quantity}`);
assert(Number(openingBalance.rows[0].inventory_revision) === 1, `opening revision ended at ${openingBalance.rows[0].inventory_revision}`);
assert(openingBalance.rows[0].has_baseline === true, "the winning opening did not set a baseline");
const secondOpenings = await setup.query("select count(*)::int as n from public.stock_conflicts where product_id = $1 and reason = 'second_opening'", [openingProduct]);
assert(secondOpenings.rows[0].n === 1, "the losing opening was not retained as second_opening evidence");

const firstSeq = await setup.query("select last_applied_seq from public.kiosk_devices where id = $1", [firstDevice.deviceId]);
const secondSeq = await setup.query("select last_applied_seq from public.kiosk_devices where id = $1", [secondDevice.deviceId]);
assert(Number(firstSeq.rows[0].last_applied_seq) >= 1 && Number(secondSeq.rows[0].last_applied_seq) >= 1, "a competing device lost its sequence state");
await setup.end();
console.log("Batch 1.1 concurrent sync_push checks passed against authenticated local HTTP.");
