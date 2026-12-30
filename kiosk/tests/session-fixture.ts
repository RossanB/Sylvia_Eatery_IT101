import type pg from "pg";

export async function authenticateTestSession(client: InstanceType<typeof pg.Client>, userId: string, local = false) {
  const sessionId = crypto.randomUUID();
  await client.query(
    "insert into auth.sessions (id, user_id, created_at, updated_at) values ($1, $2, now(), now())",
    [sessionId, userId],
  );
  await client.query("select set_config('request.jwt.claim.sub', $1, $2)", [userId, local]);
  await client.query("select set_config('request.jwt.claims', $1, $2)", [
    JSON.stringify({ sub: userId, role: "authenticated", session_id: sessionId }),
    local,
  ]);
}
