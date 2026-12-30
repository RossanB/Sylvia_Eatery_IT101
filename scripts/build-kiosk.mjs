import { spawnSync } from "node:child_process";

const env = {
  ...process.env,
  NEXT_PUBLIC_SYLVIA_MODE: "kiosk",
  NEXT_PUBLIC_SUPABASE_URL: "",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
};

const result = spawnSync("npx", ["next", "build"], { env, stdio: "inherit", shell: true });
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
for (const script of ["scripts/fix-export-paths.mjs", "scripts/scan-public.mjs", "scripts/scan-server-imports.mjs"]) {
  const scan = spawnSync("node", [script], { stdio: "inherit", shell: true });
  if ((scan.status ?? 1) !== 0) process.exit(scan.status ?? 1);
}
