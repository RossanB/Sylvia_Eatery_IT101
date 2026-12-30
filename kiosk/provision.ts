import path from "node:path";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "./auth.js";
import { openKiosk, type KioskRuntime } from "./db.js";

const password = process.env.SYLVIA_KIOSK_PASSWORD ?? "";
const loginName = process.env.SYLVIA_KIOSK_LOGIN ?? "";
const synthetic = process.env.SYLVIA_KIOSK_SYNTHETIC === "1";
const syntheticRole = process.env.SYLVIA_KIOSK_ROLE === "admin" || process.env.SYLVIA_KIOSK_ROLE === "staff" ? process.env.SYLVIA_KIOSK_ROLE : "";
const runtime = (process.env.SYLVIA_KIOSK_RUNTIME ?? "development") as KioskRuntime;
const dataDir = process.env.SYLVIA_DATA_DIR;
if (!password || !loginName || !dataDir) {
  console.error("SYLVIA_KIOSK_PASSWORD, SYLVIA_KIOSK_LOGIN, and SYLVIA_DATA_DIR are required.");
  process.exit(1);
}

const profileId = process.env.SYLVIA_KIOSK_PROFILE_ID ?? crypto.randomUUID();
const employeeId = process.env.SYLVIA_KIOSK_EMPLOYEE_ID ?? crypto.randomUUID();
async function cloudIdentity(): Promise<{ authUserId: string; profileId: string; employeeId: string; role: "admin" | "staff"; epoch: number } | null> {
  if (synthetic) {
    if (runtime === "production" || !syntheticRole) {
      console.error("Synthetic provisioning needs an explicit test role and a non-production runtime.");
      process.exit(1);
    }
    return null;
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY ?? "";
  const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: key, authorization: `Bearer ${key}` },
    body: JSON.stringify({ email: loginName, password }),
  });
  if (!response.ok) {
    console.error("The cloud password check failed.");
    process.exit(1);
  }
  const body = await response.json() as { access_token?: string; user?: { id?: string } };
  const authUserId = body.user?.id;
  if (!authUserId || !body.access_token) process.exit(1);
  const headers = { apikey: key, authorization: `Bearer ${body.access_token}` };
  const profiles = await fetch(`${url}/rest/v1/profiles?auth_user_id=eq.${authUserId}&select=id,role,disabled_at,credential_epoch`, { headers });
  const profileRows = await profiles.json() as Array<{ id: string; role: "admin" | "staff"; disabled_at: string | null; credential_epoch: number }>;
  const profile = Array.isArray(profileRows) ? profileRows[0] : undefined;
  if (!profiles.ok || !profile || profile.disabled_at || (profile.role !== "admin" && profile.role !== "staff")) {
    console.error("The cloud profile was not found.");
    process.exit(1);
  }
  const employees = await fetch(`${url}/rest/v1/employees?profile_id=eq.${profile.id}&select=id`, { headers });
  const employeeRows = await employees.json() as Array<{ id: string }>;
  const employee = Array.isArray(employeeRows) ? employeeRows[0] : undefined;
  if (!employees.ok || !employee) {
    console.error("The cloud employee record was not found.");
    process.exit(1);
  }
  return { authUserId, profileId: profile.id, employeeId: employee.id, role: profile.role, epoch: profile.credential_epoch };
}

void cloudIdentity().then((linked) => {
  if (synthetic && runtime === "production") process.exit(1);
  const kiosk = openKiosk({ dataDir, runtime, migrationsDir: path.join(process.cwd(), "kiosk", "migrations") });
  const verifier = hashPassword(password);
  const storedProfile = linked?.profileId ?? profileId;
  const storedEmployee = linked?.employeeId ?? employeeId;
  const storedRole = linked?.role ?? syntheticRole;
  kiosk.db.prepare(`insert into identities (id, login_name, display_name, role, employee_id, auth_user_id, credential_epoch, synthetic)
    values (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    storedProfile, loginName, process.env.SYLVIA_KIOSK_NAME ?? loginName, storedRole, storedEmployee, linked?.authUserId ?? null,
    linked?.epoch ?? 1, synthetic ? 1 : 0,
  );
  storeCredential(kiosk.db, storedProfile, verifier.salt, verifier.hash);
  if (synthetic) grantSyntheticVerifier(kiosk.db, storedProfile);
  if (synthetic) kiosk.db.prepare("update device_state set synthetic_note = 'synthetic' where id = 1").run();
  if (process.env.SYLVIA_SYNTHETIC_SKU_LEASE === "1" && synthetic && runtime !== "production") {
    const canonical = kiosk.dataDir.toLowerCase();
    if (!canonical.startsWith("c:\\sylviaeaterydata")) {
      kiosk.db.prepare("insert into sku_lease (range_start, range_end, next_value) values (90000, 90999, 90000)").run();
      kiosk.db.prepare("update device_state set fence_status = 'healthy' where id = 1").run();
    }
  }
  kiosk.close();
  console.log(JSON.stringify({ profileId: linked?.profileId ?? profileId, employeeId: linked?.employeeId ?? employeeId, synthetic }));
});
