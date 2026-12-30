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

const admin = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Item 5.1 HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 5.1 HTTP cashier",
});
const staffB = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-staff-b-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 5.1 HTTP second cashier",
});
const phone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone",
  kind: "pending_device", label: "Item 5.1 HTTP phone",
});
const phoneB = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-phone-b-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone-b",
  kind: "pending_device", label: "Item 5.1 HTTP second phone",
});
const kiosk = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-kiosk-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "kiosk",
  kind: "device",
});

const adminSession = await signIn(admin.email);
const staffSession = await signIn(staff.email);
const phoneSession = await signIn(phone.email);
const phoneBSession = await signIn(phoneB.email);
const kioskSession = await signIn(kiosk.email);

const hosted = await request("/rest/v1/rpc/hosted_session_status", { method: "POST", token: adminSession.access_token, body: {} });
assert(hosted.json?.ok === true, `current administrator session failed (${hosted.text.slice(0, 300)})`);

const person = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST", token: staffSession.access_token, body: { p_label: "HTTP cashier phone" },
});
assert(person.json?.ok === true && person.json?.pairing_code, `authenticated person registration failed (${person.text.slice(0, 300)})`);

const listed = await request("/rest/v1/rpc/admin_list_device_registrations", { method: "POST", token: adminSession.access_token, body: {} });
const personRow = (listed.json ?? []).find((row) => row.id === person.json.request_id);
assert(personRow?.pairing_expires_at && personRow?.approval_expires_at, "registration list omitted expiration times");
assert(!listed.text.includes(person.json.pairing_code), "registration list included a raw pairing code");

const client = new pg.Client({ connectionString: env.dbUrl });
await client.connect();
await client.query("update public.device_registration_requests set pairing_expires_at = now() - interval '1 minute' where id = $1", [person.json.request_id]);
const expiredClaim = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: person.json.pairing_code },
});
assert(expiredClaim.json?.error === "pairing_expired", `expired pairing returned ${expiredClaim.text.slice(0, 300)}`);

const reissue = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST", token: staffSession.access_token, body: { p_label: "HTTP cashier phone reissued" },
});
assert(reissue.json?.ok === true, `reissued registration failed (${reissue.text.slice(0, 300)})`);
const cancelled = await request("/rest/v1/rpc/admin_cancel_device_registration", {
  method: "POST", token: adminSession.access_token, body: { p_request_id: reissue.json.request_id },
});
assert(cancelled.json?.ok === true, `cancellation failed (${cancelled.text.slice(0, 300)})`);
const reuse = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: reissue.json.pairing_code },
});
assert(reuse.json?.error === "pairing_invalid", `cancelled pairing was reusable (${reuse.text.slice(0, 300)})`);

const created = await request("/rest/v1/rpc/admin_create_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_profile_id: staff.profileId, p_device_class: "staff_android", p_label: "HTTP claimed phone" },
});
assert(created.json?.ok === true, `administrator registration failed (${created.text.slice(0, 300)})`);
const claimed = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: created.json.pairing_code },
});
assert(claimed.json?.ok === true, `claim failed (${claimed.text.slice(0, 300)})`);
const duplicateClaim = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: created.json.pairing_code },
});
assert(duplicateClaim.json?.duplicate === true, `duplicate claim failed (${duplicateClaim.text.slice(0, 300)})`);

const pendingDisable = await request("/rest/v1/rpc/admin_disable_device", {
  method: "POST", token: adminSession.access_token, body: { p_device_id: claimed.json.device_id },
});
assert(pendingDisable.json?.ok === true, `pending disable failed (${pendingDisable.text.slice(0, 300)})`);
const staleApprove = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_request_id: created.json.request_id, p_device_class: "staff_android", p_profile_id: staff.profileId },
});
assert(staleApprove.json?.ok !== true, "approval reactivated a disabled pending device");
const disabledRow = await client.query("select activation_state, origin_enabled from public.kiosk_devices where id = $1", [claimed.json.device_id]);
assert(disabledRow.rows[0]?.activation_state === "disabled" && disabledRow.rows[0]?.origin_enabled === false, "disabled pending device did not stay disabled");

const createdB = await request("/rest/v1/rpc/admin_create_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_profile_id: staffB.profileId, p_device_class: "staff_android", p_label: "HTTP revoke pending phone" },
});
const claimedB = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneBSession.access_token, body: { p_pairing_code: createdB.json.pairing_code },
});
assert(claimedB.json?.ok === true, `second claim failed (${claimedB.text.slice(0, 300)})`);
const pendingRevoke = await request("/rest/v1/rpc/admin_revoke_device", {
  method: "POST", token: adminSession.access_token, body: { p_device_id: claimedB.json.device_id },
});
assert(pendingRevoke.json?.ok === true, `pending revoke failed (${pendingRevoke.text.slice(0, 300)})`);
const revokedApprove = await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_request_id: createdB.json.request_id, p_device_class: "staff_android", p_profile_id: staffB.profileId },
});
assert(revokedApprove.json?.ok !== true, "approval reactivated a revoked pending device");
const revokedRow = await client.query("select revoked_at, activation_state from public.kiosk_devices where id = $1", [claimedB.json.device_id]);
assert(revokedRow.rows[0]?.revoked_at && revokedRow.rows[0]?.activation_state === "disabled", "revoked pending device did not stay revoked");

const firstActive = await request("/rest/v1/rpc/admin_create_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_profile_id: staff.profileId, p_device_class: "staff_android", p_label: "HTTP first staff phone" },
});
const phoneC = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-phone-c-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone-c",
  kind: "pending_device", label: "Item 5.1 HTTP third phone",
});
const phoneCSession = await signIn(phoneC.email);
assert((await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneCSession.access_token, body: { p_pairing_code: firstActive.json.pairing_code },
})).json?.ok === true, "first staff phone claim failed");
assert((await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_request_id: firstActive.json.request_id, p_device_class: "staff_android", p_profile_id: staff.profileId },
})).json?.ok === true, "first staff phone approval failed");

const secondActive = await request("/rest/v1/rpc/admin_create_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_profile_id: staff.profileId, p_device_class: "staff_android", p_label: "HTTP second staff phone" },
});
const phoneD = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-phone-d-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone-d",
  kind: "pending_device", label: "Item 5.1 HTTP fourth phone",
});
const phoneDSession = await signIn(phoneD.email);
assert((await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneDSession.access_token, body: { p_pairing_code: secondActive.json.pairing_code },
})).json?.ok === true, "second staff phone claim failed");
assert((await request("/rest/v1/rpc/admin_approve_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_request_id: secondActive.json.request_id, p_device_class: "staff_android", p_profile_id: staff.profileId },
})).json?.ok === true, "second staff phone approval failed");

const firstDevice = await client.query("select id, activation_state from public.kiosk_devices where auth_user_id = $1", [phoneC.authUserId]);
const secondDevice = await client.query("select id, activation_state, revoked_at from public.kiosk_devices where auth_user_id = $1", [phoneD.authUserId]);
assert(firstDevice.rows[0]?.activation_state === "active" && secondDevice.rows[0]?.activation_state === "active", "multiple devices for one person were not both active");
const badReplace = await request("/rest/v1/rpc/admin_replace_device", {
  method: "POST", token: adminSession.access_token, body: { p_device_id: firstDevice.rows[0].id, p_label: "" },
});
assert(badReplace.json?.error === "label_required", `empty replacement returned ${badReplace.text.slice(0, 300)}`);
const stillActive = await client.query("select activation_state, revoked_at from public.kiosk_devices where id = $1", [firstDevice.rows[0].id]);
assert(stillActive.rows[0]?.activation_state === "active" && stillActive.rows[0]?.revoked_at === null, "failed replacement revoked the current phone");
const otherStill = await client.query("select activation_state, revoked_at from public.kiosk_devices where id = $1", [secondDevice.rows[0].id]);
assert(otherStill.rows[0]?.activation_state === "active" && otherStill.rows[0]?.revoked_at === null, "independent device of the same person was changed");

const staffDataset = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: phoneCSession.access_token, body: {} });
assert(staffDataset.json?.dataset === "staff_android", `staff dataset failed (${staffDataset.text.slice(0, 300)})`);
assert(!staffDataset.text.includes("cost_centavos"), "staff dataset included a cost field");
const adminDataset = await request("/rest/v1/rpc/admin_list_devices", { method: "POST", token: adminSession.access_token, body: {} });
assert(Array.isArray(adminDataset.json), "administrator dataset access failed");

const rotatedPassword = `Synthetic-${crypto.randomUUID()}`;
const passwordChange = await fetch(`${env.apiUrl}/auth/v1/admin/users/${staff.authUserId}`, {
  method: "PUT",
  headers: { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}`, "content-type": "application/json" },
  body: JSON.stringify({ password: rotatedPassword }),
});
assert(passwordChange.ok, "staff password update failed");
const stalePerson = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST", token: staffSession.access_token, body: { p_label: "Stale phone" },
});
assert(stalePerson.status === 401 || stalePerson.status === 403, `stale person session still registered (${stalePerson.status})`);
const refresh = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=refresh_token`, {
  method: "POST",
  headers: { apikey: env.anonKey, "content-type": "application/json" },
  body: JSON.stringify({ refresh_token: staffSession.refresh_token }),
});
const refreshBody = await refresh.json();
if (refresh.ok && refreshBody.access_token) {
  const refreshed = await request("/rest/v1/rpc/request_own_device_registration", {
    method: "POST", token: refreshBody.access_token, body: { p_label: "Refreshed stale phone" },
  });
  assert(refreshed.status === 401 || refreshed.status === 403, `refresh restored a stale person session (${refreshed.status})`);
}
const fresh = await signIn(staff.email, rotatedPassword);
const freshRegister = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST", token: fresh.access_token, body: { p_label: "Fresh phone" },
});
assert(freshRegister.json?.ok === true, `fresh sign-in could not register (${freshRegister.text.slice(0, 300)})`);

const disable = await request("/rest/v1/rpc/admin_disable_employee", {
  method: "POST", token: adminSession.access_token, body: { p_profile_id: staffB.profileId },
});
assert(disable.json?.ok === true, `employee disable failed (${disable.text.slice(0, 300)})`);
const staffBSession = await signIn(staffB.email);
const disabledRegister = await request("/rest/v1/rpc/request_own_device_registration", {
  method: "POST", token: staffBSession.access_token, body: { p_label: "Disabled phone" },
});
assert(disabledRegister.status === 401 || disabledRegister.status === 403, "disabled employee still registered a phone");

const role = await request("/rest/v1/rpc/admin_set_employee_role", {
  method: "POST", token: adminSession.access_token, body: { p_profile_id: staff.profileId, p_role: "admin" },
});
assert(role.json?.ok === true, `role change failed (${role.text.slice(0, 300)})`);

const kioskSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: kioskSession.access_token, body: {} });
assert(kioskSnapshot.json?.device_id === kiosk.deviceId, `Windows kiosk snapshot failed (${kioskSnapshot.text.slice(0, 300)})`);
const origin = await client.query("select origin_enabled from public.kiosk_devices where id = $1", [firstDevice.rows[0].id]);
assert(origin.rows[0]?.origin_enabled === true, "staff approval did not enable authorized origin");
await client.end();

console.log("Item 5.1 HTTP checks passed against the local API.");
