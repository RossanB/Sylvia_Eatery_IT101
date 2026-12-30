import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { assertBuildMode } from "./mode-check.mjs";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const versionCode = process.env.SYLVIA_ANDROID_VERSION_CODE ?? "6";
const versionName = process.env.SYLVIA_ANDROID_VERSION_NAME ?? "0.4.0-admin";

function localAuthEnv() {
  const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running.");
  return localApiFromStatus(parseEnvText(status.stdout));
}

const local = localAuthEnv();
const env = {
  ...process.env,
  SYLVIA_ANDROID_TARGET: "admin",
  NEXT_PUBLIC_SYLVIA_MODE: "android-admin",
  NEXT_PUBLIC_SYLVIA_ANDROID_SCHEMA: "3",
  NEXT_PUBLIC_SYLVIA_ANDROID_VERSION_CODE: String(versionCode),
  NEXT_PUBLIC_SYLVIA_ANDROID_VERSION_NAME: versionName,
  NEXT_PUBLIC_SUPABASE_URL: local.apiUrl,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: local.anonKey,
  NEXT_PUBLIC_SYLVIA_ENROLL_URL: process.env.NEXT_PUBLIC_SYLVIA_ENROLL_URL ?? "http://127.0.0.1:54329",
};

assertBuildMode(env);

const catalog = spawnSync("node", ["scripts/write-catalog.mjs", "--public"], { stdio: "inherit", shell: true });
if ((catalog.status ?? 1) !== 0) process.exit(catalog.status ?? 1);

const photos = spawnSync("node", ["scripts/sync-demo-photo-map.mjs"], { stdio: "inherit", shell: true });
if ((photos.status ?? 1) !== 0) process.exit(photos.status ?? 1);

const result = spawnSync("npx", ["next", "build"], { env, stdio: "inherit", shell: true });
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);

for (const script of ["scripts/fix-export-paths.mjs", "scripts/scan-public.mjs", "scripts/scan-server-imports.mjs"]) {
  const scan = spawnSync("node", [script], { stdio: "inherit", shell: true });
  if ((scan.status ?? 1) !== 0) process.exit(scan.status ?? 1);
}

if (!existsSync("android-admin")) {
  const added = spawnSync("npx", ["cap", "add", "android"], { env, stdio: "inherit", shell: true });
  if ((added.status ?? 1) !== 0) process.exit(added.status ?? 1);
}

const configured = spawnSync("node", ["scripts/configure-android-admin.mjs"], {
  env: { ...env, SYLVIA_ANDROID_VERSION_CODE: String(versionCode), SYLVIA_ANDROID_VERSION_NAME: versionName },
  stdio: "inherit",
  shell: true,
});
if ((configured.status ?? 1) !== 0) process.exit(configured.status ?? 1);

const synced = spawnSync("npx", ["cap", "sync", "android"], { env, stdio: "inherit", shell: true });
if ((synced.status ?? 1) !== 0) process.exit(synced.status ?? 1);

const reconfigured = spawnSync("node", ["scripts/configure-android-admin.mjs"], {
  env: { ...env, SYLVIA_ANDROID_VERSION_CODE: String(versionCode), SYLVIA_ANDROID_VERSION_NAME: versionName },
  stdio: "inherit",
  shell: true,
});
process.exit(reconfigured.status ?? 1);
