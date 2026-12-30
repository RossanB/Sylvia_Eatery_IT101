import { Buffer } from "node:buffer";

const PLACEHOLDER = /placeholder|your-project|changeme|replace-with|example\.supabase/i;

export function resolveMode(env) {
  const mode = env.NEXT_PUBLIC_SYLVIA_MODE ?? "";
  const url = env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  if (mode === "") {
    if (url.trim() || key.trim()) {
      throw new Error("Supabase configuration is set without NEXT_PUBLIC_SYLVIA_MODE. Preview is not the fallback.");
    }
    return "preview";
  }
  if (mode !== "preview" && mode !== "local" && mode !== "production" && mode !== "kiosk" && mode !== "android" && mode !== "android-admin") {
    throw new Error(`Unknown application mode: ${mode}`);
  }
  if (mode === "kiosk") {
    if (url.trim() || key.trim()) {
      throw new Error("The kiosk build must not include a Supabase URL or anon key.");
    }
    return "kiosk";
  }
  if (mode === "android") {
    if (!url.trim() && !key.trim()) return "android";
    if (!isLocalSupabaseUrl(url)) {
      throw new Error("Android feasibility authentication may use only a local Supabase URL on 127.0.0.1 or localhost.");
    }
    if (!isPublishableKey(key)) {
      throw new Error("Android feasibility authentication requires the local anon key. Preview is not the fallback.");
    }
    return "android";
  }
  if (mode === "android-admin") {
    if (!isLocalSupabaseUrl(url)) {
      throw new Error("Operational Android authentication may use only a local Supabase URL on 127.0.0.1 or localhost.");
    }
    if (!isPublishableKey(key)) {
      throw new Error("Operational Android authentication requires the local anon key. Preview is not the fallback.");
    }
    return "android-admin";
  }
  if (mode === "local" && !isLocalSupabaseUrl(url)) {
    throw new Error("Local integration requires a Supabase URL on 127.0.0.1 or localhost.");
  }
  if (mode === "local" && !isPublishableKey(key)) {
    throw new Error("Local integration requires the anon key from the local Supabase stack.");
  }
  if (mode === "production") {
    if (!isProductionUrl(url) || !isPublishableKey(key)) {
      throw new Error("Production build refused: missing or invalid Supabase configuration.");
    }
  }
  return mode;
}

export function assertBuildMode(env) {
  return resolveMode(env);
}

function isPublishableKey(key) {
  return typeof key === "string" && key.trim().length >= 20 && !PLACEHOLDER.test(key) && !isPrivilegedKey(key);
}

export function isPrivilegedKey(key) {
  if (typeof key !== "string") return false;
  if (/sb_secret_[A-Za-z0-9_-]+/.test(key)) return true;
  const parts = key.split(".");
  if (parts.length !== 3) return false;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /"role"\s*:\s*"service_role"/.test(json);
  } catch {
    return false;
  }
}

export function isLocalSupabaseUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  } catch {
    return false;
  }
}

function isProductionUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return false;
    if (PLACEHOLDER.test(parsed.hostname) || PLACEHOLDER.test(url)) return false;
    return parsed.hostname.endsWith(".supabase.co");
  } catch {
    return false;
  }
}
