import { spawnSync } from "node:child_process";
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
  return { status: response.status, text, json: text ? JSON.parse(text) : null };
}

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

const admin = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-admin-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Item 5 HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Item 5 HTTP cashier",
});
const pending = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-device-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Item 5 HTTP device",
  kind: "pending_device",
  label: "HTTP pending phone",
});
const kiosk = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-kiosk-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Item 5 HTTP kiosk",
  kind: "device",
});

const adminToken = await signIn(admin.email);
const staffToken = await signIn(staff.email);
const deviceToken = await signIn(pending.email);
const kioskToken = await signIn(kiosk.email);

const staffApprove = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: staffToken,
  body: { p_request_id: crypto.randomUUID(), p_device_class: "staff_android", p_profile_id: staff.profileId },
});
assert(staffApprove.status === 401 || staffApprove.status === 403, `staff approval returned ${staffApprove.status}`);

const requested = await request("/rest/v1/rpc/request_device_registration", {
  method: "POST",
  token: deviceToken,
  body: { p_label: "HTTP pending phone" },
});
assert(requested.status === 200 && requested.json?.ok === true, `device registration failed (${requested.status}: ${requested.text.slice(0, 300)})`);

const selfApprove = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: deviceToken,
  body: { p_request_id: requested.json.request_id, p_device_class: "admin_android", p_profile_id: admin.profileId },
});
assert(selfApprove.status === 401 || selfApprove.status === 403, `device self-approval returned ${selfApprove.status}`);

const mismatch = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminToken,
  body: { p_request_id: requested.json.request_id, p_device_class: "admin_android", p_profile_id: staff.profileId },
});
assert(mismatch.status === 200 && mismatch.json?.error === "binding_mismatch", `mismatched approval returned ${mismatch.text.slice(0, 300)}`);

const approved = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminToken,
  body: { p_request_id: requested.json.request_id, p_device_class: "staff_android", p_profile_id: staff.profileId },
});
assert(approved.status === 200 && approved.json?.ok === true && approved.json?.origin_enabled === true, `admin approval failed (${approved.status}: ${approved.text.slice(0, 300)})`);

const snapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: deviceToken, body: {} });
assert(snapshot.status === 200 && snapshot.json?.error === "device_unauthorized", `approved Android snapshot returned ${snapshot.text.slice(0, 300)}`);
assert(!snapshot.text.includes("cost_centavos"), "Android snapshot refusal included a cost field");

const kioskSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: kioskToken, body: {} });
assert(kioskSnapshot.status === 200 && kioskSnapshot.json?.device_id === kiosk.deviceId, `Windows kiosk snapshot failed (${kioskSnapshot.status})`);

const person = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST",
  token: staffToken,
  body: { p_label: "HTTP cashier phone" },
});
assert(person.status === 200 && person.json?.ok === true && person.json?.intended_profile_id === staff.profileId, `person registration failed (${person.text.slice(0, 300)})`);
assert(typeof person.json?.pairing_code === "string" && person.json.pairing_code.length > 0, "person registration omitted the pairing code");

const listed = await request("/rest/v1/rpc/admin_list_devices", { method: "POST", token: adminToken, body: {} });
assert(listed.status === 200 && Array.isArray(listed.json), `admin device list failed (${listed.status})`);
assert(listed.text.includes("windows_kiosk"), "admin device list omitted the Windows kiosk");

const staffList = await request("/rest/v1/rpc/admin_list_devices", { method: "POST", token: staffToken, body: {} });
assert(staffList.status === 401 || staffList.status === 403, `staff device list returned ${staffList.status}`);

const staffDevices = await request("/rest/v1/kiosk_devices?select=id,label", { token: staffToken });
assert(staffDevices.status === 200 && staffDevices.text === "[]", `staff device table read returned ${staffDevices.text.slice(0, 200)}`);

console.log("Item 5 registration HTTP checks passed against the local API.");
