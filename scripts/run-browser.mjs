import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { provisionIdentity } from "./provision-auth.mjs";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const mode = process.argv[2] ?? "preview";
const isolatedKeys = [
  "SYLVIA_KIOSK_E2E", "SYLVIA_KIOSK_RESTARTED", "SYLVIA_KIOSK_URL", "SYLVIA_KIOSK_LOGIN", "SYLVIA_KIOSK_STAFF",
  "SYLVIA_KIOSK_PASSWORD", "SYLVIA_KIOSK_ROLE", "SYLVIA_KIOSK_NAME", "SYLVIA_KIOSK_SYNTHETIC", "SYLVIA_KIOSK_PROFILE_ID",
  "SYLVIA_KIOSK_EMPLOYEE_ID", "SYLVIA_KIOSK_PORT", "SYLVIA_KIOSK_RUNTIME", "SYLVIA_LOCAL_E2E", "SYLVIA_SYNC_E2E",
  "SYLVIA_SYNC_PRODUCT_ID", "SYLVIA_SYNC_DEVICE_ID", "SYLVIA_DEVICE_CREDENTIAL", "SYLVIA_DATA_DIR", "SYLVIA_SYNC_FAULT",
  "SYLVIA_PROVISION_PASSWORD", "SYLVIA_SYNTHETIC_SKU_LEASE", "NEXT_PUBLIC_SYLVIA_MODE", "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY",
];

function environment(extra = {}) {
  const env = { ...process.env };
  for (const key of isolatedKeys) delete env[key];
  return { ...env, ...extra };
}

function localStatus() {
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  return localApiFromStatus(parseEnvText(status.stdout));
}

function run(command, args, env, shell = true) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: "inherit", shell });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}`));
    });
  });
}

async function waitReady(url) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if ((await response.json()).ready) return;
    } catch { /* The kiosk is still starting. */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The kiosk did not become ready.");
}

function startKiosk(dataDir, port, extra = {}) {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: environment({ SYLVIA_DATA_DIR: dataDir, SYLVIA_KIOSK_PORT: String(port), SYLVIA_KIOSK_RUNTIME: "test", ...extra }),
    stdio: "inherit",
  });
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function preview() {
  await run("npm", ["run", "build"], environment());
  await run("npx", ["playwright", "test", "e2e/preview.spec.ts", "e2e/overflow.spec.ts"], environment());
}

async function kiosk() {
  await run("npm", ["run", "build:kiosk"], environment());
  await run("npm", ["run", "kiosk:compile"], environment());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-browser-"));
  const password = `synthetic-${crypto.randomUUID()}`;
  const port = 3010;
  const url = `http://127.0.0.1:${port}`;
  for (const person of [
    ["owner", "admin", "Owner"],
    ["mina", "staff", "Mina"],
  ]) {
    await run(process.execPath, ["kiosk/dist/provision.js"], environment({
      SYLVIA_DATA_DIR: dataDir,
      SYLVIA_KIOSK_LOGIN: person[0],
      SYLVIA_KIOSK_PASSWORD: password,
      SYLVIA_KIOSK_ROLE: person[1],
      SYLVIA_KIOSK_NAME: person[2],
      SYLVIA_KIOSK_SYNTHETIC: "1",
      SYLVIA_KIOSK_RUNTIME: "test",
      SYLVIA_SYNTHETIC_SKU_LEASE: person[1] === "admin" ? "1" : "0",
    }), false);
  }
  const browserEnv = {
    SYLVIA_KIOSK_E2E: "1",
    SYLVIA_KIOSK_URL: url,
    SYLVIA_KIOSK_LOGIN: "owner",
    SYLVIA_KIOSK_STAFF: "mina",
    SYLVIA_KIOSK_PASSWORD: password,
    SYLVIA_DATA_DIR: dataDir,
  };
  let child = startKiosk(dataDir, port);
  try {
    await waitReady(url);
    await run("npx", ["playwright", "test", "e2e/kiosk.spec.ts", "--project=desktop"], environment(browserEnv));
    await stopProcess(child);
    child = startKiosk(dataDir, port);
    await waitReady(url);
    await run("npx", ["playwright", "test", "e2e/kiosk.spec.ts", "--project=desktop"], environment({ ...browserEnv, SYLVIA_KIOSK_RESTARTED: "1" }));
  } finally {
    await stopProcess(child);
  }
}

async function local() {
  const env = localStatus();
  const email = `admin-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomUUID();
  const identity = await provisionIdentity({
    apiUrl: env.apiUrl,
    serviceRoleKey: env.serviceRoleKey,
    email,
    password,
    role: "admin",
    displayName: "Synthetic admin",
  });
  const browserFile = path.join(process.cwd(), ".env.browser");
  fs.writeFileSync(browserFile, `EMAIL=${email}\nPASSWORD=${password}\n`);
  try {
    await run("npm", ["run", "build:local"], environment({
      NEXT_PUBLIC_SYLVIA_MODE: "local",
      NEXT_PUBLIC_SUPABASE_URL: env.apiUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: env.anonKey,
    }));
    await run("npx", ["playwright", "test", "e2e/local-integration.spec.ts", "e2e/item5-1-devices.spec.ts", "--project=desktop", "--workers=1"], environment({
      SYLVIA_LOCAL_E2E: "1",
    }));
  } finally {
    fs.rmSync(browserFile, { force: true });
    const headers = { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}` };
    if (identity.employeeId) await fetch(`${env.apiUrl}/rest/v1/employees?id=eq.${identity.employeeId}`, { method: "DELETE", headers }).catch(() => undefined);
    if (identity.profileId) await fetch(`${env.apiUrl}/rest/v1/profiles?id=eq.${identity.profileId}`, { method: "DELETE", headers }).catch(() => undefined);
    await fetch(`${env.apiUrl}/auth/v1/admin/users/${identity.authUserId}`, { method: "DELETE", headers }).catch(() => undefined);
  }
}

async function syncScreens() {
  const env = localStatus();
  const password = crypto.randomUUID();
  const deviceEmail = `device-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-${crypto.randomUUID()}@example.test`;
  const productId = crypto.randomUUID();
  const batchId = crypto.randomUUID();
  const device = await provisionIdentity({
    apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey, email: deviceEmail, password, kind: "device", label: "Screenshot kiosk",
  });
  const admin = await provisionIdentity({
    apiUrl: env.apiUrl, serviceRoleKey: env.serviceRoleKey, email: adminEmail, password, role: "admin", displayName: "Screenshot admin",
  });
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: env.dbUrl });
  await client.connect();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-sync-browser-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-${crypto.randomUUID()}.json`);
  const port = 3011;
  let child = null;
  try {
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query(
      "insert into public.products (id, name, status, base_unit, location_id, track_stock, selling_price_centavos) select $1, 'Sync crackers', 'active', 'piece', id, true, 2500 from public.locations where is_default",
      [productId],
    );
    await client.query("insert into public.stock_batches (id, product_id, quantity) values ($1, $2, 4)", [batchId, productId]);
    await client.query("insert into public.stock_balances (product_id, quantity, has_baseline, inventory_revision) values ($1, 4, true, 1)", [productId]);
    await client.query("commit");
    fs.writeFileSync(credentialPath, JSON.stringify({
      apiUrl: env.apiUrl, anonKey: env.anonKey, email: deviceEmail, password, deviceId: device.deviceId,
    }));
    await run("npm", ["run", "build:kiosk"], environment());
    await run("npm", ["run", "kiosk:compile"], environment());
    child = startKiosk(dataDir, port, { SYLVIA_DEVICE_CREDENTIAL: credentialPath });
    await waitReady(`http://127.0.0.1:${port}`);
    const { default: Database } = await import("better-sqlite3");
    const { hashPassword, storeCredential } = await import("../kiosk/dist/auth.js");
    let installed = false;
    for (let attempt = 0; attempt < 40 && !installed; attempt += 1) {
      try {
        const probe = new Database(path.join(dataDir, "sylvia.sqlite"), { readonly: true, fileMustExist: true });
        installed = Boolean(probe.prepare("select id from products where id = ?").get(productId));
        probe.close();
      } catch { installed = false; }
      if (!installed) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!installed) throw new Error("The kiosk did not install the synthetic product.");
    const verifier = hashPassword(password);
    const opened = new Database(path.join(dataDir, "sylvia.sqlite"));
    storeCredential(opened, admin.profileId, verifier.salt, verifier.hash);
    opened.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, ?, 0)").run(admin.profileId, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    opened.close();
    await run("npx", ["playwright", "test", "e2e/sync-states.spec.ts", "--project=desktop"], environment({
      SYLVIA_SYNC_E2E: "1",
      SYLVIA_KIOSK_URL: `http://127.0.0.1:${port}`,
      SYLVIA_KIOSK_LOGIN: `person-${admin.profileId}`,
      SYLVIA_KIOSK_PASSWORD: password,
      SYLVIA_DATA_DIR: dataDir,
      SYLVIA_SYNC_PRODUCT_ID: productId,
      SYLVIA_SYNC_DEVICE_ID: device.deviceId,
      SYLVIA_SYNC_ADMIN_EMAIL: adminEmail,
    }));
  } finally {
    await stopProcess(child);
    fs.rmSync(credentialPath, { force: true });
    await client.query("update public.products set status = 'archived' where id = $1", [productId]).catch(() => undefined);
    await client.query("delete from public.sku_consumptions where device_id = $1", [device.deviceId]).catch(() => undefined);
    await client.query("delete from public.sku_leases where device_id = $1", [device.deviceId]).catch(() => undefined);
    await client.query("delete from public.kiosk_devices where id = $1", [device.deviceId]).catch(() => undefined);
    await client.end().catch(() => undefined);
    const headers = { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}` };
    for (const id of [admin.employeeId, admin.profileId]) {
      if (!id) continue;
      const table = id === admin.employeeId ? "employees" : "profiles";
      await fetch(`${env.apiUrl}/rest/v1/${table}?id=eq.${id}`, { method: "DELETE", headers }).catch(() => undefined);
    }
    for (const id of [device.authUserId, admin.authUserId]) {
      await fetch(`${env.apiUrl}/auth/v1/admin/users/${id}`, { method: "DELETE", headers }).catch(() => undefined);
    }
  }
}

const modes = { preview, local, kiosk, sync: syncScreens };
const selected = modes[mode];
if (!selected) {
  console.error(`Unsupported browser mode "${mode}". Use preview, local, kiosk, or sync.`);
  process.exit(1);
}
selected().catch((error) => {
  console.error(error instanceof Error ? error.message : "The browser workflow failed.");
  process.exit(1);
});
