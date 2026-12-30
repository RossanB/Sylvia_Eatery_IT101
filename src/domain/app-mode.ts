import { resolveMode } from "../../scripts/mode-check.mjs";
import type { AppMode } from "@/domain/types";

export function appMode(): AppMode {
  return resolveMode({
    NEXT_PUBLIC_SYLVIA_MODE: process.env.NEXT_PUBLIC_SYLVIA_MODE,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  });
}

export function isNativeAndroidMode(mode: AppMode = appMode()): boolean {
  return mode === "android" || mode === "android-admin";
}

export function hostedSessionDecision(profile: { role: string; disabled_at: string | null } | null): "ready" | "unauthorized" {
  if (!profile || profile.disabled_at || profile.role !== "admin") return "unauthorized";
  return "ready";
}
