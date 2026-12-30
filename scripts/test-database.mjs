import { spawnSync } from "node:child_process";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: true, stdio: "inherit" });
  return result.status ?? 1;
}

function capture(command, args) {
  return spawnSync(command, args, { encoding: "utf8", shell: true });
}

const docker = capture("docker", ["version"]);
if (docker.status !== 0 || !docker.stdout.includes("Server:")) {
  console.error("Phase 2 database acceptance is blocked. Docker client or server is not available.");
  process.exit(2);
}
const info = capture("docker", ["info"]);
if (info.status !== 0) {
  console.error("Phase 2 database acceptance is blocked. The Docker engine is not ready.");
  process.exit(2);
}
const cli = capture("npx", ["supabase", "--version"]);
const version = `${cli.stdout}${cli.stderr}`.trim();
if (!version.includes("3.6.0")) {
  console.error(`Phase 2 database acceptance is blocked. Supabase CLI is ${version || "missing"}, not 3.6.0.`);
  process.exit(2);
}

console.log("Docker is available and the pinned Supabase CLI is 3.6.0.");
if (run("npx", ["supabase", "start"]) !== 0) {
  console.error("Phase 2 database acceptance is blocked. Local Supabase did not start.");
  process.exit(2);
}
if (run("npx", ["supabase", "db", "reset", "--local", "--yes"]) !== 0) {
  console.error("Phase 2 database acceptance is blocked. The explicit local reset failed. No other reset target was used.");
  process.exit(2);
}
const pgTap = run("npx", ["supabase", "test", "db"]);
const http = run("node", ["scripts/test-http.mjs"]);
const item5RegistrationHttp = run("node", ["scripts/test-item5-registration-http.mjs"]);
const item5RegistrationConcurrency = run("node", ["scripts/test-item5-registration-concurrency.mjs"]);
const item5DatasetsHttp = run("node", ["scripts/test-item5-datasets-http.mjs"]);
const item5CredentialsHttp = run("node", ["scripts/test-item5-credentials-http.mjs"]);
const item51Http = run("node", ["scripts/test-item5-1-http.mjs"]);
const item51Concurrency = run("node", ["scripts/test-item5-1-concurrency.mjs"]);
const item6SafeguardsHttp = run("node", ["scripts/test-item6-safeguards-http.mjs"]);
const item6OriginHttp = run("node", ["scripts/test-item6-origin-http.mjs"]);
const item7StaffOriginHttp = run("node", ["scripts/test-item7-staff-origin-http.mjs"]);
const item71Upgrade = run("node", ["scripts/test-m4-item71-upgrade.mjs"]);
const batch2Concurrency = run("node", ["scripts/test-m4-batch2-concurrency.mjs"]);
const batch21Concurrency = run("node", ["scripts/test-m4-batch21-concurrency.mjs"]);
const concurrency = run("node", ["scripts/test-concurrency.mjs"]);
const batch11Concurrency = run("node", ["scripts/test-m4-batch11-concurrency.mjs"]);
if (pgTap !== 0 || http !== 0 || item5RegistrationHttp !== 0 || item5RegistrationConcurrency !== 0 || item5DatasetsHttp !== 0 || item5CredentialsHttp !== 0 || item51Http !== 0 || item51Concurrency !== 0 || item6SafeguardsHttp !== 0 || item6OriginHttp !== 0 || item7StaffOriginHttp !== 0 || item71Upgrade !== 0 || concurrency !== 0 || batch11Concurrency !== 0 || batch2Concurrency !== 0 || batch21Concurrency !== 0) {
  console.error("Phase 2 database acceptance failed.");
  process.exit(1);
}
console.log("Local database, permission, HTTP, and concurrency checks passed.");
