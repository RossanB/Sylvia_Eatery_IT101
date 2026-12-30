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
  email: `item7-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Item 7 HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item7-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 7 HTTP cashier",
});
const staffPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item7-staff-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "staff-phone",
  kind: "pending_device", label: "Item 7 HTTP staff phone",
});
const adminPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item7-admin-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "admin-phone",
  kind: "pending_device", label: "Item 7 HTTP admin phone",
});

const adminSession = await signIn(admin.email);
const staffSession = await signIn(staff.email);
const staffPhoneSession = await signIn(staffPhone.email);
const adminPhoneSession = await signIn(adminPhone.email);

const staffApproval = await approvePhone(adminSession.access_token, staffPhoneSession.access_token, "HTTP Item 7 staff phone", "staff_android", staff.profileId);
assert(staffApproval.origin_enabled === true, "staff approval did not enable origin");
const adminApproval = await approvePhone(adminSession.access_token, adminPhoneSession.access_token, "HTTP Item 7 admin phone", "admin_android", admin.profileId);
assert(adminApproval.origin_enabled === true, "administrator approval did not enable origin");

const staffPerson = await request("/rest/v1/rpc/android_person_session_status", { method: "POST", token: staffSession.access_token, body: {} });
assert(staffPerson.json?.ok === true && staffPerson.json?.role === "staff", `staff operational session failed (${staffPerson.text.slice(0, 300)})`);
const staffHosted = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: staffSession.access_token, body: {} });
assert(staffHosted.json?.ok !== true, "hosted staff sign-in was accepted");

const staffDataset = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: staffPhoneSession.access_token, body: {} });
assert(staffDataset.json?.dataset === "staff_android" && staffDataset.json?.origin_enabled === true, `staff dataset failed (${staffDataset.text.slice(0, 300)})`);
assert(!JSON.stringify(staffDataset.json).includes("cost_centavos"), "staff dataset included a cost field");
const staffAdminDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: staffPhoneSession.access_token, body: {} });
assert(staffAdminDataset.status === 401 || staffAdminDataset.status === 403, "staff phone retrieved the administrator dataset");

const staffPush = await request("/rest/v1/rpc/sync_android_push", { method: "POST", token: staffPhoneSession.access_token, body: { p_events: [] } });
assert(staffPush.json?.ok === true, `staff origin push failed (${staffPush.text.slice(0, 300)})`);

const adminOnStaff = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: adminPhoneSession.access_token, body: {} });
assert(adminOnStaff.status === 401 || adminOnStaff.status === 403, "administrator phone retrieved the staff dataset");

const client = new pg.Client({ connectionString: env.dbUrl });
await client.connect();
await client.query("update public.kiosk_devices set origin_enabled = false, activation_state = 'disabled' where id = $1", [staffPhone.deviceId]);
const disabledPush = await request("/rest/v1/rpc/sync_android_push", { method: "POST", token: staffPhoneSession.access_token, body: { p_events: [] } });
assert(disabledPush.status === 401 || disabledPush.status === 403, "a disabled staff phone push was accepted");
await client.end();

console.log("Item 7 staff origin HTTP checks passed against the local API.");
