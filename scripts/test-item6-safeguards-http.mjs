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
  email: `item6s-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Item 6 safeguard HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6s-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Item 6 safeguard HTTP cashier",
});
const phone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6s-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone",
  kind: "pending_device", label: "Item 6 safeguard HTTP phone",
});
const phoneB = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6s-phone-b-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "phone-b",
  kind: "pending_device", label: "Item 6 safeguard HTTP second phone",
});
const kiosk = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item6s-kiosk-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "kiosk",
  kind: "device",
});

const adminSession = await signIn(admin.email);
const phoneSession = await signIn(phone.email);
const phoneBSession = await signIn(phoneB.email);
const kioskSession = await signIn(kiosk.email);

const created = await request("/rest/v1/rpc/admin_create_device_registration", {
  method: "POST",
  token: adminSession.access_token,
  body: { p_profile_id: staff.profileId, p_device_class: "staff_android", p_label: "HTTP safeguard claimed phone" },
});
assert(created.json?.ok === true && created.json?.pairing_code, `administrator registration failed (${created.text.slice(0, 300)})`);
const claimed = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: created.json.pairing_code },
});
assert(claimed.json?.ok === true, `claim failed (${claimed.text.slice(0, 300)})`);
const duplicateClaim = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: created.json.pairing_code },
});
assert(duplicateClaim.json?.duplicate === true, `same-code retry failed (${duplicateClaim.text.slice(0, 300)})`);
const unrelated = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneSession.access_token, body: { p_pairing_code: "UNRELATED-INVALID-CODE" },
});
assert(unrelated.json?.error === "pairing_invalid" && unrelated.json?.duplicate !== true, `unrelated invalid code returned ${unrelated.text.slice(0, 300)}`);

const stolen = await request("/rest/v1/rpc/claim_device_registration", {
  method: "POST", token: phoneBSession.access_token, body: { p_pairing_code: created.json.pairing_code },
});
assert(stolen.json?.error === "pairing_already_claimed", `another device claimed the original code (${stolen.text.slice(0, 300)})`);

const client = new pg.Client({ connectionString: env.dbUrl });
await client.connect();
const hashRow = await client.query("select pairing_code_hash from public.device_registration_requests where id = $1", [created.json.request_id]);
assert(hashRow.rows[0]?.pairing_code_hash, "claimed registration lost the pairing hash needed for retry matching");
const audit = await client.query("select details::text as details from public.device_lifecycle_audit");
assert(!audit.rows.some((row) => String(row.details).includes(created.json.pairing_code)), "lifecycle audit stored a raw pairing code");

const kioskSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: kioskSession.access_token, body: {} });
assert(kioskSnapshot.json?.device_id === kiosk.deviceId, `current Windows kiosk snapshot failed (${kioskSnapshot.text.slice(0, 300)})`);

const missingSession = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: env.anonKey, body: {} });
assert(missingSession.status === 401 || missingSession.json?.error === "device_unauthorized", `anonymous snapshot was not refused (${missingSession.text.slice(0, 300)})`);

await client.query("delete from auth.sessions where user_id = $1", [kiosk.authUserId]);
const staleSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: kioskSession.access_token, body: {} });
assert(staleSnapshot.json?.error === "device_unauthorized", `stale kiosk snapshot was not refused (${staleSnapshot.text.slice(0, 300)})`);
assert(staleSnapshot.json?.costs == null, "stale kiosk snapshot included costs");
await client.end();

console.log("Item 6 safeguard HTTP checks passed against the local API.");
