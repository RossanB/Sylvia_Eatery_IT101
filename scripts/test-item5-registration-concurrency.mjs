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

const adminA = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-admin-a-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Item 5 concurrent owner A",
});
const adminB = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-admin-b-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Item 5 concurrent owner B",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-conc-staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Item 5 concurrent cashier",
});
const pending = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `item5-conc-device-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Item 5 concurrent device",
  kind: "pending_device",
  label: "Concurrent phone",
});

const tokenA = await signIn(adminA.email);
const tokenB = await signIn(adminB.email);
const deviceToken = await signIn(pending.email);
const requested = await rpc(deviceToken, "request_device_registration", { p_label: "Concurrent phone" });
assert(requested.json?.ok === true, `concurrent registration failed (${requested.text.slice(0, 300)})`);

const [first, second] = await Promise.all([
  rpc(tokenA, "admin_approve_device_registration", {
    p_request_id: requested.json.request_id,
    p_device_class: "staff_android",
    p_profile_id: staff.profileId,
  }),
  rpc(tokenB, "admin_approve_device_registration", {
    p_request_id: requested.json.request_id,
    p_device_class: "admin_android",
    p_profile_id: adminA.profileId,
  }),
]);

const outcomes = [first, second];
const successes = outcomes.filter((item) => item.json?.ok === true && item.json?.duplicate !== true);
const conflicts = outcomes.filter((item) => item.json?.ok !== true);
assert(successes.length === 1, `concurrent approval produced ${successes.length} winners: ${first.text} | ${second.text}`);
assert(conflicts.length === 1, `concurrent approval produced ${conflicts.length} refusals: ${first.text} | ${second.text}`);

const listed = await rpc(tokenA, "admin_list_devices", {});
const row = (listed.json ?? []).find((item) => item.id === pending.deviceId);
assert(row, "concurrent approval left the device missing from the administrator list");
assert(row.activation_state === "active", "the winning approval did not activate the device");
assert(
  (row.device_class === "staff_android" && row.bound_profile_id === staff.profileId && row.origin_enabled === true)
    || (row.device_class === "admin_android" && row.bound_profile_id === adminA.profileId && row.origin_enabled === true),
  `concurrent approval stored an unexpected binding ${JSON.stringify(row)}`,
);

console.log("Item 5 concurrent registration approval checks passed.");
