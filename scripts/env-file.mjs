import fs from "node:fs";

export function withEnvFile(env, file = ".env.local") {
  if (!fs.existsSync(file)) return env;
  const next = { ...env };
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (next[key] === undefined || next[key] === "") next[key] = value;
  }
  return next;
}
