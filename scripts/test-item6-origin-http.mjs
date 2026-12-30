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
const password = `Synthetic-${crypto.randomUUID()}`;

async function request(path, { method = "GET", token = "", body } = {}) {
  const response = await fetch(`${env.apiUrl}${path}`, {
    method,
    headers: {
      apikey: env.anonKey,
      authorization: `Bearer ${token || env.anonKey}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, text, json };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function signIn(email, pass = password) {
  const response = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password: pass }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Sign-in failed (${response.status}).`);
  return body;
}

async function approvePhone(adminToken, phoneToken, label, deviceClass, profileId) {
  const created = await request("/rest/v1/rpc/admin_create_device_registration", {
    method: "POST",
    token: adminToken,
    body: { p_profile_id: profileId, p_device_class: deviceClass, p_label: label },
  });
  assert(created.json?.ok === true, `registration failed (${created.text.slice(0, 300)})`);
  const claimed = await request("/rest/v1/rpc/claim_device_registration", {
    method: "POST", token: phoneToken, body: { p_pairing_code: created.json.pairing_code },
  });
  assert(claimed.json?.ok === true, `claim failed (${claimed.text.slice(0, 300)})`);
  const approved = await request("/rest/v1/rpc/admin_approve_device_registration", {
    method: "POST",
    token: adminToken,
    body: { p_request_id: created.json.request_id, p_device_class: deviceClass, p_profile_id: profileId },
  });
  assert(approved.json?.ok === true, `approval failed (${approved.text.slice(0, 300)})`);
  return approved.json;
}

const admin = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6o-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Item 6 origin HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6o-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 6 origin HTTP cashier",
});
const adminPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6o-admin-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "admin-phone",
  kind: "pending_device", label: "Item 6 origin HTTP admin phone",
});
const staffPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6o-staff-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "staff-phone",
  kind: "pending_device", label: "Item 6 origin HTTP staff phone",
});
const pendingPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6o-pending-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "pending-phone",
  kind: "pending_device", label: "Item 6 origin HTTP pending phone",
});

const adminSession = await signIn(admin.email);
const adminPhoneSession = await signIn(adminPhone.email);
const staffPhoneSession = await signIn(staffPhone.email);
const pendingSession = await signIn(pendingPhone.email);

const adminApproval = await approvePhone(adminSession.access_token, adminPhoneSession.access_token, "HTTP origin admin phone", "admin_android", admin.profileId);
assert(adminApproval.origin_enabled === true, "administrator approval did not enable origin");
const staffApproval = await approvePhone(adminSession.access_token, staffPhoneSession.access_token, "HTTP origin staff phone", "staff_android", staff.profileId);
assert(staffApproval.origin_enabled === true, "staff approval did not enable origin");

const adminDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(adminDataset.json?.dataset === "admin_android" && adminDataset.json?.origin_enabled === true, `origin-enabled admin dataset failed (${adminDataset.text.slice(0, 300)})`);
assert(Array.isArray(adminDataset.json?.costs), "origin-enabled admin dataset omitted costs");
const pull = await request("/rest/v1/rpc/sync_android_pull", { method: "POST", token: adminPhoneSession.access_token, body: { p_cursor: 0 } });
assert(pull.json?.device_id, `origin-enabled admin pull failed (${pull.text.slice(0, 300)})`);
const ack = await request("/rest/v1/rpc/sync_android_ack", { method: "POST", token: adminPhoneSession.access_token, body: { p_command_ids: [] } });
assert(ack.json?.ok === true, `origin-enabled admin ack failed (${ack.text.slice(0, 300)})`);
const access = await request("/rest/v1/rpc/sync_device_access_status", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(access.json?.access === "active" && access.json?.origin_enabled === true, `origin-enabled access status failed (${access.text.slice(0, 300)})`);

const windowsPush = await request("/rest/v1/rpc/sync_push", { method: "POST", token: adminPhoneSession.access_token, body: { p_events: [] } });
assert(windowsPush.status === 401 || windowsPush.status === 403, "administrator Android used the Windows push path");
const originPush = await request("/rest/v1/rpc/sync_android_push", { method: "POST", token: adminPhoneSession.access_token, body: { p_events: [] } });
assert(originPush.json?.ok === true, `origin-enabled administrator Android push failed (${originPush.text.slice(0, 300)})`);
const statusRead = await request("/rest/v1/rpc/sync_business_status", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(statusRead.status === 200 && statusRead.json?.business_date, `origin-enabled administrator business status failed (${statusRead.text.slice(0, 300)})`);

const staffPush = await request("/rest/v1/rpc/sync_android_push", { method: "POST", token: staffPhoneSession.access_token, body: { p_events: [] } });
assert(staffPush.json?.ok === true, `origin-enabled staff Android push failed (${staffPush.text.slice(0, 300)})`);
const staffAdminEvent = await request("/rest/v1/rpc/sync_android_push", {
  method: "POST",
  token: staffPhoneSession.access_token,
  body: { p_events: [{ event_id: crypto.randomUUID(), type: "price_change", actor_profile_id: staff.profileId, device_id: staffApproval.device_id, generation: 1, device_seq: 1, payload_version: 2, schema_version: 1, created_at: new Date().toISOString(), payload: { product_id: crypto.randomUUID(), centavos: 100 } }] },
});
assert(staffAdminEvent.json?.results?.[0]?.reason === "forbidden_event", "staff Android origin accepted a selling-price change");

const pendingDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: pendingSession.access_token, body: {} });
assert(pendingDataset.status === 401 || pendingDataset.status === 403, "an unapproved phone retrieved the administrator dataset");

const client = new pg.Client({ connectionString: env.dbUrl });
await client.connect();
await client.query("update public.kiosk_devices set origin_enabled = false where id = $1", [adminPhone.deviceId]);
const disabledOriginDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(disabledOriginDataset.json?.dataset === "admin_android" && disabledOriginDataset.json?.origin_enabled === false, `origin-disabled admin dataset failed (${disabledOriginDataset.text.slice(0, 300)})`);
const disabledOriginPush = await request("/rest/v1/rpc/sync_android_push", { method: "POST", token: adminPhoneSession.access_token, body: { p_events: [] } });
assert(disabledOriginPush.status >= 400, "origin-disabled administrator Android push was accepted");

await client.query("update public.kiosk_devices set origin_enabled = false, activation_state = 'disabled' where id = $1", [adminPhone.deviceId]);
const disabledDevice = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(disabledDevice.status === 401 || disabledDevice.status === 403, "a disabled administrator phone retrieved the dataset");
await client.query("update public.kiosk_devices set activation_state = 'active', origin_enabled = true where id = $1", [adminPhone.deviceId]);
await client.query("delete from auth.sessions where user_id = $1", [adminPhone.authUserId]);
const staleDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(staleDataset.status === 401 || staleDataset.status === 403, "a stale administrator phone session retrieved the dataset");
await client.end();

console.log("Item 6 origin HTTP checks passed against the local API.");
