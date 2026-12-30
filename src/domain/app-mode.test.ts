import { describe, expect, it } from "vitest";
import { hostedSessionDecision } from "@/domain/app-mode";
import { isPrivilegedKey, resolveMode } from "../../scripts/mode-check.mjs";
import { secretFindings } from "../../scripts/scan-secrets.mjs";

const anon = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.signaturevalue";

describe("application mode", () => {
  it("uses the preview when no Supabase configuration is present", () => {
    expect(resolveMode({})).toBe("preview");
  });

  it("does not fall back to preview when configuration is present without a mode", () => {
    expect(() => resolveMode({ NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321", NEXT_PUBLIC_SUPABASE_ANON_KEY: anon })).toThrow(/Preview is not the fallback/);
  });

  it("refuses a production build with missing or placeholder configuration", () => {
    expect(() => resolveMode({ NEXT_PUBLIC_SYLVIA_MODE: "production" })).toThrow(/Production build refused/);
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "production",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toThrow(/Production build refused/);
  });

  it("rejects a privileged key in the public configuration", () => {
    const secret = "sb_" + "secret_example_value";
    expect(isPrivilegedKey(secret)).toBe(true);
    expect(isPrivilegedKey(anon)).toBe(false);
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "local",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: secret,
    })).toThrow(/anon key/);
  });

  it("keeps an explicit preview from becoming a hosted session", () => {
    expect(resolveMode({ NEXT_PUBLIC_SYLVIA_MODE: "preview", NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321" })).toBe("preview");
  });

  it("selects the kiosk only from the explicit mode and refuses a bundled Supabase key", () => {
    expect(resolveMode({ NEXT_PUBLIC_SYLVIA_MODE: "kiosk" })).toBe("kiosk");
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "kiosk",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toThrow(/must not include a Supabase URL/);
  });

  it("selects android only from the explicit mode and refuses a hosted fallback", () => {
    expect(resolveMode({ NEXT_PUBLIC_SYLVIA_MODE: "android" })).toBe("android");
    expect(resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "android",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toBe("android");
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "android",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toThrow(/local Supabase URL/);
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "android",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
    })).toThrow(/anon key/);
  });

  it("selects operational Android only with a local Supabase URL and anon key", () => {
    expect(() => resolveMode({ NEXT_PUBLIC_SYLVIA_MODE: "android-admin" })).toThrow(/local Supabase URL/);
    expect(resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "android-admin",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toBe("android-admin");
    expect(() => resolveMode({
      NEXT_PUBLIC_SYLVIA_MODE: "android-admin",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anon,
    })).toThrow(/local Supabase URL/);
  });
});

describe("hosted session gate", () => {
  it("does not treat a missing, disabled, or staff profile as an administrator", () => {
    expect(hostedSessionDecision(null)).toBe("unauthorized");
    expect(hostedSessionDecision({ role: "admin", disabled_at: "2026-12-16T00:00:00Z" })).toBe("unauthorized");
    expect(hostedSessionDecision({ role: "staff", disabled_at: null })).toBe("unauthorized");
    expect(hostedSessionDecision({ role: "admin", disabled_at: null })).toBe("ready");
  });
});

describe("secret scan", () => {
  it("flags a service-role token, a database password, and the canary without treating the role name alone as a secret", () => {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url");
    const token = `${header}.${payload}.signaturevalue`;
    expect(secretFindings(`token ${token}`)).toContain("service-role-jwt");
    expect(secretFindings("postgres://postgres:secret-pass@127.0.0.1:5432/postgres")).toContain("database-url-with-password");
    expect(secretFindings("SYLVIA_SECRET_CANARY_local_only")).toContain("secret-canary");
    expect(secretFindings("the service_role name appears in library source")).toEqual([]);
    expect(secretFindings(anon)).toEqual([]);
    expect(secretFindings(`prefix ${"sb_" + "secret_example_value"}`)).toContain("sb-secret-key");
    expect(secretFindings("sb_publishable_example_value")).toEqual([]);
  });
});
