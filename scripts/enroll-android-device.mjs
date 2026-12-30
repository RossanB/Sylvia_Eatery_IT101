import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { localApiFromStatus, parseEnvText } from "./local-supabase.mjs";

const status = spawnSync("npx", ["supabase", "status", "-o", "env"], { encoding: "utf8", shell: true });
if (status.status !== 0) {
  console.error("Local Supabase is not running.");
  process.exit(1);
}
const env = localApiFromStatus(parseEnvText(status.stdout));
const port = Number(process.env.SYLVIA_ENROLL_PORT ?? 54329);

function json(response, statusCode, body, origin) {
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "access-control-allow-origin": origin || "https://localhost",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function personFromToken(token) {
  const user = await fetch(`${env.apiUrl}/auth/v1/user`, {
    headers: { apikey: env.anonKey, authorization: `Bearer ${token}` },
  });
  if (!user.ok) return null;
  const body = await user.json();
  if (!body?.id) return null;
  const profile = await fetch(`${env.apiUrl}/rest/v1/profiles?auth_user_id=eq.${body.id}&select=id,role,disabled_at`, {
    headers: { apikey: env.serviceRoleKey, authorization: `Bearer ${env.serviceRoleKey}` },
  });
  const rows = await profile.json();
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || (row.role !== "admin" && row.role !== "staff") || row.disabled_at) return null;
  const session = await fetch(`${env.apiUrl}/rest/v1/rpc/android_person_session_status`, {
    method: "POST",
    headers: { apikey: env.anonKey, authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  const sessionBody = await session.json();
  if (!session.ok || sessionBody?.ok !== true) return null;
  return row;
}

const server = createServer(async (request, response) => {
  const requestedOrigin = typeof request.headers.origin === "string" ? request.headers.origin : "https://localhost";
  const origin = requestedOrigin === "https://localhost" || requestedOrigin === "http://localhost" || requestedOrigin === "http://127.0.0.1" ? requestedOrigin : "https://localhost";
  if (request.method === "OPTIONS") {
    json(response, 204, { ok: true }, origin);
    return;
  }
  if (request.method === "GET" && request.url === "/health") {
    json(response, 200, { ok: true }, origin);
    return;
  }
  if (request.method !== "POST" || request.url !== "/enroll") {
    json(response, 404, { ok: false, error: "not_found" }, origin);
    return;
  }
  try {
    const token = String(request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const person = await personFromToken(token);
    if (!person) {
      json(response, 403, { ok: false, error: "account_required" }, origin);
      return;
    }
    await readBody(request);
    const password = `Device-${crypto.randomUUID()}`;
    const email = `android-admin-${crypto.randomUUID()}@example.test`;
    const created = await fetch(`${env.apiUrl}/auth/v1/admin/users`, {
      method: "POST",
      headers: {
        apikey: env.serviceRoleKey,
        authorization: `Bearer ${env.serviceRoleKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, password, email_confirm: true }),
    });
    const createdBody = await created.json();
    if (!created.ok || !createdBody.id) {
      json(response, 500, { ok: false, error: "device_principal_failed" }, origin);
      return;
    }
    const device = await fetch(`${env.apiUrl}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: {
        apikey: env.serviceRoleKey,
        authorization: `Bearer ${env.serviceRoleKey}`,
        "content-type": "application/json",
        prefer: "return=representation",
      },
      body: JSON.stringify({
        auth_user_id: createdBody.id,
        label: person.role === "staff" ? "Employee phone" : "Administrator phone",
        device_class: "unclassified",
        activation_state: "pending",
        origin_enabled: false,
      }),
    });
    const deviceBody = await device.json();
    if (!device.ok) {
      json(response, 500, { ok: false, error: "device_row_failed" }, origin);
      return;
    }
    json(response, 200, {
      ok: true,
      email,
      password,
      deviceId: deviceBody[0]?.id ?? deviceBody.id,
      profileId: person.id,
    }, origin);
  } catch {
    json(response, 500, { ok: false, error: "enrollment_failed" }, origin);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Operational Android enrollment is listening on 127.0.0.1:${port}.`);
});
