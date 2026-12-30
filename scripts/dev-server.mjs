import { spawn } from "node:child_process";

const child = spawn("npx", ["next", "dev", "--hostname", "127.0.0.1"], {
  stdio: "inherit",
  shell: true,
  env: { ...process.env, SYLVIA_DEV_CATALOG: "1" },
});

child.on("exit", (code) => process.exit(code ?? 0));
