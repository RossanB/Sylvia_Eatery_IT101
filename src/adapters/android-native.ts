import { Capacitor } from "@capacitor/core";

export const ANDROID_CONFIG_ERROR =
  "Android configuration failed. The native bridge, SQLite plugin, or secure storage is missing. Preview, kiosk, and hosted mode are not used.";

export function androidSchemaTarget(): number {
  const raw = process.env.NEXT_PUBLIC_SYLVIA_ANDROID_SCHEMA ?? "1";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return 1;
  return value;
}

export function androidAuthConfigured(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  return url.trim().length > 0 && key.trim().length > 0;
}

export function assertAndroidNative(): void {
  if (typeof window === "undefined") {
    throw new Error(ANDROID_CONFIG_ERROR);
  }
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") {
    throw new Error(ANDROID_CONFIG_ERROR);
  }
  if (!Capacitor.isPluginAvailable("CapacitorSQLite")) {
    throw new Error(ANDROID_CONFIG_ERROR);
  }
  if (!Capacitor.isPluginAvailable("SecureStoragePlugin")) {
    throw new Error(ANDROID_CONFIG_ERROR);
  }
}
