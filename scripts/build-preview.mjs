import { spawnSync } from "node:child_process";

const env = {
  ...process.env,
  NEXT_PUBLIC_SYLVIA_MODE: "preview",
  NEXT_PUBLIC_SUPABASE_URL: "",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
};

const result = spawnSync("npx", ["next", "build"], { env, stdio: "inherit", shell: true });
process.exit(result.status ?? 1);
