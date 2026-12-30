import { spawnSync } from "node:child_process";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";
import { provisionIdentity } from "./provision-auth.mjs";

const ADMIN_EMAIL = process.env.SYLVIA_ITEM6_DEMO_EMAIL ?? "item6-admin@example.test";
const STAFF_EMAIL = process.env.SYLVIA_ITEM7_DEMO_EMAIL ?? "item7-employee@example.test";
const STAFF_NAME = "Marites Santos";

function statusEnv() {
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  return localApiFromStatus(parseEnvText(status.stdout));
}

function runSql(sql) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", process.env.SYLVIA_SUPABASE_DB_CONTAINER ?? "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { encoding: "utf8", input: sql },
  );
  if ((result.status ?? 1) !== 0) throw new Error(result.stderr || result.stdout || "Local demonstration SQL failed.");
  return result.stdout;
}

async function ensurePerson(local, email, password, role, displayName) {
  const existing = runSql(`select id::text from auth.users where email = '${email.replace(/'/g, "''")}';`).trim();
  if (existing) {
    runSql(`update public.profiles set display_name = '${displayName.replace(/'/g, "''")}' where auth_user_id = '${existing}';`);
    return;
  }
  await provisionIdentity({
    apiUrl: local.apiUrl,
    serviceRoleKey: local.serviceRoleKey,
    email,
    password,
    role,
    displayName,
  });
}

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("Set SYLVIA_PROVISION_PASSWORD for the local demonstration accounts.");
const local = statusEnv();
await ensurePerson(local, ADMIN_EMAIL, password, "admin", "Sylvia");
await ensurePerson(local, STAFF_EMAIL, password, "staff", STAFF_NAME);
const prepared = spawnSync("node", ["scripts/prepare-item61-demo.mjs"], { stdio: "inherit", shell: true, env: process.env });
if ((prepared.status ?? 1) !== 0) process.exit(prepared.status ?? 1);
runSql(`update public.profiles set display_name = '${STAFF_NAME.replace(/'/g, "''")}' where auth_user_id = (select id from auth.users where email = '${STAFF_EMAIL.replace(/'/g, "''")}');`);
console.log("Prepared the Item 7 recording identities and catalog. Passwords were not written.");
