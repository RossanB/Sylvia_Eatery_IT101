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

async function request(path, { method = "GET", token = "", key = env.anonKey, body } = {}) {
  const response = await fetch(`${env.apiUrl}${path}`, {
    method,
    headers: {
      apikey: key,
      authorization: `Bearer ${token || key}`,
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

const admin = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5c-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Credential HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5c-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Credential HTTP cashier",
});
const phone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5c-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone",
  kind: "pending_device", label: "Credential HTTP phone",
});

const adminSession = await signIn(admin.email);
const staffSession = await signIn(staff.email);
const phoneSession = await signIn(phone.email);

const hosted = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: adminSession.access_token, body: {} });
assert(hosted.json?.ok === true, `hosted session status failed (${hosted.text.slice(0, 300)})`);

const requested = await request("/rest/v1/rpc/request_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_label: "Credential HTTP phone" },
});
assert(requested.json?.ok === true, `phone registration failed (${requested.text.slice(0, 300)})`);
const approved = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_request_id: requested.json.request_id, p_device_class: "staff_android", p_profile_id: staff.profileId },
});
assert(approved.json?.ok === true, `phone approval failed (${approved.text.slice(0, 300)})`);

const datasetBefore = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: phoneSession.access_token, body: {} });
assert(datasetBefore.json?.dataset === "staff_android", `staff dataset failed before password change (${datasetBefore.text.slice(0, 300)})`);

const rotatedPassword = `Synthetic-${crypto.randomUUID()}`;
const passwordChange = await fetch(`${env.apiUrl}/auth/v1/admin/users/${staff.authUserId}`, {
  method: "PUT",
  headers: {
    apikey: env.serviceRoleKey,
    authorization: `Bearer ${env.serviceRoleKey}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ password: rotatedPassword }),
});
assert(passwordChange.ok, "staff password update failed");

const epoch = await request(`/rest/v1/profiles?id=eq.${staff.profileId}&select=credential_epoch`, { token: adminSession.access_token });
assert(epoch.json?.[0]?.credential_epoch === 2, `password change did not advance epoch (${epoch.text})`);

const staleStaff = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: staffSession.access_token, body: {} });
assert(staleStaff.json?.ok !== true, "a stale staff session remained authorized");

const refresh = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=refresh_token`, {
  method: "POST",
  headers: { apikey: env.anonKey, "content-type": "application/json" },
  body: JSON.stringify({ refresh_token: staffSession.refresh_token }),
});
const refreshBody = await refresh.json();
if (refresh.ok && refreshBody.access_token) {
  const refreshed = await request("/rest/v1/products?select=id", { token: refreshBody.access_token });
  assert(refreshed.text === "[]" || refreshed.status === 401 || refreshed.status === 403, `refresh restored staff access (${refreshed.status}: ${refreshed.text.slice(0, 200)})`);
  const refreshedHosted = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: refreshBody.access_token, body: {} });
  assert(refreshedHosted.json?.ok !== true, "refresh restored hosted authorization");
}

const datasetAfter = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: phoneSession.access_token, body: {} });
assert(datasetAfter.status === 401 || datasetAfter.status === 403, `stale staff phone still received a dataset (${datasetAfter.status})`);
const denial = await request("/rest/v1/rpc/sync_device_access_status", { method: "POST", token: phoneSession.access_token, body: {} });
assert(denial.json?.reason === "credential_stale", `stale phone denial was ${denial.text.slice(0, 300)}`);
assert(!denial.text.includes("cost_centavos") && !denial.text.includes("products"), "denial payload included business data");

const recovered = await signIn(staff.email, rotatedPassword);
const rotation = await request("/rest/v1/rpc/record_credential_rotation", { method: "POST", token: recovered.access_token, body: {} });
assert(rotation.json?.credential_epoch === 2, `reauthentication rotation changed epoch unexpectedly (${rotation.text})`);

const adminPassword = `Synthetic-${crypto.randomUUID()}`;
const adminChange = await fetch(`${env.apiUrl}/auth/v1/admin/users/${admin.authUserId}`, {
  method: "PUT",
  headers: {
    apikey: env.serviceRoleKey,
    authorization: `Bearer ${env.serviceRoleKey}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ password: adminPassword }),
});
assert(adminChange.ok, "admin password update failed");
const staleAdmin = await request("/rest/v1/rpc/admin_list_devices", { method: "POST", token: adminSession.access_token, body: {} });
assert(staleAdmin.status === 401 || staleAdmin.status === 403, `stale admin session still listed devices (${staleAdmin.status})`);
const adminRefresh = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=refresh_token`, {
  method: "POST",
  headers: { apikey: env.anonKey, "content-type": "application/json" },
  body: JSON.stringify({ refresh_token: adminSession.refresh_token }),
});
const adminRefreshBody = await adminRefresh.json();
if (adminRefresh.ok && adminRefreshBody.access_token) {
  const refreshedAdmin = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: adminRefreshBody.access_token, body: {} });
  assert(refreshedAdmin.json?.ok !== true, "admin refresh restored a stale session");
}
const adminAgain = await signIn(admin.email, adminPassword);
const hostedAgain = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: adminAgain.access_token, body: {} });
assert(hostedAgain.json?.ok === true, "administrator reauthentication failed");

const revoked = await request("/rest/v1/rpc/admin_revoke_device", {
  method: "POST", token: adminAgain.access_token, body: { p_device_id: phone.deviceId },
});
assert(revoked.json?.ok === true, `revoke failed (${revoked.text.slice(0, 300)})`);
const revokedDataset = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: phoneSession.access_token, body: {} });
assert(revokedDataset.status === 401 || revokedDataset.status === 403, `revoked phone still received a dataset (${revokedDataset.status})`);
const revokedStatus = await request("/rest/v1/rpc/sync_device_access_status", { method: "POST", token: phoneSession.access_token, body: {} });
assert(revokedStatus.json?.reason === "revoked", `revoked phone status was ${revokedStatus.text.slice(0, 300)}`);
assert(!revokedStatus.text.includes("cost_centavos"), "revoked status included a cost field");

console.log("Item 5 credential HTTP checks passed against the local API.");
