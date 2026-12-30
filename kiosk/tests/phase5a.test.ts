import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { eventHash } from "../canonical.js";

const port = 3188;
const base = `http://127.0.0.1:${port}`;

type Status = { API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string };

function status(): Required<Status> {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as Status;
  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY || !parsed.DB_URL) throw new Error("Local Supabase is not running.");
  if (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost")) throw new Error("Supabase is not local.");
  return parsed as Required<Status>;
}

async function createUser(env: Required<Status>, email: string, password: string): Promise<string> {
  const response = await fetch(`${env.API_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await response.json() as { id?: string };
  if (!response.ok || !body.id) throw new Error(`Auth identity was not created (${response.status}).`);
  return body.id;
}

function startKiosk(dir: string, credential: string): ChildProcess {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: { ...process.env, SYLVIA_DATA_DIR: dir, SYLVIA_KIOSK_PORT: String(port), SYLVIA_DEVICE_CREDENTIAL: credential, SYLVIA_KIOSK_RUNTIME: "test" },
    stdio: "ignore",
  });
}

async function stopKiosk(child: ChildProcess | null): Promise<void> {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function ready(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`);
      if ((await health.json() as { ready?: boolean }).ready) return;
    } catch { /* The process is still opening the database. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The kiosk process did not become ready.");
}

function headers(cookie = ""): Record<string, string> {
  return { origin: base, "x-sylvia-request": "1", "content-type": "application/json", ...(cookie ? { cookie: `sylvia_session=${cookie}` } : {}) };
}

async function signIn(loginName: string): Promise<string> {
  const response = await fetch(`${base}/api/session/sign-in`, { method: "POST", headers: headers(), body: JSON.stringify({ loginName, password: "correct-horse" }) });
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie().join("; ") : response.headers.get("set-cookie") ?? "";
  const match = /sylvia_session=([^;]+)/.exec(raw);
  if (!response.ok || !match?.[1]) throw new Error(`Sign-in failed (${response.status}).`);
  return match[1];
}

async function sync(cookie: string): Promise<void> {
  const response = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
  if (!response.ok) throw new Error(`Sync failed (${response.status}).`);
}

function applyVersion9(db: InstanceType<typeof Database>): void {
  const dir = path.join(process.cwd(), "kiosk", "migrations");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".sql") && name < "0010").sort();
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(dir, file), "utf8"));
    db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
  }
}

function envelope(input: { eventId: string; seq: number; type: string; actor: string; deviceId: string; base: number | null; payload: Record<string, unknown> }): Record<string, unknown> {
  return {
    event_id: input.eventId,
    type: input.type,
    actor_profile_id: input.actor,
    device_id: input.deviceId,
    generation: 1,
    device_seq: input.seq,
    payload_version: 2,
    schema_version: 1,
    base_version: input.base,
    payload: input.payload,
    created_at: "2026-12-19T01:00:00.000Z",
  };
}

function authHeaders(env: Required<Status>, token: string): Record<string, string> {
  return { apikey: env.ANON_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function adminToken(env: Required<Status>, email: string, password: string): Promise<string> {
  const response = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.ANON_KEY, authorization: `Bearer ${env.ANON_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json() as { access_token?: string };
  if (!response.ok || !body.access_token) throw new Error(`Admin sign-in failed (${response.status}).`);
  return body.access_token;
}

test("an upgraded version 9 import review is held, recovered, and followed by one stock event", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5a-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5a-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const deviceDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5a-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5a-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  const productId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const linkedRow = crypto.randomUUID();
  const pendingRow = crypto.randomUUID();
  const rejectedRow = crypto.randomUUID();
  const jobEvent = crypto.randomUUID();
  const rowEvent = crypto.randomUUID();
  const reviewEvent = crypto.randomUUID();
  const stockEvent = crypto.randomUUID();
  const oldRejectedEvent = crypto.randomUUID();
  const operationId = crypto.randomUUID();
  const crackerCode = linkedRow.replaceAll("-", "").slice(0, 12);
  const preservedInbox = crypto.randomUUID();
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5A kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5A owner", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Recovered crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline) values ($1, null, false)", [productId]);
    await client.query("commit");
    const cursor = await client.query("select coalesce(max(cursor), 0)::int as n from public.sync_commands");
    const preservedCursor = String(cursor.rows[0].n);
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));

    const fixture = new Database(path.join(deviceDir, "sylvia.sqlite"));
    applyVersion9(fixture);
    assert.equal((fixture.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 9);
    fixture.prepare("update device_state set device_id = ?, generation = 1, fence_status = 'healthy', bootstrap_completed = 1, acknowledged_seq = 0, last_allocated_seq = 5, security_cursor = ? where id = 1").run(deviceId, preservedCursor);
    fixture.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(profileId, employeeId);
    const verifier = hashPassword("correct-horse");
    storeCredential(fixture, profileId, verifier.salt, verifier.hash);
    grantSyntheticVerifier(fixture, profileId);
    fixture.prepare("insert into products (id, name, status, base_unit, track_stock) values (?, 'Recovered crackers', 'active', 'piece', 1)").run(productId);
    fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(productId);
    fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at) values (?, 'catalog', 'Shelf', 'old.csv', ?, ',', 'ready', 20, 3, 3, '2026-12-19T00:00:00.000Z')").run(jobId, `hash-${jobId}`);
    fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 1, ?, ?, 'mapped', ?, ?, 'linked')").run(linkedRow, jobId, JSON.stringify({ Customer: "Ada Private" }), JSON.stringify({ name: "Crackers" }), productId, `code:${crackerCode}`);
    fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 2, '{}', ?, 'unmatched', null, 'name:water', 'pending')").run(pendingRow, jobId, JSON.stringify({ name: "Water" }));
    fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 3, '{}', ?, 'unmatched', null, 'name:old', 'rejected')").run(rejectedRow, jobId, JSON.stringify({ name: "Old" }));
    fixture.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, 'Shelf', 'code', ?, ?)").run(crypto.randomUUID(), crackerCode, productId);
    const events = [
      envelope({ eventId: jobEvent, seq: 1, type: "import_job_staged", actor: profileId, deviceId, base: null, payload: { job_id: jobId, source_name: "Shelf", file_hash: `hash-${jobId}`, import_type: "catalog" } }),
      envelope({ eventId: rowEvent, seq: 2, type: "import_row_staged", actor: profileId, deviceId, base: null, payload: { row_id: linkedRow, job_id: jobId, row_number: 1, raw: { import_type: "catalog", source_name: "Shelf", source_key: `code:${crackerCode}`, original_name: "Crackers", row_number: 1, match_status: "mapped" } } }),
      envelope({ eventId: reviewEvent, seq: 3, type: "import_row_reviewed", actor: profileId, deviceId, base: null, payload: { row_id: linkedRow, job_id: jobId, action: "link", product_id: productId, import_type: "catalog" } }),
      envelope({ eventId: stockEvent, seq: 4, type: "stock_receipt", actor: profileId, deviceId, base: null, payload: { product_id: productId, quantity: 2, note: "Delivery", line_id: crypto.randomUUID() } }),
      envelope({ eventId: oldRejectedEvent, seq: 5, type: "import_row_reviewed", actor: profileId, deviceId, base: null, payload: { row_id: rejectedRow, job_id: jobId, action: "reject", import_type: "catalog" } }),
    ];
    const insertEvent = fixture.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, base_version, payload, payload_hash, created_at, status) values (?, ?, ?, ?, 2, ?, ?, ?, '2026-12-19T01:00:00.000Z', ?)");
    for (const event of events) {
      insertEvent.run(event.event_id, crypto.randomUUID(), event.device_seq, event.type, event.base_version, JSON.stringify(event), eventHash(event), event.event_id === oldRejectedEvent ? "rejected" : "pending");
    }
    const reviewPayload = JSON.stringify(events[2]);
    const reviewHash = eventHash(events[2]);
    const rejectedPayload = JSON.stringify(events[4]);
    fixture.prepare("insert into operation_results (operation_id, actor_id, payload_hash, result_json) values (?, ?, 'preserved-hash', '{\"ok\":true}')").run(operationId, profileId);
    fixture.prepare("insert into inbox (id, received_at) values (?, '2026-12-19T00:00:00.000Z')").run(preservedInbox);
    fixture.prepare("insert into command_cursors (name, cursor) values ('main', ?)").run(preservedCursor);
    fixture.close();

    child = startKiosk(deviceDir, credentialPath);
    await ready();
    const upgraded = new Database(path.join(deviceDir, "sylvia.sqlite"));
    assert.equal((upgraded.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 16);
    assert.equal((upgraded.prepare("select review_status, record_version from import_rows where id = ?").get(linkedRow) as { review_status: string; record_version: number }).review_status, "linked");
    assert.equal((upgraded.prepare("select record_version from import_rows where id = ?").get(linkedRow) as { record_version: number }).record_version, 1);
    assert.equal((upgraded.prepare("select review_status from import_rows where id = ?").get(rejectedRow) as { review_status: string }).review_status, "rejected");
    assert.equal((upgraded.prepare("select payload from outbox where event_id = ?").get(reviewEvent) as { payload: string }).payload, reviewPayload);
    assert.equal((upgraded.prepare("select payload_hash from operation_results where operation_id = ?").get(operationId) as { payload_hash: string }).payload_hash, "preserved-hash");
    assert.equal((upgraded.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, preservedCursor);
    assert.equal((upgraded.prepare("select count(*) as n from inbox where id = ?").get(preservedInbox) as { n: number }).n, 1);
    const privatePayloads = (upgraded.prepare("select payload from outbox").all() as Array<{ payload: string }>).map((row) => row.payload).join("\n");
    assert.equal(privatePayloads.includes("Ada Private"), false);
    upgraded.close();

    const cookie = await signIn("owner");
    await sync(cookie);
    const heldDb = new Database(path.join(deviceDir, "sylvia.sqlite"));
    const held = heldDb.prepare("select status, payload, payload_hash from outbox where event_id = ?").get(reviewEvent) as { status: string; payload: string; payload_hash: string | null };
    assert.equal(held.status === "rejected" || held.status === "conflict", true);
    assert.equal(held.payload, reviewPayload);
    assert.equal((heldDb.prepare("select status from outbox where event_id = ?").get(stockEvent) as { status: string }).status, "pending");
    assert.equal((heldDb.prepare("select review_status from import_rows where id = ?").get(linkedRow) as { review_status: string }).review_status, "linked");
    const conflict = heldDb.prepare("select id from sync_conflicts where event_id = ? and status = 'open'").get(reviewEvent) as { id: string };
    heldDb.close();

    await stopKiosk(child);
    child = startKiosk(deviceDir, credentialPath);
    await ready();
    const restarted = new Database(path.join(deviceDir, "sylvia.sqlite"));
    const still = restarted.prepare("select status, payload from outbox where event_id = ?").get(reviewEvent) as { status: string; payload: string };
    assert.equal(still.payload, reviewPayload);
    assert.equal(still.status === "rejected" || still.status === "conflict", true);
    restarted.close();
    const again = await signIn("owner");
    for (const action of ["correct", "void", "accept-remote"] as const) {
      const refused = await fetch(`${base}/api/sync/reconcile`, { method: "POST", headers: headers(again), body: JSON.stringify({ conflictId: conflict.id, reason: "The old actions do not recover an import review", action }) });
      const body = await refused.json() as { held?: boolean };
      assert.equal(body.held, true);
    }
    const token = await adminToken(env, adminEmail, password);
    const rejection = await fetch(`${env.API_URL}/rest/v1/sync_rejections?device_id=eq.${deviceId}&device_seq=eq.3&select=event_id,payload_hash`, { headers: authHeaders(env, token) });
    const rejectionRows = await rejection.json() as Array<{ event_id: string; payload_hash: string }>;
    assert.equal(rejectionRows[0]?.event_id, reviewEvent);
    assert.equal(rejectionRows[0]?.payload_hash, reviewHash);
    const voided = await fetch(`${env.API_URL}/rest/v1/rpc/admin_void_sequence`, {
      method: "POST",
      headers: authHeaders(env, token),
      body: JSON.stringify({ p_device_id: deviceId, p_generation: 1, p_seq: 3, p_reason: "Release the unversioned import review" }),
    });
    const voidBody = await voided.json() as { ok?: boolean };
    assert.equal(voidBody.ok, true);
    const released = await fetch(`${base}/api/sync/reconcile`, {
      method: "POST",
      headers: headers(again),
      body: JSON.stringify({ conflictId: conflict.id, reason: "The cloud confirmed this event and hash", action: "release-unversioned-import-review" }),
    });
    const releasedBody = await released.json() as { held?: boolean };
    assert.equal(releasedBody.held, false);
    const afterRelease = new Database(path.join(deviceDir, "sylvia.sqlite"));
    const releasedEvent = afterRelease.prepare("select status, payload, payload_hash from outbox where event_id = ?").get(reviewEvent) as { status: string; payload: string; payload_hash: string };
    assert.equal(releasedEvent.status, "voided");
    assert.equal(releasedEvent.payload, reviewPayload);
    assert.equal(releasedEvent.payload_hash, reviewHash);
    assert.equal((afterRelease.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(linkedRow) as { review_status: string; record_version: number; draft_id: string }).review_status, "linked");
    assert.equal((afterRelease.prepare("select product_id from source_mappings where external_value = ?").get(crackerCode) as { product_id: string }).product_id, productId);
    afterRelease.close();
    const staleReview = await fetch(`${base}/api/imports/review`, {
      method: "POST",
      headers: headers(again),
      body: JSON.stringify({ operationId: crypto.randomUUID(), rowId: linkedRow, action: "reject", expectedVersion: 1 }),
    });
    assert.equal(staleReview.ok, false);

    const cloudRow = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${linkedRow}&select=review_status,record_version`, { headers: authHeaders(env, token) });
    const cloudRows = await cloudRow.json() as Array<{ review_status: string; record_version: number }>;
    assert.equal(cloudRows[0]?.review_status, "pending");
    const displayedVersion = Number(cloudRows[0]?.record_version);
    const decided = await fetch(`${env.API_URL}/rest/v1/rpc/admin_review_import_row`, {
      method: "POST",
      headers: authHeaders(env, token),
      body: JSON.stringify({ p_row_id: linkedRow, p_action: "link", p_product_id: productId, p_expected_version: displayedVersion }),
    });
    const decidedBody = await decided.json() as { ok?: boolean };
    assert.equal(decidedBody.ok, true);
    await sync(again);
    const followed = new Database(path.join(deviceDir, "sylvia.sqlite"));
    assert.equal((followed.prepare("select status from outbox where event_id = ?").get(stockEvent) as { status: string }).status, "synced");
    assert.equal((followed.prepare("select status, payload from outbox where event_id = ?").get(oldRejectedEvent) as { status: string; payload: string }).status, "rejected");
    assert.equal((followed.prepare("select payload from outbox where event_id = ?").get(oldRejectedEvent) as { payload: string }).payload, rejectedPayload);
    const localDecision = followed.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(linkedRow) as { review_status: string; record_version: number; draft_id: string };
    assert.equal(localDecision.review_status, "linked");
    assert.equal(localDecision.record_version, 1);
    assert.equal(localDecision.draft_id, productId);
    followed.close();
    const movement = await client.query("select count(*)::int as n from public.stock_movements where event_id = $1", [stockEvent]);
    assert.equal(movement.rows[0].n, 1);
    await sync(again);
    const repeated = await client.query("select count(*)::int as n from public.stock_movements where event_id = $1", [stockEvent]);
    assert.equal(repeated.rows[0].n, 1);
    const agreed = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${linkedRow}&select=review_status`, { headers: authHeaders(env, token) });
    const agreedRows = await agreed.json() as Array<{ review_status: string }>;
    assert.equal(agreedRows[0]?.review_status, "linked");
    const mapping = await fetch(`${env.API_URL}/rest/v1/source_mappings?source_name=eq.Shelf&external_value=eq.${crackerCode}&select=product_id`, { headers: authHeaders(env, token) });
    const mappingRows = await mapping.json() as Array<{ product_id: string }>;
    assert.equal(mappingRows[0]?.product_id, productId);

    const state = await fetch(`${base}/api/state`, { headers: headers(again) });
    const stateBody = await state.json() as { imports?: Array<{ rows: Array<{ id: string; recordVersion: number; reviewStatus: string }> }> };
    const shown = stateBody.imports?.flatMap((job) => job.rows).find((row) => row.id === pendingRow);
    assert.equal(shown?.reviewStatus, "pending");
    const reviewed = await fetch(`${base}/api/imports/review`, {
      method: "POST",
      headers: headers(again),
      body: JSON.stringify({ operationId: crypto.randomUUID(), rowId: pendingRow, action: "reject", expectedVersion: shown?.recordVersion }),
    });
    assert.equal(reviewed.ok, true);
    const pendingLocal = new Database(path.join(deviceDir, "sylvia.sqlite"));
    assert.equal((pendingLocal.prepare("select review_status from import_rows where id = ?").get(pendingRow) as { review_status: string }).review_status, "rejected");
    assert.equal((pendingLocal.prepare("select status from outbox where event_id = ?").get(oldRejectedEvent) as { status: string }).status, "rejected");
    pendingLocal.close();
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});

test("an unversioned cloud import command stays unacknowledged until an administrator refuses it", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5b-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5b-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const securityId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const rowId = crypto.randomUUID();
  const commandCode = rowId.replaceAll("-", "").slice(0, 12);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5a-command-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5b-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5A command kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5A command owner", credential_epoch: 1 }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'Command crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("insert into public.import_jobs (id, source_name, file_hash) values ($1, 'Shelf', $2)", [jobId, `command-${jobId}`]);
    await client.query("insert into public.import_rows (id, job_id, row_number, raw) values ($1, $2, 1, $3::jsonb)", [rowId, jobId, JSON.stringify({ source_name: "Shelf", source_key: `code:${commandCode}`, original_name: "Crackers" })]);
    await client.query("commit");
    const cursor = await client.query("select coalesce(max(cursor), 0)::int as n from public.sync_commands");
    const preservedCursor = String(cursor.rows[0].n);
    const command = await client.query(
      "select app_private.enqueue_command('import_row_reviewed', $1::jsonb, null, 1) as id",
      [JSON.stringify({ row_id: rowId, job_id: jobId, action: "link", product_id: productId })],
    );
    const commandId = command.rows[0].id as string;
    const security = await client.query(
      "select app_private.enqueue_command('employee_upsert', $1::jsonb, null, 1) as id",
      [JSON.stringify({ profile_id: securityId, employee_id: securityId, display_name: "Relief cashier", role: "staff", credential_epoch: 1 })],
    );
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
    const fixture = new Database(path.join(dir, "sylvia.sqlite"));
    applyVersion9(fixture);
    fixture.prepare("update device_state set device_id = ?, generation = 1, fence_status = 'healthy', bootstrap_completed = 1, security_cursor = ? where id = 1").run(deviceId, preservedCursor);
    fixture.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(profileId, employeeId);
    const verifier = hashPassword("correct-horse");
    storeCredential(fixture, profileId, verifier.salt, verifier.hash);
    grantSyntheticVerifier(fixture, profileId);
    fixture.prepare("insert into products (id, name, status, base_unit) values (?, 'Command crackers', 'active', 'piece')").run(productId);
    fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at) values (?, 'catalog', 'Shelf', 'command.csv', ?, ',', 'ready', 10, 1, 1, '2026-12-19T00:00:00.000Z')").run(jobId, `command-${jobId}`);
    fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, source_key, review_status) values (?, ?, 1, '{}', ?, 'unmatched', ?, 'pending')").run(rowId, jobId, JSON.stringify({ name: "Crackers" }), `code:${commandCode}`);
    fixture.prepare("insert into command_cursors (name, cursor) values ('main', ?)").run(preservedCursor);
    fixture.close();
    child = startKiosk(dir, credentialPath);
    await ready();
    const cookie = await signIn("owner");
    await sync(cookie);
    const held = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((held.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n, 0);
    assert.equal((held.prepare("select count(*) as n from pending_acks where command_id = ?").get(commandId) as { n: number }).n, 0);
    assert.equal((held.prepare("select review_status from import_rows where id = ?").get(rowId) as { review_status: string }).review_status, "pending");
    assert.equal((held.prepare("select count(*) as n from identities where id = ?").get(securityId) as { n: number }).n, 1);
    const conflict = held.prepare("select id from sync_conflicts where command_id = ? and status = 'open'").get(commandId) as { id: string };
    held.close();
    const token = await adminToken(env, adminEmail, password);
    const cloudRow = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${rowId}&select=id,review_status,record_version`, { headers: authHeaders(env, token) });
    const proof = (await cloudRow.json() as Array<{ id: string; review_status: string; record_version: number }>)[0];
    assert.ok(proof);
    const refused = await fetch(`${base}/api/sync/reconcile`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        conflictId: conflict.id,
        reason: "The command has no version, so it is not applied",
        action: "refuse-unversioned-import-command",
        proof: { rowId: proof.id, reviewStatus: "approved", recordVersion: 99, productId: crypto.randomUUID() },
      }),
    });
    assert.equal((await refused.json() as { held?: boolean }).held, false);
    const after = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((after.prepare("select review_status, record_version from import_rows where id = ?").get(rowId) as { review_status: string; record_version: number }).review_status, "pending");
    assert.equal((after.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n, 0);
    assert.equal((after.prepare("select count(*) as n from pending_acks where command_id = ?").get(commandId) as { n: number }).n, 0);
    const recorded = after.prepare("select cloud_status, cloud_version from command_refusals where command_id = ?").get(commandId) as { cloud_status: string; cloud_version: number };
    assert.equal(recorded.cloud_status, proof.review_status);
    assert.equal(recorded.cloud_version, Number(proof.record_version));
    after.close();
    const receipt = await client.query("select count(*)::int as n from public.sync_command_receipts where command_id = $1", [commandId]);
    assert.equal(receipt.rows[0].n, 0);
    const versioned = await fetch(`${env.API_URL}/rest/v1/rpc/admin_review_import_row`, {
      method: "POST",
      headers: authHeaders(env, token),
      body: JSON.stringify({ p_row_id: rowId, p_action: "link", p_product_id: productId, p_expected_version: Number(proof.record_version) }),
    });
    assert.equal((await versioned.json() as { ok?: boolean }).ok, true);
    await sync(cookie);
    const applied = new Database(path.join(dir, "sylvia.sqlite"));
    const local = applied.prepare("select review_status, draft_id from import_rows where id = ?").get(rowId) as { review_status: string; draft_id: string };
    assert.equal(local.review_status, "linked");
    assert.equal(local.draft_id, productId);
    assert.equal((applied.prepare("select product_id from source_mappings where external_value = ?").get(commandCode) as { product_id: string }).product_id, productId);
    applied.close();
    const cloudAgreed = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${rowId}&select=review_status`, { headers: authHeaders(env, token) });
    assert.equal((await cloudAgreed.json() as Array<{ review_status: string }>)[0]?.review_status, "linked");
    const unacked = await client.query("select count(*)::int as n from public.sync_command_receipts where command_id = $1", [commandId]);
    assert.equal(Number(unacked.rows[0]?.n), 0);
    assert.equal(String(security.rows[0]?.id).length > 0, true);
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});
