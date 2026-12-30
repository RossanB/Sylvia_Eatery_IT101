import { spawnSync } from "node:child_process";
import { assertLocalUrl, localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const ADMIN_EMAIL = process.env.SYLVIA_ITEM6_DEMO_EMAIL ?? "item6-admin@example.test";
const DISPLAY_NAME = "Sylvia";
const CATALOG_NAMES = [
  "Kopiko Black 30g",
  "C2 Green Tea 500ml",
  "Bear Brand Adult Plus 33g",
  "Royal Tru-Orange 500ml",
  "Lucky Me Pancit Canton Original",
  "Payless Instant Mami Beef",
  "Argentina Corned Beef 150g",
  "Mega Sardines in Tomato Sauce 155g",
  "555 Sardines Spanish Style 155g",
  "Piattos Cheese 40g",
  "Skyflakes Crackers 25g",
  "Magic Flakes 28g",
  "Silver Swan Soy Sauce 1L",
  "Datu Puti Vinegar 1L",
  "Sinandomeng rice 1kg",
  "Golden Fiesta cooking oil 1L",
  "Nissin Cup Noodles Seafood 40g",
  "UFC Banana Catsup 320g",
  "Alaska Evaporada 370ml",
  "Century Tuna Flakes 155g",
];

function statusEnv() {
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  return localApiFromStatus(parseEnvText(status.stdout));
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runSql(sql) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", process.env.SYLVIA_SUPABASE_DB_CONTAINER ?? "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { encoding: "utf8", input: sql },
  );
  if ((result.status ?? 1) !== 0) {
    throw new Error(result.stderr || result.stdout || "Local demonstration SQL failed.");
  }
  return result.stdout;
}

async function signIn(apiUrl, anonKey, password) {
  const response = await fetch(`${apiUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password }),
  });
  const body = await response.json();
  if (!response.ok || !body.access_token) throw new Error("The demonstration administrator could not sign in.");
  return body.access_token;
}

async function archiveProduct(apiUrl, anonKey, token, id) {
  const response = await fetch(`${apiUrl}/rest/v1/rpc/admin_archive_product`, {
    method: "POST",
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ p_product_id: id }),
  });
  const body = await response.json();
  if (!response.ok || body?.ok !== true) throw new Error(body?.error || `Could not archive leftover product ${id}.`);
}

const local = statusEnv();
assertLocalUrl(local.apiUrl, "Demonstration preparation");
if (!/127\.0\.0\.1|localhost/.test(local.apiUrl)) {
  throw new Error("Demonstration preparation refused a non-local host.");
}
const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("Set SYLVIA_PROVISION_PASSWORD for the local demonstration administrator.");

const seeded = spawnSync("node", ["scripts/seed-item6-demo.mjs"], { stdio: "inherit", shell: true, env: process.env });
if ((seeded.status ?? 1) !== 0) process.exit(seeded.status ?? 1);

runSql(`
  update public.profiles
    set display_name = ${sqlLiteral(DISPLAY_NAME)}
    where auth_user_id = (select id from auth.users where email = ${sqlLiteral(ADMIN_EMAIL)});
`);

const leftover = runSql(`
  select id::text || E'\\t' || name
  from public.products
  where status <> 'archived'
    and name not in (${CATALOG_NAMES.map(sqlLiteral).join(", ")});
`);
const leftovers = leftover.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.includes("\t"));
if (leftovers.length > 0) {
  const token = await signIn(local.apiUrl, local.anonKey, password);
  for (const line of leftovers) {
    const id = line.slice(0, line.indexOf("\t"));
    await archiveProduct(local.apiUrl, local.anonKey, token, id);
  }
}

const live = runSql(`select count(*) from public.products where status <> 'archived';`).trim();
console.log(`Prepared the isolated recording catalog. Live products: ${live}. Leftover test records archived: ${leftovers.length}. Display name set for the recording administrator.`);
console.log("Ordinary startup does not run this preparation. Sync the approved phone after this script.");
