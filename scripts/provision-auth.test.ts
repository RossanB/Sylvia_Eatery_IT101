import { describe, expect, it } from "vitest";

declare module "./provision-auth.mjs" {
  export function provisionIdentity(input: {
    apiUrl: string;
    serviceRoleKey: string;
    email: string;
    password: string;
    role: string;
    displayName: string;
    fetchImpl?: typeof fetch;
    failAfter?: string;
  }): Promise<unknown>;
}

import { provisionIdentity } from "./provision-auth.mjs";

describe("provision rollback", () => {
  it("deletes the Auth identity when the profile insert fails", async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/auth/v1/admin/users") && init?.method === "POST") {
        return { ok: true, json: async () => ({ id: "user-1" }) };
      }
      if (url.endsWith("/profiles")) return { ok: false, status: 400, json: async () => ({}) };
      if (url.endsWith("/auth/v1/admin/users/user-1")) return { ok: true, json: async () => ({}) };
      throw new Error(`unexpected ${url}`);
    };
    await expect(provisionIdentity({
      apiUrl: "http://127.0.0.1:54321",
      serviceRoleKey: "local-test-key",
      email: "owner@example.test",
      password: "generated-in-memory",
      role: "admin",
      displayName: "Owner",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow(/Profile was not created/);
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(true);
  });

  it("deletes the profile before the Auth identity and reports a failed cleanup", async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/auth/v1/admin/users") && init?.method === "POST") {
        return { ok: true, status: 200, json: async () => ({ id: "user-1" }) };
      }
      if (url.endsWith("/profiles") && init?.method === "POST") {
        return { ok: true, status: 201, json: async () => [{ id: "profile-1" }] };
      }
      if (url.includes("/profiles?id=eq.")) return { ok: true, status: 204, json: async () => ({}) };
      if (url.endsWith("/auth/v1/admin/users/user-1")) return { ok: false, status: 409, json: async () => ({}) };
      throw new Error(`unexpected ${url}`);
    };
    await expect(provisionIdentity({
      apiUrl: "http://127.0.0.1:54321",
      serviceRoleKey: "local-test-key",
      email: "owner@example.test",
      password: "generated-in-memory",
      role: "admin",
      displayName: "Owner",
      failAfter: "profile",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow(/Rollback failed/);
    const profileDelete = calls.findIndex((call) => call.startsWith("DELETE") && call.includes("/profiles?"));
    const authDelete = calls.findIndex((call) => call.startsWith("DELETE") && call.includes("/auth/v1/admin/users/"));
    expect(profileDelete).toBeGreaterThan(-1);
    expect(authDelete).toBeGreaterThan(profileDelete);
  });
});
