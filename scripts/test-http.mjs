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

async function request(path, { key = env.anonKey, method = "GET", token = "", body } = {}) {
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
  return { status: response.status, text };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function jsonBody(text) {
  return JSON.parse(text);
}

function isOk(response) {
  if (response.status !== 200) return false;
  const body = jsonBody(response.text);
  return body?.ok === true;
}

const admin = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `owner-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Synthetic owner",
});
const staff = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `staff-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Synthetic cashier",
});

async function signIn(email) {
  const response = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`Sign-in failed (${response.status}: ${body.error_code || body.error || body.msg || "rejected"}).`);
  return body.access_token;
}

const publicSignup = await request("/auth/v1/signup", {
  method: "POST",
  body: { email: `public-${crypto.randomUUID()}@example.test`, password },
});
assert(publicSignup.status >= 400, `public signup was accepted (${publicSignup.status})`);

const adminToken = await signIn(admin.email);
const staffToken = await signIn(staff.email);

const anonCosts = await request("/rest/v1/product_costs?select=*");
assert(anonCosts.status === 401 || anonCosts.status === 403, `anonymous cost read returned ${anonCosts.status}`);

const staffCosts = await request("/rest/v1/product_costs?select=*", { token: staffToken });
assert(staffCosts.status === 401 || staffCosts.status === 403, `staff cost read returned ${staffCosts.status}`);
assert(!staffCosts.text.includes("cost_centavos"), "staff cost response included a cost field");

const staffProducts = await request("/rest/v1/staff_product_listing?select=*", { token: staffToken });
assert(staffProducts.status === 200, `staff listing returned ${staffProducts.status}`);
assert(!staffProducts.text.includes("cost_centavos"), "staff listing included a cost field");

const staffPrice = await request("/rest/v1/rpc/admin_change_price", {
  method: "POST",
  token: staffToken,
  body: { p_product_id: crypto.randomUUID(), p_centavos: 100, p_confirm_zero: false, p_base_version: 1 },
});
assert(staffPrice.status === 401 || staffPrice.status === 403, `staff price edit returned ${staffPrice.status}`);

const staffRole = await request("/rest/v1/rpc/admin_set_employee_role", {
  method: "POST",
  token: staffToken,
  body: { p_profile_id: staff.profileId, p_role: "admin" },
});
assert(staffRole.status === 401 || staffRole.status === 403, `staff role change returned ${staffRole.status}`);

const created = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: adminToken,
  body: {
    p_name: "Synthetic HTTP crackers",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: null,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(isOk(created), `admin create product failed (${created.status}: ${created.text.slice(0, 300)})`);

const recovery = await request("/auth/v1/recover", {
  method: "POST",
  body: { email: admin.email },
});
assert(recovery.status < 500, "recovery request failed closed unexpectedly");
const epochBefore = await request(`/rest/v1/profiles?id=eq.${admin.profileId}&select=credential_epoch`, { token: adminToken });
assert(jsonBody(epochBefore.text)[0]?.credential_epoch === 1, "a recovery email changed the credential epoch");

const disabled = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `former-${crypto.randomUUID()}@example.test`,
  password,
  role: "admin",
  displayName: "Synthetic former",
});
const disabledToken = await signIn(disabled.email);
const disableResult = await request("/rest/v1/rpc/admin_disable_employee", {
  method: "POST",
  token: adminToken,
  body: { p_profile_id: disabled.profileId },
});
assert(isOk(disableResult), `disable account failed (${disableResult.status}: ${disableResult.text.slice(0, 300)})`);
const disabledRead = await request("/rest/v1/products?select=id", { token: disabledToken });
assert(disabledRead.status === 200 && disabledRead.text === "[]", "a disabled session still read products");
const disabledWrite = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: disabledToken,
  body: {
    p_name: "Should not exist",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: null,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(disabledWrite.status === 401 || disabledWrite.status === 403, `disabled product create returned ${disabledWrite.status}`);

const device = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `device-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Synthetic device",
  kind: "device",
});
const deviceToken = await signIn(device.email);
const deviceAdmin = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: deviceToken,
  body: {
    p_name: "Device should not create",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: null,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(deviceAdmin.status === 401 || deviceAdmin.status === 403, `device admin call returned ${deviceAdmin.status}`);
const devicePush = await request("/rest/v1/rpc/sync_push", {
  method: "POST",
  token: deviceToken,
  body: { p_events: [] },
});
assert(isOk(devicePush), `device sync push was refused (${devicePush.status}: ${devicePush.text.slice(0, 300)})`);
const staffPush = await request("/rest/v1/rpc/sync_push", {
  method: "POST",
  token: staffToken,
  body: { p_events: [] },
});
assert(staffPush.status === 401 || staffPush.status === 403, `staff sync push returned ${staffPush.status}`);
const deviceSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: deviceToken, body: {} });
assert(deviceSnapshot.status === 200 && jsonBody(deviceSnapshot.text)?.device_id === device.deviceId, `authorized kiosk snapshot failed (${deviceSnapshot.status})`);
assert(Array.isArray(jsonBody(deviceSnapshot.text)?.costs), "authorized kiosk snapshot omitted costs");

const pendingEmail = `pending-${crypto.randomUUID()}@example.test`;
const pendingAuth = await fetch(`${env.apiUrl}/auth/v1/admin/users`, {
  method: "POST",
  headers: { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}`, "content-type": "application/json" },
  body: JSON.stringify({ email: pendingEmail, password, email_confirm: true }),
});
const pendingUser = await pendingAuth.json();
assert(pendingAuth.ok && pendingUser.id, "pending device auth identity was not created");
const pendingInsert = await fetch(`${env.apiUrl}/rest/v1/kiosk_devices`, {
  method: "POST",
  headers: { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}`, "content-type": "application/json", prefer: "return=representation" },
  body: JSON.stringify({ auth_user_id: pendingUser.id, label: "Default pending device" }),
});
const pendingDevice = await pendingInsert.json();
assert(pendingInsert.ok, `default device insert failed (${pendingInsert.status})`);
assert(pendingDevice[0]?.device_class === "unclassified" && pendingDevice[0]?.activation_state === "pending" && pendingDevice[0]?.origin_enabled === false, "new device defaults were not fail-closed");
const pendingTokenResponse = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
  method: "POST",
  headers: { apikey: env.anonKey, "content-type": "application/json" },
  body: JSON.stringify({ email: pendingEmail, password }),
});
const pendingLogin = await pendingTokenResponse.json();
assert(pendingTokenResponse.ok, `pending device sign-in failed (${pendingTokenResponse.status})`);
assert(typeof pendingLogin.access_token === "string" && pendingLogin.access_token.length > 0, "pending device sign-in returned no access token");
assert(pendingLogin.user?.id === pendingUser.id, "pending device sign-in did not match the intended Auth binding");
assert(pendingDevice[0]?.auth_user_id === pendingUser.id, "pending device row is not bound to the signed-in Auth identity");
const pendingToken = pendingLogin.access_token;
const pendingSnapshot = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: pendingToken, body: {} });
assert(pendingSnapshot.status === 200 && jsonBody(pendingSnapshot.text)?.error === "device_unauthorized", "pending device snapshot was not refused");
assert(!pendingSnapshot.text.includes("cost_centavos"), "pending device snapshot leaked costs");
const pendingPull = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: pendingToken, body: { p_cursor: 0 } });
assert(pendingPull.status === 401 || pendingPull.status === 403, `pending device pull returned ${pendingPull.status}`);
const pendingReview = await request("/rest/v1/rpc/sync_import_review_state", {
  method: "POST",
  token: pendingToken,
  body: { p_row_id: crypto.randomUUID() },
});
assert(pendingReview.status === 401 || pendingReview.status === 403, `pending device import-review read returned ${pendingReview.status}`);
const pendingProducts = await request("/rest/v1/products?select=id", { token: pendingToken });
assert(pendingProducts.status === 200 && pendingProducts.text === "[]", "pending device read products through REST");
const pendingCompat = await request("/rest/v1/app_compatibility?select=schema_version", { token: pendingToken });
assert(pendingCompat.status === 200 && pendingCompat.text === "[]", "pending device read compatibility through REST");
const adminProducts = await request("/rest/v1/products?select=id", { token: adminToken });
assert(adminProducts.status === 200 && adminProducts.text !== "[]", "hosted administrator product access was refused");

const shift = await request("/rest/v1/attendance_shifts", {
  method: "POST",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: { employee_id: admin.employeeId, clock_in_at: new Date().toISOString() },
});
assert(shift.status === 201 || shift.status === 200, `shift insert returned ${shift.status}`);
const staffShifts = await request(`/rest/v1/attendance_shifts?employee_id=eq.${admin.employeeId}&select=id`, { token: staffToken });
assert(staffShifts.status === 200 && staffShifts.text === "[]", "staff read another employee's shift");

const rotatedPassword = `Synthetic-${crypto.randomUUID()}`;
const passwordChange = await fetch(`${env.apiUrl}/auth/v1/admin/users/${admin.authUserId}`, {
  method: "PUT",
  headers: {
    apikey: env.serviceRoleKey,
    authorization: `Bearer ${env.serviceRoleKey}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ password: rotatedPassword }),
});
assert(passwordChange.ok, "password update failed");
const rotatedToken = await (async () => {
  const response = await fetch(`${env.apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email: admin.email, password: rotatedPassword }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error("Sign-in after password change failed.");
  return body.access_token;
})();
const rotation = await request("/rest/v1/rpc/record_credential_rotation", { method: "POST", token: rotatedToken, body: {} });
assert(rotation.status === 200 && /"credential_epoch"\s*:\s*2/.test(rotation.text), "completed password change did not advance the epoch");
const staleAdmin = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: adminToken,
  body: {
    p_name: "Stale session crackers",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: null,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(staleAdmin.status === 401 || staleAdmin.status === 403, `stale administrator session returned ${staleAdmin.status}`);

let rollbackMessage = "";
try {
  await provisionIdentity({
    apiUrl: env.apiUrl,
    serviceRoleKey: env.serviceRoleKey,
    email: `rollback-${crypto.randomUUID()}@example.test`,
    password,
    role: "staff",
    displayName: "Synthetic rollback",
    failAfter: "profile",
  });
} catch (error) {
  rollbackMessage = error instanceof Error ? error.message : "";
}
assert(rollbackMessage.includes("Stopped after the profile"), `rollback did not run: ${rollbackMessage}`);
assert(!rollbackMessage.startsWith("Rollback failed"), rollbackMessage);
const leftoverProfiles = await request("/rest/v1/profiles?display_name=eq.Synthetic%20rollback&select=id", {
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
});
assert(leftoverProfiles.text === "[]", "profile remained after rollback");

const secondDevice = await provisionIdentity({
  apiUrl: env.apiUrl,
  serviceRoleKey: env.serviceRoleKey,
  email: `device-b-${crypto.randomUUID()}@example.test`,
  password,
  role: "staff",
  displayName: "Synthetic device B",
  kind: "device",
  label: "Synthetic kiosk B",
});
const secondDeviceToken = await signIn(secondDevice.email);
const isolationCommand = await request("/rest/v1/rpc/admin_create_product", {
  method: "POST",
  token: rotatedToken,
  body: {
    p_name: "Synthetic isolation crackers",
    p_category: "Pantry",
    p_review_note: "",
    p_price_centavos: null,
    p_confirm_zero: false,
    p_base_unit: "piece",
  },
});
assert(isOk(isolationCommand), `isolation product create failed (${isolationCommand.status}: ${isolationCommand.text.slice(0, 300)})`);
const pullA = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: deviceToken, body: { p_cursor: 0 } });
const pullB = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: secondDeviceToken, body: { p_cursor: 0 } });
assert(pullA.status === 200 && pullB.status === 200, "two authorized kiosks could not pull the command stream");
const commandsA = jsonBody(pullA.text)?.commands ?? [];
const commandsB = jsonBody(pullB.text)?.commands ?? [];
const shared = commandsA.find((command) => command.command_type === "product_upsert" && commandsB.some((other) => other.id === command.id));
assert(shared?.id, "two kiosks did not receive the same broadcast command");
const ackA = await request("/rest/v1/rpc/sync_ack", { method: "POST", token: deviceToken, body: { p_command_ids: [shared.id] } });
assert(ackA.status === 200 && jsonBody(ackA.text)?.ok === true, `kiosk A acknowledgement failed (${ackA.status}: ${ackA.text.slice(0, 300)})`);
const pullBAfterAck = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: secondDeviceToken, body: { p_cursor: 0 } });
assert((jsonBody(pullBAfterAck.text)?.commands ?? []).some((command) => command.id === shared.id), "kiosk A acknowledgement hid the broadcast command from kiosk B");
const missingAck = await request("/rest/v1/rpc/sync_ack", { method: "POST", token: secondDeviceToken, body: { p_command_ids: [crypto.randomUUID()] } });
assert(missingAck.status === 401 || missingAck.status === 403, `ineligible acknowledgement returned ${missingAck.status}`);
const pendingAck = await request("/rest/v1/rpc/sync_ack", { method: "POST", token: pendingToken, body: { p_command_ids: [shared.id] } });
assert(pendingAck.status === 401 || pendingAck.status === 403, `pending device acknowledgement returned ${pendingAck.status}`);
const targetedId = crypto.randomUUID();
const cursorResponse = await request("/rest/v1/sync_command_counter?id=eq.1&select=next_cursor", {
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
});
assert(cursorResponse.status === 200, `command counter read failed (${cursorResponse.status})`);
const targetedCursor = jsonBody(cursorResponse.text)?.[0]?.next_cursor;
assert(Number.isInteger(targetedCursor) && targetedCursor >= 1, "command counter did not return the next cursor");
const targetedInsert = await request("/rest/v1/sync_commands", {
  method: "POST",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: {
    id: targetedId,
    cursor: targetedCursor,
    command_type: "price_change",
    payload: { product_id: crypto.randomUUID(), new_centavos: 1900 },
    payload_version: 2,
    audience_device_id: device.deviceId,
  },
});
assert(targetedInsert.status === 201 || targetedInsert.status === 200, `targeted command insert failed (${targetedInsert.status}: ${targetedInsert.text.slice(0, 300)})`);
const cursorBump = await request("/rest/v1/sync_command_counter?id=eq.1", {
  method: "PATCH",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: { next_cursor: targetedCursor + 1 },
});
assert(cursorBump.status === 200 || cursorBump.status === 204, `command counter bump failed (${cursorBump.status}: ${cursorBump.text.slice(0, 300)})`);
const targetedPullA = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: deviceToken, body: { p_cursor: 0 } });
const targetedPullB = await request("/rest/v1/rpc/sync_pull", { method: "POST", token: secondDeviceToken, body: { p_cursor: 0 } });
const targetedA = (jsonBody(targetedPullA.text)?.commands ?? []).find((command) => command.id === targetedId);
const targetedB = (jsonBody(targetedPullB.text)?.commands ?? []).find((command) => command.id === targetedId);
assert(targetedA?.payload?.new_centavos === 1900 && targetedA?.eligible === true, "the targeted kiosk did not receive the business payload");
assert(targetedB?.id === targetedId && targetedB?.eligible === false && JSON.stringify(targetedB?.payload) === "{}", "the unrelated kiosk received the targeted business payload");
const targetedAckB = await request("/rest/v1/rpc/sync_ack", { method: "POST", token: secondDeviceToken, body: { p_command_ids: [targetedId] } });
assert(targetedAckB.status === 401 || targetedAckB.status === 403, `unrelated targeted acknowledgement returned ${targetedAckB.status}`);

const adminStatus = await request("/rest/v1/rpc/sync_business_status", { method: "POST", token: rotatedToken, body: {} });
assert(adminStatus.status === 200, `admin business status failed (${adminStatus.status}: ${adminStatus.text.slice(0, 300)})`);
assert(jsonBody(adminStatus.text)?.unknown_device === true, "current kiosks without declarations did not leave business status unknown");
assert(jsonBody(adminStatus.text)?.business_synced === false, "missing declarations were treated as business-wide synced");
assert(!adminStatus.text.includes("cost_centavos"), "business status leaked costs");
const kioskStatus = await request("/rest/v1/rpc/sync_business_status", { method: "POST", token: deviceToken, body: {} });
assert(kioskStatus.status === 200, `kiosk business status failed (${kioskStatus.status}: ${kioskStatus.text.slice(0, 300)})`);
const pendingDeclare = await request("/rest/v1/rpc/sync_declare_queue", {
  method: "POST",
  token: pendingToken,
  body: { p_declaration: { generation: 1, declaration_seq: 1, business_date: "2026-12-21", close_attempt: 0, last_applied_seq: 0, last_acked_seq: 0, pending_count: 0, rejected_count: 0, held_count: 0, conflict_count: 0 } },
});
assert(pendingDeclare.status === 401 || pendingDeclare.status === 403, `pending device declaration returned ${pendingDeclare.status}`);
const kioskDeclare = await request("/rest/v1/rpc/sync_declare_queue", {
  method: "POST",
  token: deviceToken,
  body: { p_declaration: { generation: 1, declaration_seq: 1, business_date: "2026-12-21", close_attempt: 0, last_applied_seq: 0, last_acked_seq: 0, pending_count: 1, rejected_count: 0, held_count: 0, conflict_count: 0 } },
});
assert(kioskDeclare.status === 200 && jsonBody(kioskDeclare.text)?.ok === true, `authorized kiosk declaration failed (${kioskDeclare.status}: ${kioskDeclare.text.slice(0, 300)})`);

const conflictList = await request("/rest/v1/rpc/admin_stock_conflicts", { method: "POST", token: rotatedToken, body: {} });
assert(conflictList.status === 200 && Array.isArray(jsonBody(conflictList.text)), `admin conflict list failed (${conflictList.status}: ${conflictList.text.slice(0, 300)})`);
const staffConflicts = await request("/rest/v1/rpc/admin_stock_conflicts", { method: "POST", token: staffToken, body: {} });
assert(staffConflicts.status === 401 || staffConflicts.status === 403, `staff conflict list returned ${staffConflicts.status}`);

const productId = jsonBody(created.text)?.id;
assert(typeof productId === "string" && productId.length > 0, "the HTTP product identity was missing");
const filed = await request("/rest/v1/rpc/admin_file_adjustment", {
  method: "POST",
  token: rotatedToken,
  body: { p_product_id: productId, p_delta: -1, p_note: "HTTP broadcast adjustment" },
});
assert(isOk(filed), `broadcast adjustment filing failed (${filed.status}: ${filed.text.slice(0, 300)})`);
const broadcastId = jsonBody(filed.text)?.id;
const snapshotA = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: deviceToken, body: {} });
const snapshotB = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: secondDeviceToken, body: {} });
assert((jsonBody(snapshotA.text)?.adjustments ?? []).some((row) => row.id === broadcastId), "the first kiosk snapshot omitted the broadcast adjustment");
assert((jsonBody(snapshotB.text)?.adjustments ?? []).some((row) => row.id === broadcastId), "the second kiosk snapshot omitted the broadcast adjustment");
const targetedRequest = crypto.randomUUID();
const targetedAdjustInsert = await request("/rest/v1/adjustment_requests", {
  method: "POST",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: { id: targetedRequest, product_id: productId, quantity_delta: -1, note: "HTTP targeted adjustment", status: "waiting" },
});
assert(targetedAdjustInsert.status === 201 || targetedAdjustInsert.status === 200, `targeted adjustment insert failed (${targetedAdjustInsert.status}: ${targetedAdjustInsert.text.slice(0, 300)})`);
const targetedAdjustCursorResponse = await request("/rest/v1/sync_command_counter?id=eq.1&select=next_cursor", {
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
});
const targetedAdjustCursor = jsonBody(targetedAdjustCursorResponse.text)?.[0]?.next_cursor;
const targetedAdjustCommand = await request("/rest/v1/sync_commands", {
  method: "POST",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: {
    id: crypto.randomUUID(),
    cursor: targetedAdjustCursor,
    command_type: "adjustment_request",
    payload: { request_id: targetedRequest, product_id: productId, quantity_delta: -1, note: "HTTP targeted adjustment" },
    payload_version: 2,
    audience_device_id: device.deviceId,
  },
});
assert(targetedAdjustCommand.status === 201 || targetedAdjustCommand.status === 200, `targeted adjustment command insert failed (${targetedAdjustCommand.status}: ${targetedAdjustCommand.text.slice(0, 300)})`);
const targetedAdjustBump = await request("/rest/v1/sync_command_counter?id=eq.1", {
  method: "PATCH",
  key: env.serviceRoleKey,
  token: env.serviceRoleKey,
  body: { next_cursor: targetedAdjustCursor + 1 },
});
assert(targetedAdjustBump.status === 200 || targetedAdjustBump.status === 204, `targeted adjustment cursor bump failed (${targetedAdjustBump.status})`);
const targetedSnapshotA = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: deviceToken, body: {} });
const targetedSnapshotB = await request("/rest/v1/rpc/sync_snapshot", { method: "POST", token: secondDeviceToken, body: {} });
assert((jsonBody(targetedSnapshotA.text)?.adjustments ?? []).some((row) => row.id === targetedRequest), "the intended kiosk snapshot omitted the targeted adjustment");
assert(!(jsonBody(targetedSnapshotB.text)?.adjustments ?? []).some((row) => row.id === targetedRequest), "the unrelated kiosk snapshot included the targeted adjustment");
const staffIssue = await request("/rest/v1/rpc/admin_issue_generation", {
  method: "POST",
  token: staffToken,
  body: { p_device_id: device.deviceId, p_expected_generation: 1, p_reason: "Staff cannot recover", p_operation_id: crypto.randomUUID(), p_quarantine_ack: true },
});
assert(staffIssue.status === 401 || staffIssue.status === 403, `staff generation issuance returned ${staffIssue.status}`);
const issue = await request("/rest/v1/rpc/admin_issue_generation", {
  method: "POST",
  token: rotatedToken,
  body: { p_device_id: device.deviceId, p_expected_generation: 1, p_reason: "HTTP recovery", p_operation_id: crypto.randomUUID(), p_quarantine_ack: true },
});
assert(issue.status === 200 && jsonBody(issue.text)?.ok === true && jsonBody(issue.text)?.generation === 2, `admin generation issuance failed (${issue.status}: ${issue.text.slice(0, 300)})`);
const staleReport = await request("/rest/v1/rpc/sync_report", {
  method: "POST",
  token: deviceToken,
  body: { p_report: { generation: 1, last_applied_seq: 0, schema_version: 1, pending: [] } },
});
assert(staleReport.status === 200 && (jsonBody(staleReport.text)?.status === "recover" || jsonBody(staleReport.text)?.reason === "stale_generation" || jsonBody(staleReport.text)?.reason === "uncertain_restore"), `old-generation report after issuance returned ${staleReport.text.slice(0, 300)}`);

console.log("Authenticated HTTP checks passed against the local API.");
