import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
export const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 } as const;

export function hashPassword(password: string, salt = randomBytes(16)): { salt: Buffer; hash: Buffer } {
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return { salt, hash };
}

export function passwordMatches(password: string, salt: Buffer, hash: Buffer): boolean {
  const candidate = scryptSync(password, salt, hash.length, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return candidate.length === hash.length && timingSafeEqual(candidate, hash);
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type SessionRow = {
  token_hash: string;
  identity_id: string;
  locked: number;
  expires_at: string;
  login_name: string;
  display_name: string;
  role: "admin" | "staff";
  employee_id: string;
  credential_epoch: number;
};

export function storeCredential(db: KioskSqlite, identityId: string, salt: Buffer, hash: Buffer): void {
  db.prepare(`insert into credential_secrets (identity_id, password_salt, password_hash) values (?, ?, ?)
    on conflict (identity_id) do update set password_salt = excluded.password_salt, password_hash = excluded.password_hash`).run(identityId, salt, hash);
}

export function readCredential(db: KioskSqlite, identityId: string): { password_salt: Buffer; password_hash: Buffer } | undefined {
  return db.prepare("select password_salt, password_hash from credential_secrets where identity_id = ?").get(identityId) as { password_salt: Buffer; password_hash: Buffer } | undefined;
}

export function grantSyntheticVerifier(db: KioskSqlite, identityId: string, now = new Date()): void {
  if (process.env.SYLVIA_KIOSK_RUNTIME === "production") throw new Error("A synthetic verifier cannot be used on this kiosk.");
  const identity = db.prepare("select credential_epoch from identities where id = ?").get(identityId) as { credential_epoch: number };
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, fixture_at, synthetic)
    values (?, ?, ?, ?, 1)
    on conflict (identity_id) do update set credential_epoch = excluded.credential_epoch, verifier_expires_at = excluded.verifier_expires_at, fixture_at = excluded.fixture_at, synthetic = 1`).run(
    identityId, identity.credential_epoch, expires, now.toISOString(),
  );
}

export function verifierProblem(db: KioskSqlite, identityId: string, now = new Date()): string | null {
  const identity = db.prepare("select credential_epoch, active from identities where id = ?").get(identityId) as { credential_epoch: number; active: number } | undefined;
  if (!identity || identity.active !== 1) return "That account is disabled.";
  const row = db.prepare("select verifier_expires_at, credential_epoch, synthetic from offline_verifiers where identity_id = ?").get(identityId) as { verifier_expires_at: string | null; credential_epoch: number; synthetic: number } | undefined;
  if (!row) return "The offline verifier is missing.";
  if (row.credential_epoch !== identity.credential_epoch) return "The offline verifier does not match this account.";
  if (row.synthetic === 1 && process.env.SYLVIA_KIOSK_RUNTIME === "production") return "A synthetic verifier cannot be used on this kiosk.";
  if (!row.verifier_expires_at || row.verifier_expires_at <= now.toISOString()) return "The offline verifier has expired.";
  return null;
}

export function verifierOpen(db: KioskSqlite, identityId: string, now = new Date()): boolean {
  return verifierProblem(db, identityId, now) === null;
}

export function createSession(db: KioskSqlite, identityId: string, now = new Date()): string {
  const problem = verifierProblem(db, identityId, now);
  if (problem) throw new Error(problem);
  const identity = db.prepare("select credential_epoch from identities where id = ?").get(identityId) as { credential_epoch: number };
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(now.getTime() + 16 * 60 * 60 * 1000).toISOString();
  db.prepare("delete from sessions where identity_id = ?").run(identityId);
  db.prepare("insert into sessions (token_hash, identity_id, locked, created_at, expires_at, credential_epoch) values (?, ?, 0, ?, ?, ?)").run(
    tokenHash(token), identityId, now.toISOString(), expires, identity.credential_epoch,
  );
  return token;
}

export function readSession(db: KioskSqlite, token: string, now = new Date()): SessionRow | undefined {
  const row = db.prepare(`
    select sessions.token_hash, sessions.identity_id, sessions.locked, sessions.expires_at,
           identities.login_name, identities.display_name, identities.role, identities.employee_id, identities.credential_epoch
    from sessions join identities on identities.id = sessions.identity_id
    where sessions.token_hash = ?
      and identities.active = 1
      and sessions.credential_epoch = identities.credential_epoch
  `).get(tokenHash(token)) as SessionRow | undefined;
  if (!row || row.expires_at <= now.toISOString()) return undefined;
  if (!verifierOpen(db, row.identity_id, now)) return undefined;
  return row;
}

export function registerFailure(db: KioskSqlite, loginName: string, now = new Date()): void {
  db.prepare("insert into auth_failures (login_name, failed_at) values (?, ?)").run(loginName, now.toISOString());
  const since = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
  const count = db.prepare("select count(*) as n from auth_failures where login_name = ? and failed_at >= ?").get(loginName, since) as { n: number };
  if (count.n >= 5) {
    const until = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
    db.prepare("update identities set lockout_until = ? where login_name = ?").run(until, loginName);
  }
}

export function lockedOut(db: KioskSqlite, loginName: string, now = new Date()): boolean {
  const row = db.prepare("select lockout_until from identities where login_name = ?").get(loginName) as { lockout_until: string | null } | undefined;
  return Boolean(row?.lockout_until && row.lockout_until > now.toISOString());
}
