import { spawnSync } from "node:child_process";
import { withEnvFile } from "./env-file.mjs";
import { assertBuildMode } from "./mode-check.mjs";

const env = withEnvFile({ ...process.env, NEXT_PUBLIC_SYLVIA_MODE: "production" });
try {
  assertBuildMode(env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Production build refused.");
  process.exit(1);
}
const result = spawnSync("npx", ["next", "build"], { env, stdio: "inherit", shell: true });
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
for (const script of ["scripts/fix-export-paths.mjs", "scripts/scan-public.mjs", "scripts/scan-server-imports.mjs"]) {
  const scan = spawnSync("node", [script], { stdio: "inherit", shell: true });
  if ((scan.status ?? 1) !== 0) process.exit(scan.status ?? 1);
}
