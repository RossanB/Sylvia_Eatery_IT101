import { spawnSync } from "node:child_process";
import { assertLocalUrl, localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const headers = (key, extra = {}) => ({
  apikey: key,
  authorization: `Bearer ${key}`,
  "content-type": "application/json",
  ...extra,
});

export async function provisionIdentity({
  apiUrl,
  serviceRoleKey,
  email,
  password,
  role,
  displayName,
  kind = "person",
  label = "Synthetic kiosk",
  fetchImpl = fetch,
  failAfter = "",
}) {
  assertLocalUrl(apiUrl, "Provisioning");
  if (!serviceRoleKey) throw new Error("The local service-role key is missing.");
  if (kind === "person" && role !== "admin" && role !== "staff") {
    throw new Error("Choose admin or staff. Accounts are not created as admin by default.");
  }
  const created = await fetchImpl(`${apiUrl}/auth/v1/admin/users`, {
    method: "POST",
    headers: headers(serviceRoleKey),
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const createdBody = await created.json();
  if (!created.ok || !createdBody.id) {
    throw new Error(`Auth identity was not created (${created.status}).`);
  }
  const userId = createdBody.id;
  let profileId = null;
  let employeeId = null;
  let deviceId = null;

  async function deleteRow(table, id) {
    if (!id) return null;
    const response = await fetchImpl(`${apiUrl}/rest/v1/${table}?id=eq.${id}`, {
      method: "DELETE",
      headers: headers(serviceRoleKey, { prefer: "return=minimal" }),
    });
    if (response.ok || response.status === 404) return null;
    return `${table} delete returned ${response.status}`;
  }

  async function rollback() {
    const failures = [];
    const employeeFailure = await deleteRow("employees", employeeId);
    const profileFailure = await deleteRow("profiles", profileId);
    const deviceFailure = await deleteRow("kiosk_devices", deviceId);
    if (employeeFailure) failures.push(employeeFailure);
    if (profileFailure) failures.push(profileFailure);
    if (deviceFailure) failures.push(deviceFailure);
    const user = await fetchImpl(`${apiUrl}/auth/v1/admin/users/${userId}`, {
      method: "DELETE",
      headers: headers(serviceRoleKey),
    });
    if (!user.ok && user.status !== 404) failures.push(`auth delete returned ${user.status}`);
    return failures;
  }

  try {
    if (failAfter === "auth") throw new Error("Stopped after the Auth identity for the rollback test.");
    if (kind === "device" || kind === "pending_device") {
      const device = await fetchImpl(`${apiUrl}/rest/v1/kiosk_devices`, {
        method: "POST",
        headers: headers(serviceRoleKey, { prefer: "return=representation" }),
        body: JSON.stringify(kind === "pending_device" ? {
          auth_user_id: userId,
          label,
          device_class: "unclassified",
          activation_state: "pending",
          origin_enabled: false,
        } : {
          auth_user_id: userId,
          label,
          device_class: "windows_kiosk",
          activation_state: "active",
          origin_enabled: true,
        }),
      });
      const deviceBody = await device.json();
      if (!device.ok) throw new Error(`Device row was not created (${device.status}).`);
      deviceId = deviceBody[0]?.id ?? deviceBody.id;
      return { authUserId: userId, deviceId, email };
    }

    const profile = await fetchImpl(`${apiUrl}/rest/v1/profiles`, {
      method: "POST",
      headers: headers(serviceRoleKey, { prefer: "return=representation" }),
      body: JSON.stringify({
        auth_user_id: userId,
        role,
        display_name: displayName,
        credential_epoch: 1,
      }),
    });
    const profileBody = await profile.json();
    if (!profile.ok) throw new Error(`Profile was not created (${profile.status}).`);
    profileId = profileBody[0]?.id ?? profileBody.id;
    if (failAfter === "profile") throw new Error("Stopped after the profile for the rollback test.");

    const employee = await fetchImpl(`${apiUrl}/rest/v1/employees`, {
      method: "POST",
      headers: headers(serviceRoleKey, { prefer: "return=representation" }),
      body: JSON.stringify({ profile_id: profileId }),
    });
    const employeeBody = await employee.json();
    if (!employee.ok) throw new Error(`Employee row was not created (${employee.status}).`);
    employeeId = employeeBody[0]?.id ?? employeeBody.id;
    return { authUserId: userId, profileId, employeeId, email, role };
  } catch (error) {
    const failures = await rollback();
    if (failures.length) {
      const message = error instanceof Error ? error.message : "Provisioning failed.";
      throw new Error(`Rollback failed: ${failures.join(", ")}. ${message}`);
    }
    throw error;
  }
}

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? "" : process.argv[index + 1] ?? "";
}

async function main() {
  const kind = arg("--kind") || "person";
  const role = arg("--role");
  const email = arg("--email");
  const displayName = arg("--name") || email;
  const password = process.env.SYLVIA_PROVISION_PASSWORD;
  if (!email || !password) {
    throw new Error("Pass --email and set SYLVIA_PROVISION_PASSWORD. Do not put the password in the command line.");
  }
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  const env = localApiFromStatus(parseEnvText(status.stdout));
  const result = await provisionIdentity({
    apiUrl: env.apiUrl,
    serviceRoleKey: env.serviceRoleKey,
    email,
    password,
    role,
    displayName,
    kind,
    label: arg("--label") || "Synthetic kiosk",
  });
  process.stdout.write(`${JSON.stringify({ authUserId: result.authUserId, profileId: result.profileId ?? null, deviceId: result.deviceId ?? null, role: result.role ?? null })}\n`);
}

if (process.argv[1] && process.argv[1].endsWith("provision-auth.mjs")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Provisioning failed.");
    process.exit(1);
  });
}
