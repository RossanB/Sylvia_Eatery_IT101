import { isLocalSupabaseUrl } from "./mode-check.mjs";

export function assertLocalUrl(url, label) {
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`${label} refused a non-local Supabase host. This phase does not connect to a hosted project.`);
  }
}

export function parseEnvText(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function localApiFromStatus(env) {
  const url = env.API_URL || env.SUPABASE_URL;
  assertLocalUrl(url, "Supabase status");
  if (!env.ANON_KEY || !env.SERVICE_ROLE_KEY) {
    throw new Error("Local Supabase status did not include the anon key and service-role key.");
  }
  if (env.DB_URL && !/@(127\.0\.0\.1|localhost)[:/]/.test(env.DB_URL)) {
    throw new Error("Database URL is not local. Reset and test commands are refused.");
  }
  return { apiUrl: url, anonKey: env.ANON_KEY, serviceRoleKey: env.SERVICE_ROLE_KEY, dbUrl: env.DB_URL ?? "" };
}
