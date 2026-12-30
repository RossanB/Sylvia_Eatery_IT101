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
  return { status: response.status, json: text ? JSON.parse(text) : null, text };
}

async function claimedPhone(adminToken, staff, label) {
  const phone = await provisionIdentity({
    apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
    email: `item51-conc-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone",
    kind: "pending_device", label,
  });
  const created = await rpc(adminToken, "admin_create_device_registration", {
    p_profile_id: staff.profileId, p_device_class: "staff_android", p_label: label,
  });
  assert(created.json?.ok === true, `registration failed (${created.text.slice(0, 300)})`);
  const token = await signIn(phone.email);
  const claimed = await rpc(token, "claim_device_registration", { p_pairing_code: created.json.pairing_code });
  assert(claimed.json?.ok === true, `claim failed (${claimed.text.slice(0, 300)})`);
  return { phone, requestId: created.json.request_id, deviceId: claimed.json.device_id };
}

const admin = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-conc-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Item 5.1 concurrent owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item51-conc-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 5.1 concurrent cashier",
});
const adminToken = await signIn(admin.email);

const disableCase = await claimedPhone(adminToken, staff, "Concurrent disable phone");
const [approveDisable, disable] = await Promise.all([
  rpc(adminToken, "admin_approve_device_registration", {
    p_request_id: disableCase.requestId, p_device_class: "staff_android", p_profile_id: staff.profileId,
  }),
  rpc(adminToken, "admin_disable_device", { p_device_id: disableCase.deviceId }),
]);
const client = new pg.Client({ connectionString: env.dbUrl });
await client.connect();
const disableRow = await client.query("select activation_state, origin_enabled, revoked_at from public.kiosk_devices where id = $1", [disableCase.deviceId]);
const disableRequest = await client.query("select status from public.device_registration_requests where id = $1", [disableCase.requestId]);
assert(disable.json?.ok === true, `concurrent disable failed (${disable.text.slice(0, 300)})`);
assert(disableRow.rows[0]?.origin_enabled === false, "concurrent disable enabled origin");
assert(
  (disableRow.rows[0]?.activation_state === "disabled" && disableRequest.rows[0]?.status !== "pending")
    || (approveDisable.json?.ok === true && disableRow.rows[0]?.activation_state === "disabled"),
  `concurrent approval and disablement left an inconsistent state ${JSON.stringify({ approve: approveDisable.json, disable: disable.json, device: disableRow.rows[0], request: disableRequest.rows[0] })}`,
);
assert(disableRow.rows[0]?.activation_state === "disabled", "concurrent approval undid disablement");

const revokeCase = await claimedPhone(adminToken, staff, "Concurrent revoke phone");
const [approveRevoke, revoke] = await Promise.all([
  rpc(adminToken, "admin_approve_device_registration", {
    p_request_id: revokeCase.requestId, p_device_class: "staff_android", p_profile_id: staff.profileId,
  }),
  rpc(adminToken, "admin_revoke_device", { p_device_id: revokeCase.deviceId }),
]);
const revokeRow = await client.query("select activation_state, origin_enabled, revoked_at from public.kiosk_devices where id = $1", [revokeCase.deviceId]);
const revokeRequest = await client.query("select status from public.device_registration_requests where id = $1", [revokeCase.requestId]);
assert(revoke.json?.ok === true, `concurrent revoke failed (${revoke.text.slice(0, 300)})`);
assert(revokeRow.rows[0]?.revoked_at, "concurrent revoke did not revoke the device");
assert(revokeRow.rows[0]?.activation_state === "disabled" && revokeRow.rows[0]?.origin_enabled === false, "concurrent revoke left the device usable");
assert(revokeRequest.rows[0]?.status !== "pending" || approveRevoke.json?.ok !== true, "concurrent revoke left a pending request after approval");
await client.end();

console.log("Item 5.1 concurrent approval, disablement, and revocation checks passed.");
