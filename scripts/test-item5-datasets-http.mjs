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
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, text, json };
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

async function approvePhone(adminToken, deviceToken, label, deviceClass, profileId) {
  const requested = await request("/rest/v1/rpc/request_device_registration", {
    method: "POST",
    token: deviceToken,
    body: { p_label: label },
  });
  assert(requested.json?.ok === true, `registration failed for ${label}: ${requested.text.slice(0, 300)}`);
  const approved = await request("/rest/v1/rpc/admin_approve_device_registration", {
    method: "POST",
    token: adminToken,
    body: { p_request_id: requested.json.request_id, p_device_class: deviceClass, p_profile_id: profileId },
  });
  assert(approved.json?.ok === true, `approval failed for ${label}: ${approved.text.slice(0, 300)}`);
}

const admin = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-admin-${crypto.randomUUID()}@example.test`, password, role: "admin", displayName: "Dataset HTTP owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-staff-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Dataset HTTP cashier",
});
const other = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-other-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "Dataset HTTP other cashier",
});
const adminPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-admin-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "admin phone",
  kind: "pending_device", label: "HTTP admin phone",
});
const staffPhone = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-staff-phone-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "staff phone",
  kind: "pending_device", label: "HTTP staff phone",
});
const kiosk = await provisionIdentity({
  apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey,
  email: `item5d-kiosk-${crypto.randomUUID()}@example.test`, password, role: "staff", displayName: "kiosk",
  kind: "device",
});

const adminToken = await signIn(admin.email);
const staffToken = await signIn(staff.email);
const adminPhoneToken = await signIn(adminPhone.email);
const staffPhoneToken = await signIn(staffPhone.email);
const kioskToken = await signIn(kiosk.email);

const created = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: adminToken,
  body: {
    p_name: "HTTP dataset crackers",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: 1800,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(created.json?.ok === true, `product create failed (${created.text.slice(0, 300)})`);
const cost = await request("/rest/v1/rpc/admin_change_cost", {
  method: "POST",
  token: adminToken,
  body: { p_product_id: created.json.id, p_centavos: 700, p_confirm_zero: false },
});
assert(cost.status === 200, `cost write failed (${cost.status}: ${cost.text.slice(0, 200)})`);

await approvePhone(adminToken, adminPhoneToken, "HTTP admin phone", "admin_android", admin.profileId);
await approvePhone(adminToken, staffPhoneToken, "HTTP staff phone", "staff_android", staff.profileId);

const adminDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: adminPhoneToken, body: {} });
assert(adminDataset.status === 200 && adminDataset.json?.dataset === "admin_android", `admin dataset failed (${adminDataset.status}: ${adminDataset.text.slice(0, 300)})`);
assert(adminDataset.text.includes("cost_centavos"), "admin dataset omitted costs");
assert(adminDataset.text.includes("HTTP dataset crackers"), "admin dataset omitted the product");

const staffDataset = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: staffPhoneToken, body: {} });
assert(staffDataset.status === 200 && staffDataset.json?.dataset === "staff_android", `staff dataset failed (${staffDataset.status}: ${staffDataset.text.slice(0, 300)})`);
assert(staffDataset.text.includes("HTTP dataset crackers"), "staff dataset omitted the active product");
assert(staffDataset.text.includes("1800"), "staff dataset omitted the selling price");
assert(!staffDataset.text.includes("cost_centavos"), "staff dataset included a cost field");
assert(!staffDataset.text.includes("Dataset HTTP other cashier"), "staff dataset included another employee");
assert(!staffDataset.text.includes(other.profileId), "staff dataset included another employee profile");
assert(staffDataset.text.includes("Dataset HTTP cashier"), "staff dataset omitted the bound employee");

const staffAdminDataset = await request("/rest/v1/rpc/sync_admin_android_dataset", { method: "POST", token: staffPhoneToken, body: {} });
assert(staffAdminDataset.status === 401 || staffAdminDataset.status === 403, `staff admin dataset returned ${staffAdminDataset.status}`);

const staffCosts = await request("/rest/v1/product_costs?select=*", { token: staffPhoneToken });
assert(staffCosts.status === 401 || staffCosts.status === 403, `staff phone cost read returned ${staffCosts.status}`);
assert(!staffCosts.text.includes("cost_centavos"), "staff phone cost response included a cost field");

const staffSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: staffPhoneToken, body: {} });
assert(staffSnapshot.json?.error === "device_unauthorized", `staff phone snapshot returned ${staffSnapshot.text.slice(0, 200)}`);
assert(!staffSnapshot.text.includes("cost_centavos"), "staff snapshot refusal included a cost field");

const kioskSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: kioskToken, body: {} });
assert(kioskSnapshot.json?.device_id === kiosk.deviceId, "Windows kiosk snapshot failed");

const hostedStaff = await request("/rest/v1/rpc/sync_staff_android_dataset", { method: "POST", token: staffToken, body: {} });
assert(hostedStaff.status === 401 || hostedStaff.status === 403, `hosted staff dataset returned ${hostedStaff.status}`);

const pull = await request("/rest/v1/rpc/sync_android_pull", { method: "POST", token: staffPhoneToken, body: { p_cursor: 0 } });
assert(pull.status === 200 && Array.isArray(pull.json?.commands), `staff Android pull failed (${pull.status}: ${pull.text.slice(0, 300)})`);
assert(!pull.text.includes("cost_centavos"), "staff Android pull included a cost field");

console.log("Item 5 dataset HTTP checks passed against the local API.");
