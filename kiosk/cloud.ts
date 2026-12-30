import fs from "node:fs";
import path from "node:path";

export type SyncQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

export class CloudError extends Error {
  constructor(message: string, readonly kind: "network" | "unauthorized" | "revoked" | "incompatible" | "held" | "rejected") {
    super(message);
    this.name = "CloudError";
  }
}

export type CloudApi = {
  snapshot(): Promise<Record<string, unknown>>;
  report(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  push(events: unknown[]): Promise<{ results: Array<{ event_id: string; status: string; reason?: string; device_id?: string; generation?: number; device_seq?: number; payload_hash?: string }> }>;
  pull(cursor: number): Promise<Record<string, unknown>>;
  ack(ids: string[]): Promise<void>;
  lease(): Promise<Record<string, unknown> | null>;
  reviewState?(rowId: string): Promise<Record<string, unknown>>;
  generationOutcomes?(generation: number, events: Array<{ event_id: string; device_seq: number; payload_hash: string }>): Promise<Record<string, unknown>>;
};

type Credential = { apiUrl: string; anonKey: string; email: string; password: string; deviceId: string };
type Session = { accessToken: string; refreshToken: string; expiresAt: number };

const timeoutMs = 10_000;

function assertLocal(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")) {
    throw new CloudError("The device credential is not a local Supabase URL.", "unauthorized");
  }
}

export function credentialOutsideRepo(filePath: string): boolean {
  const repo = path.resolve(process.cwd());
  const resolved = path.resolve(filePath);
  const relative = path.relative(repo, resolved);
  return relative.startsWith("..") || path.isAbsolute(relative);
}

export function readDeviceCredential(filePath: string): Credential | null {
  if (!credentialOutsideRepo(filePath)) throw new CloudError("The device credential must stay outside this project.", "unauthorized");
  if (!fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<Credential>;
  if (!parsed.apiUrl || !parsed.anonKey || !parsed.email || !parsed.password || !parsed.deviceId) {
    throw new CloudError("The device credential is incomplete.", "unauthorized");
  }
  assertLocal(parsed.apiUrl);
  return { apiUrl: parsed.apiUrl, anonKey: parsed.anonKey, email: parsed.email, password: parsed.password, deviceId: parsed.deviceId };
}

function classify(status: number, body: string): CloudError {
  if (/device_revoked|device_unauthorized/.test(body)) return new CloudError("This kiosk is revoked.", "revoked");
  if (status === 401 || status === 403) return new CloudError("This kiosk could not sign in to the cloud.", "unauthorized");
  if (/stale_generation|missing_sequence|sequence_conflict|payload_conflict|uncertain_restore|generation_recovery/.test(body)) {
    const reason = body.match(/stale_generation|missing_sequence|sequence_conflict|payload_conflict|uncertain_restore|generation_recovery/)?.[0] ?? "hold";
    return new CloudError(reason, "held");
  }
  if (/unsupported_payload|schema_version/.test(body)) return new CloudError("This kiosk version cannot synchronize.", "incompatible");
  if (/sku_exhausted|sku_lease_denied|sku_consumed/.test(body)) return new CloudError(body.slice(0, 180), "rejected");
  if (status >= 500) return new CloudError("The cloud is unavailable.", "network");
  return new CloudError(body.slice(0, 180) || "The cloud rejected the request.", "rejected");
}

async function requestJson(url: string, init: RequestInit): Promise<{ status: number; body: string }> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: response.status, body: await response.text() };
  } catch {
    throw new CloudError("The cloud is unavailable.", "network");
  }
}

export function cloudFromCredential(filePath: string): CloudApi | null {
  const credential = readDeviceCredential(filePath);
  if (!credential) return null;
  let session: Session | null = null;

  async function signIn(): Promise<Session> {
    const response = await requestJson(`${credential!.apiUrl}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: credential!.anonKey, authorization: `Bearer ${credential!.anonKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: credential!.email, password: credential!.password }),
    });
    if (response.status !== 200) throw classify(response.status, response.body);
    const parsed = JSON.parse(response.body) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!parsed.access_token || !parsed.refresh_token) throw new CloudError("This kiosk could not sign in to the cloud.", "unauthorized");
    session = { accessToken: parsed.access_token, refreshToken: parsed.refresh_token, expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000 };
    return session;
  }

  async function refresh(current: Session): Promise<Session> {
    const response = await requestJson(`${credential!.apiUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: credential!.anonKey, authorization: `Bearer ${credential!.anonKey}`, "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: current.refreshToken }),
    });
    if (response.status !== 200) return signIn();
    const parsed = JSON.parse(response.body) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!parsed.access_token || !parsed.refresh_token) return signIn();
    session = { accessToken: parsed.access_token, refreshToken: parsed.refresh_token, expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000 };
    return session;
  }

  async function token(): Promise<string> {
    const current = !session || session.expiresAt - Date.now() < 60_000 ? (session ? await refresh(session) : await signIn()) : session;
    return current.accessToken;
  }

  async function rpc(name: string, args: Record<string, unknown>, retry = true): Promise<unknown> {
    const access = await token();
    const response = await requestJson(`${credential!.apiUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: credential!.anonKey, authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    if (response.status === 401 && retry) {
      session = null;
      await signIn();
      return rpc(name, args, false);
    }
    if (response.status < 200 || response.status >= 300) throw classify(response.status, response.body);
    return response.body ? JSON.parse(response.body) : null;
  }

  return {
    snapshot: async () => {
      const body = await rpc("sync_snapshot", {}) as Record<string, unknown> | null;
      if (!body || body.error === "device_unauthorized") throw new CloudError("This device is not registered.", "unauthorized");
      if (body.device_id !== credential!.deviceId) throw new CloudError("This snapshot is for a different device.", "unauthorized");
      return body;
    },
    report: async (body) => await rpc("sync_report", { p_report: body }) as Record<string, unknown>,
    push: async (events) => await rpc("sync_push", { p_events: events }) as { results: Array<{ event_id: string; status: string; reason?: string }> },
    pull: async (cursor) => await rpc("sync_pull", { p_cursor: cursor }) as Record<string, unknown>,
    ack: async (ids) => { await rpc("sync_ack", { p_command_ids: ids }); },
    lease: async () => await rpc("sync_issue_lease", { p_size: 100 }) as Record<string, unknown> | null,
    reviewState: async (rowId) => await rpc("sync_import_review_state", { p_row_id: rowId }) as Record<string, unknown>,
    generationOutcomes: async (generation, events) => await rpc("sync_generation_outcomes", { p_generation: generation, p_events: events }) as Record<string, unknown>,
  };
}

export function cloudFromQuery(query: SyncQuery): CloudApi {
  return {
    async snapshot() {
      await query("begin isolation level repeatable read");
      try {
        const first = await query("select public.sync_snapshot() as result");
        await query("commit");
        const snapshot = first.rows[0]?.result as Record<string, unknown> | undefined;
        if (!snapshot || snapshot.error === "device_unauthorized") throw new CloudError("This device is not registered.", "unauthorized");
        return snapshot;
      } catch (error) {
        await query("rollback").catch(() => undefined);
        throw error;
      }
    },
    async report(body) {
      const result = await query("select public.sync_report($1::jsonb) as result", [JSON.stringify(body)]);
      return result.rows[0]?.result as Record<string, unknown>;
    },
    async push(events) {
      try {
        const result = await query("select public.sync_push($1::jsonb) as result", [JSON.stringify(events)]);
        return (result.rows[0]?.result as { results: Array<{ event_id: string; status: string; reason?: string }> }) ?? { results: [] };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/stale_generation|missing_sequence|sequence_conflict|payload_conflict/.test(message)) throw new CloudError(message, "held");
        throw error;
      }
    },
    async pull(cursor) {
      const result = await query("select public.sync_pull($1::bigint) as result", [cursor]);
      return result.rows[0]?.result as Record<string, unknown>;
    },
    async ack(ids) {
      await query("select public.sync_ack($1::uuid[]) as result", [ids]);
    },
    async lease() {
      const result = await query("select public.sync_issue_lease(100) as result");
      return result.rows[0]?.result as Record<string, unknown> | null;
    },
    async reviewState(rowId) {
      const result = await query("select public.sync_import_review_state($1::uuid) as result", [rowId]);
      return result.rows[0]?.result as Record<string, unknown>;
    },
    async generationOutcomes(generation, events) {
      const result = await query("select public.sync_generation_outcomes($1::integer, $2::jsonb) as result", [generation, JSON.stringify(events)]);
      return result.rows[0]?.result as Record<string, unknown>;
    },
  };
}
