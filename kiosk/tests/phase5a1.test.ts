import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { grantSyntheticVerifier, hashPassword, storeCredential, type SessionRow } from "../auth.js";
import type { CloudApi } from "../cloud.js";
import { openKiosk } from "../db.js";
import { reviewImport, stageImport } from "../ledger.js";
import { refuseUnversionedImportCommand, runSync } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const port = 3189;
const base = `http://127.0.0.1:${port}`;

type Status = { API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string };

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5a1-"));
  const kiosk = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  const deviceId = crypto.randomUUID();
  kiosk.db.prepare("update device_state set device_id = ?, fence_status = 'healthy', generation = 1, bootstrap_completed = 0 where id = 1").run(deviceId);
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(kiosk.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "Owner", role: "admin", employee_id: crypto.randomUUID(), credential_epoch: 1,
  } as SessionRow;
  return { kiosk, session, dataDir, deviceId, reviewerId: id };
}

function stage(kiosk: ReturnType<typeof openKiosk>, session: SessionRow, dataDir: string, name: string) {
  stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: `${name}.csv`, delimiter: ",", text: `name\n${name}\n`,
    mapping: { name: "name" }, sourceDir: dataDir,
  });
  return kiosk.db.prepare("select id, job_id, draft_id, source_key, record_version, review_status from import_rows where job_id = (select id from import_jobs where file_name = ?)").get(`${name}.csv`) as {
    id: string; job_id: string; draft_id: string; source_key: string; record_version: number; review_status: string;
  };
}

function cloudFor(commands: Array<Record<string, unknown>>, reviewState?: CloudApi["reviewState"]): CloudApi {
  return {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1 }),
    push: async () => ({ results: [] }),
    pull: async () => ({ schema_version: 1, server_time: "2026-12-19T03:00:00.000Z", commands }),
    ack: async () => undefined,
    lease: async () => null,
    reviewState,
  };
}

function command(input: { id?: string; cursor: number; rowId: string; jobId?: string; action: string; productId?: string | null; expected?: number | null; resulting?: number | null }): Record<string, unknown> {
  const payload: Record<string, unknown> = { row_id: input.rowId, action: input.action };
  if (input.jobId) payload.job_id = input.jobId;
  if (input.productId !== undefined) payload.product_id = input.productId;
  if (input.expected) payload.expected_version = input.expected;
  if (input.resulting) payload.record_version = input.resulting;
  return {
    id: input.id ?? crypto.randomUUID(),
    cursor: input.cursor,
    command_type: "import_row_reviewed",
    created_at: "2026-12-19T02:00:00.000Z",
    base_version: input.expected ?? null,
    payload,
  };
}

function snapshot(db: ReturnType<typeof openKiosk>["db"], rowId: string, commandId: string) {
  return {
    row: db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(rowId),
    mapping: db.prepare("select product_id from source_mappings").all(),
    inbox: (db.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n,
    cursor: (db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string } | undefined)?.cursor ?? "0",
    acks: (db.prepare("select count(*) as n from pending_acks where command_id = ?").get(commandId) as { n: number }).n,
  };
}

async function pull(kiosk: ReturnType<typeof openKiosk>, item: Record<string, unknown>) {
  await runSync(kiosk.db, cloudFor([item]), { force: true });
}

test("the same approval and the same target is a duplicate", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Same approval");
  const first = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, first);
  assert.equal((kiosk.db.prepare("select review_status, record_version from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number }).review_status, "approved");
  const again = command({ cursor: 2, rowId: row.id, jobId: row.job_id, action: "approve", productId: row.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, again);
  const stored = kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string };
  assert.equal(stored.review_status, "approved");
  assert.equal(stored.record_version, 2);
  assert.equal(stored.draft_id, row.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(again.id)) as { n: number }).n, 1);
  kiosk.close();
});

test("the same approval for a different target is rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Other approval");
  const other = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Unrelated tin', 'active', 'piece')").run(other);
  await pull(kiosk, command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 1, resulting: 2 }));
  const before = snapshot(kiosk.db, row.id, "none");
  const conflicted = command({ cursor: 2, rowId: row.id, jobId: row.job_id, action: "approved", productId: other, expected: 1, resulting: 2 });
  await pull(kiosk, conflicted);
  assert.deepEqual(kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id), before.row);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(conflicted.id)) as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, "1");
  assert.equal((kiosk.db.prepare("select count(*) as n from pending_acks where command_id = ?").get(String(conflicted.id)) as { n: number }).n, 0);
  kiosk.close();
});

test("a missing or contradictory draft identity is rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Missing draft");
  kiosk.db.prepare("update import_rows set draft_id = null where id = ?").run(row.id);
  const missing = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, missing);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(missing.id)) as { n: number }).n, 0);
  kiosk.db.prepare("update import_rows set draft_id = ? where id = ?").run(row.draft_id, row.id);
  const other = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Other draft', 'draft', 'piece')").run(other);
  const contradicted = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: other, expected: 1, resulting: 2 });
  await pull(kiosk, contradicted);
  assert.equal((kiosk.db.prepare("select review_status, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; draft_id: string }).draft_id, row.draft_id);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  kiosk.close();
});

test("an unrelated existing product does not prove an approval", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Unrelated product");
  const other = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Shelf water', 'active', 'piece')").run(other);
  const incoming = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: other, expected: 1, resulting: 2 });
  await pull(kiosk, incoming);
  const stored = kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string };
  assert.equal(stored.review_status, "pending");
  assert.equal(stored.record_version, 1);
  assert.equal(stored.draft_id, row.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(incoming.id)) as { n: number }).n, 0);
  kiosk.close();
});

test("the same link and the same target is a duplicate", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Same link");
  const productId = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Linked crackers', 'active', 'piece')").run(productId);
  await pull(kiosk, command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "linked", productId, expected: 1, resulting: 2 }));
  const again = command({ cursor: 2, rowId: row.id, jobId: row.job_id, action: "link", productId, expected: 1, resulting: 2 });
  await pull(kiosk, again);
  const stored = kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string };
  assert.equal(stored.review_status, "linked");
  assert.equal(stored.record_version, 2);
  assert.equal(stored.draft_id, productId);
  assert.equal((kiosk.db.prepare("select product_id from source_mappings").get() as { product_id: string }).product_id, productId);
  kiosk.close();
});

test("the same link for a different target is rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Other link");
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Link A', 'active', 'piece')").run(first);
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Link B', 'active', 'piece')").run(second);
  await pull(kiosk, command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "linked", productId: first, expected: 1, resulting: 2 }));
  const conflicted = command({ cursor: 2, rowId: row.id, jobId: row.job_id, action: "linked", productId: second, expected: 1, resulting: 2 });
  await pull(kiosk, conflicted);
  assert.equal((kiosk.db.prepare("select draft_id from import_rows where id = ?").get(row.id) as { draft_id: string }).draft_id, first);
  assert.equal((kiosk.db.prepare("select product_id from source_mappings").get() as { product_id: string }).product_id, first);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(conflicted.id)) as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, "1");
  kiosk.close();
});

test("a contradictory rejection identity is rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Reject identity");
  const other = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Reject other', 'active', 'piece')").run(other);
  const incoming = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "rejected", productId: other, expected: 1, resulting: 2 });
  await pull(kiosk, incoming);
  assert.equal((kiosk.db.prepare("select review_status, record_version from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select record_version from import_rows where id = ?").get(row.id) as { record_version: number }).record_version, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(incoming.id)) as { n: number }).n, 0);
  kiosk.close();
});

test("an incorrect job identity is rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Wrong job");
  const incoming = command({ cursor: 1, rowId: row.id, jobId: crypto.randomUUID(), action: "approved", productId: row.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, incoming);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(incoming.id)) as { n: number }).n, 0);
  kiosk.close();
});

test("invalid expected and resulting versions are rejected", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Bad versions");
  const badExpected = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 2, resulting: 3 });
  await pull(kiosk, badExpected);
  assert.equal((kiosk.db.prepare("select review_status, record_version from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number }).record_version, 1);
  const badResult = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 1, resulting: 4 });
  await pull(kiosk, badResult);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(badResult.id)) as { n: number }).n, 0);
  kiosk.close();
});

test("a historical decision is distinct from an ordinary duplicate", async () => {
  const { kiosk, session, dataDir } = setup();
  const row = stage(kiosk, session, dataDir, "Historical");
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "approve", productId: row.draft_id, expectedVersion: 1 });
  kiosk.db.prepare("update import_rows set record_version = 1 where id = ?").run(row.id);
  const historical = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action: "approved", productId: row.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, historical);
  const kept = kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string };
  assert.equal(kept.review_status, "approved");
  assert.equal(kept.record_version, 1);
  assert.equal(kept.draft_id, row.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(historical.id)) as { n: number }).n, 1);

  const ordinary = stage(kiosk, session, dataDir, "Ordinary");
  await pull(kiosk, command({ cursor: 2, rowId: ordinary.id, jobId: ordinary.job_id, action: "approved", productId: ordinary.draft_id, expected: 1, resulting: 2 }));
  const replay = command({ cursor: 3, rowId: ordinary.id, jobId: ordinary.job_id, action: "approved", productId: ordinary.draft_id, expected: 1, resulting: 2 });
  await pull(kiosk, replay);
  assert.equal((kiosk.db.prepare("select record_version from import_rows where id = ?").get(ordinary.id) as { record_version: number }).record_version, 2);
  const bypass = command({ cursor: 4, rowId: ordinary.id, jobId: ordinary.job_id, action: "approved", productId: ordinary.draft_id, expected: 2, resulting: 3 });
  await pull(kiosk, bypass);
  assert.equal((kiosk.db.prepare("select record_version from import_rows where id = ?").get(ordinary.id) as { record_version: number }).record_version, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(bypass.id)) as { n: number }).n, 0);
  kiosk.close();
});

async function holdCommand(kiosk: ReturnType<typeof openKiosk>, row: { id: string; job_id: string }, cursor: number, productId?: string) {
  const held = command({ cursor, rowId: row.id, jobId: row.job_id, action: "approved", productId: productId ?? null });
  await pull(kiosk, held);
  const conflict = kiosk.db.prepare("select id from sync_conflicts where command_id = ? and status = 'open'").get(String(held.id)) as { id: string };
  return { held, conflict };
}

function evidence(deviceId: string, row: { id: string; job_id: string; draft_id: string }, extra: Record<string, unknown> = {}) {
  return {
    device_id: deviceId,
    generation: 1,
    row_id: row.id,
    job_id: row.job_id,
    review_status: "pending",
    record_version: 1,
    draft_id: row.draft_id,
    decision_product_id: null,
    mapping_product_id: null,
    ...extra,
  };
}

test("an unverified refusal status keeps the command held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Unverified status");
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "maybe" })), reviewerId, { conflictId: conflict.id, reason: "Unverified status" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("an incorrect cloud record version keeps the command held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Bad cloud version");
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { record_version: 0 })), reviewerId, { conflictId: conflict.id, reason: "Wrong version" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("an incorrect cloud product identity keeps the command held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Bad cloud product");
  const other = crypto.randomUUID();
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "approved", decision_product_id: other, draft_id: other })), reviewerId, { conflictId: conflict.id, reason: "Wrong product" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("missing cloud evidence keeps the command held", async () => {
  const { kiosk, session, dataDir, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Missing evidence");
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => ({})), reviewerId, { conflictId: conflict.id, reason: "No evidence" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("an unavailable cloud keeps the command held", async () => {
  const { kiosk, session, dataDir, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Cloud down");
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => { throw new Error("unavailable"); }), reviewerId, { conflictId: conflict.id, reason: "Cloud unavailable" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("a later command cannot be refused while an earlier command remains unresolved", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  const first = stage(kiosk, session, dataDir, "Earlier row");
  const second = stage(kiosk, session, dataDir, "Later row");
  const earlier = await holdCommand(kiosk, first, 1, first.draft_id);
  const laterCommand = command({ cursor: 2, rowId: second.id, jobId: second.job_id, action: "approved", productId: second.draft_id });
  kiosk.db.prepare("insert into sync_conflicts (id, command_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'unversioned_import_review', '{}', ?, 'open', ?)").run(
    crypto.randomUUID(), String(laterCommand.id), second.id, JSON.stringify(laterCommand), new Date().toISOString(),
  );
  const laterConflict = kiosk.db.prepare("select id from sync_conflicts where command_id = ?").get(String(laterCommand.id)) as { id: string };
  const before = snapshot(kiosk.db, second.id, String(laterCommand.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, second)), reviewerId, { conflictId: laterConflict.id, reason: "Skip the earlier command" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, second.id, String(laterCommand.id)), before);
  assert.equal((kiosk.db.prepare("select status from sync_conflicts where id = ?").get(earlier.conflict.id) as { status: string }).status, "open");
  kiosk.close();
});

test("a verified refusal records cloud evidence and leaves the row unchanged", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  const row = stage(kiosk, session, dataDir, "Verified refusal");
  const { held, conflict } = await holdCommand(kiosk, row, 1, row.draft_id);
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row)), reviewerId, { conflictId: conflict.id, reason: "The command has no version" });
  assert.equal(result.held, false);
  const stored = kiosk.db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string };
  assert.equal(stored.review_status, "pending");
  assert.equal(stored.record_version, 1);
  assert.equal(stored.draft_id, row.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(String(held.id)) as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select count(*) as n from pending_acks where command_id = ?").get(String(held.id)) as { n: number }).n, 0);
  const recorded = kiosk.db.prepare("select cloud_status, cloud_version, reviewer_id, reason from command_refusals where command_id = ?").get(String(held.id)) as { cloud_status: string; cloud_version: number; reviewer_id: string; reason: string };
  assert.equal(recorded.cloud_status, "pending");
  assert.equal(recorded.cloud_version, 1);
  assert.equal(recorded.reviewer_id, reviewerId);
  assert.equal((kiosk.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, "1");
  kiosk.close();
});

function status(): Required<Status> {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as Status;
  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY || !parsed.DB_URL) throw new Error("Local Supabase is not running.");
  if (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost")) throw new Error("Supabase is not local.");
  return parsed as Required<Status>;
}

async function createUser(env: Required<Status>, email: string, password: string): Promise<string> {
  const response = await fetch(`${env.API_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await response.json() as { id?: string };
  if (!response.ok || !body.id) throw new Error(`Auth identity was not created (${response.status}).`);
  return body.id;
}

function startKiosk(dir: string, credential: string): ChildProcess {
  return spawn(process.execPath, ["kiosk/dist/main.js"], {
    env: { ...process.env, SYLVIA_DATA_DIR: dir, SYLVIA_KIOSK_PORT: String(port), SYLVIA_DEVICE_CREDENTIAL: credential, SYLVIA_KIOSK_RUNTIME: "test" },
    stdio: "ignore",
  });
}

async function stopKiosk(child: ChildProcess | null): Promise<void> {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

async function ready(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`);
      if ((await health.json() as { ready?: boolean }).ready) return;
    } catch { /* The process is still opening the database. */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("The kiosk process did not become ready.");
}

function headers(cookie = ""): Record<string, string> {
  return { origin: base, "x-sylvia-request": "1", "content-type": "application/json", ...(cookie ? { cookie: `sylvia_session=${cookie}` } : {}) };
}

async function signIn(loginName: string): Promise<string> {
  const response = await fetch(`${base}/api/session/sign-in`, { method: "POST", headers: headers(), body: JSON.stringify({ loginName, password: "correct-horse" }) });
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie().join("; ") : response.headers.get("set-cookie") ?? "";
  const match = /sylvia_session=([^;]+)/.exec(raw);
  if (!response.ok || !match?.[1]) throw new Error(`Sign-in failed (${response.status}).`);
  return match[1];
}

async function sync(cookie: string): Promise<void> {
  const response = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
  if (!response.ok) throw new Error(`Sync failed (${response.status}).`);
}

function authHeaders(env: Required<Status>, token: string): Record<string, string> {
  return { apikey: env.ANON_KEY, authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function adminToken(env: Required<Status>, email: string, password: string): Promise<string> {
  const response = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.ANON_KEY, authorization: `Bearer ${env.ANON_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json() as { access_token?: string };
  if (!response.ok || !body.access_token) throw new Error(`Admin sign-in failed (${response.status}).`);
  return body.access_token;
}

async function deviceToken(env: Required<Status>, email: string, password: string): Promise<string> {
  return adminToken(env, email, password);
}

test("an authenticated refusal survives restart and ordinary synchronization", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5a1-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5a1-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const securityId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const rowId = crypto.randomUUID();
  const commandCode = rowId.replaceAll("-", "").slice(0, 12);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5a1-process-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5a1-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5A.1 kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5A.1 owner", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
    });
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query("insert into public.products (id, name, status, base_unit, location_id, track_stock) select $1, 'A.1 crackers', 'active', 'piece', id, true from public.locations where is_default", [productId]);
    await client.query("insert into public.import_jobs (id, source_name, file_hash) values ($1, 'Shelf', $2)", [jobId, `a1-${jobId}`]);
    await client.query("insert into public.import_rows (id, job_id, row_number, raw) values ($1, $2, 1, $3::jsonb)", [rowId, jobId, JSON.stringify({ source_name: "Shelf", source_key: `code:${commandCode}`, original_name: "Crackers" })]);
    await client.query("commit");
    const cursor = await client.query("select coalesce(max(cursor), 0)::int as n from public.sync_commands");
    const preservedCursor = String(cursor.rows[0].n);
    const commandRow = await client.query(
      "select app_private.enqueue_command('import_row_reviewed', $1::jsonb, null, 1) as id",
      [JSON.stringify({ row_id: rowId, job_id: jobId, action: "link", product_id: productId })],
    );
    const commandId = commandRow.rows[0].id as string;
    await client.query(
      "select app_private.enqueue_command('employee_upsert', $1::jsonb, null, 1) as id",
      [JSON.stringify({ profile_id: securityId, employee_id: securityId, display_name: "Relief cashier", role: "staff", credential_epoch: 1 })],
    );
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
    const fixture = new Database(path.join(dir, "sylvia.sqlite"));
    const migrationDir = path.join(process.cwd(), "kiosk", "migrations");
    fixture.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
    for (const file of fs.readdirSync(migrationDir).filter((name) => name.endsWith(".sql")).sort()) {
      fixture.exec(fs.readFileSync(path.join(migrationDir, file), "utf8"));
      fixture.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
    }
    fixture.prepare("update device_state set device_id = ?, generation = 1, fence_status = 'healthy', bootstrap_completed = 1, security_cursor = ? where id = 1").run(deviceId, preservedCursor);
    fixture.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(profileId, employeeId);
    const verifier = hashPassword("correct-horse");
    storeCredential(fixture, profileId, verifier.salt, verifier.hash);
    grantSyntheticVerifier(fixture, profileId);
    fixture.prepare("insert into products (id, name, status, base_unit) values (?, 'A.1 crackers', 'active', 'piece')").run(productId);
    fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at) values (?, 'catalog', 'Shelf', 'a1.csv', ?, ',', 'ready', 10, 1, 1, '2026-12-19T00:00:00.000Z')").run(jobId, `a1-${jobId}`);
    fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, source_key, review_status) values (?, ?, 1, '{}', ?, 'unmatched', ?, 'pending')").run(rowId, jobId, JSON.stringify({ name: "Crackers" }), `code:${commandCode}`);
    fixture.prepare("insert into command_cursors (name, cursor) values ('main', ?)").run(preservedCursor);
    fixture.close();

    child = startKiosk(dir, credentialPath);
    await ready();
    const cookie = await signIn("owner");
    await sync(cookie);
    const held = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((held.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n, 0);
    assert.equal((held.prepare("select review_status from import_rows where id = ?").get(rowId) as { review_status: string }).review_status, "pending");
    assert.equal((held.prepare("select count(*) as n from identities where id = ?").get(securityId) as { n: number }).n, 1);
    const conflict = held.prepare("select id from sync_conflicts where command_id = ? and status = 'open'").get(commandId) as { id: string };
    const heldCursor = (held.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor;
    held.close();

    const token = await adminToken(env, adminEmail, password);
    const deviceAccess = await deviceToken(env, deviceEmail, password);
    const hidden = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${rowId}&select=id,review_status,record_version`, { headers: authHeaders(env, deviceAccess) });
    const hiddenRows = await hidden.json() as unknown[];
    assert.equal(Array.isArray(hiddenRows) && hiddenRows.length === 0, true);
    const cloudRead = await fetch(`${env.API_URL}/rest/v1/rpc/sync_import_review_state`, {
      method: "POST",
      headers: authHeaders(env, deviceAccess),
      body: JSON.stringify({ p_row_id: rowId }),
    });
    const cloudState = await cloudRead.json() as { review_status?: string; record_version?: number; row_id?: string };
    assert.equal(cloudRead.ok, true);
    assert.equal(cloudState.row_id, rowId);
    const adminRead = await fetch(`${env.API_URL}/rest/v1/rpc/sync_import_review_state`, {
      method: "POST",
      headers: authHeaders(env, token),
      body: JSON.stringify({ p_row_id: rowId }),
    });
    assert.equal(adminRead.ok, false);

    const refused = await fetch(`${base}/api/sync/reconcile`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        conflictId: conflict.id,
        reason: "The command has no version, so it is not applied",
        action: "refuse-unversioned-import-command",
        proof: { rowId, reviewStatus: "approved", recordVersion: 44, productId: crypto.randomUUID() },
      }),
    });
    assert.equal((await refused.json() as { held?: boolean }).held, false);
    const after = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((after.prepare("select review_status, record_version from import_rows where id = ?").get(rowId) as { review_status: string; record_version: number }).review_status, "pending");
    assert.equal((after.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n, 0);
    assert.equal((after.prepare("select count(*) as n from pending_acks where command_id = ?").get(commandId) as { n: number }).n, 0);
    const recorded = after.prepare("select cloud_status, cloud_version from command_refusals where command_id = ?").get(commandId) as { cloud_status: string; cloud_version: number };
    assert.equal(recorded.cloud_status, cloudState.review_status);
    assert.equal(recorded.cloud_version, Number(cloudState.record_version));
    const refusedCursor = (after.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor;
    assert.equal(Number(refusedCursor) > Number(heldCursor), true);
    after.close();
    const receipt = await client.query("select count(*)::int as n from public.sync_command_receipts where command_id = $1", [commandId]);
    assert.equal(receipt.rows[0].n, 0);

    await stopKiosk(child);
    child = startKiosk(dir, credentialPath);
    await ready();
    const restarted = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((restarted.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, refusedCursor);
    assert.equal((restarted.prepare("select review_status from import_rows where id = ?").get(rowId) as { review_status: string }).review_status, "pending");
    assert.equal((restarted.prepare("select count(*) as n from command_refusals where command_id = ?").get(commandId) as { n: number }).n, 1);
    restarted.close();

    const again = await signIn("owner");
    const cloudRow = await fetch(`${env.API_URL}/rest/v1/import_rows?id=eq.${rowId}&select=record_version`, { headers: authHeaders(env, token) });
    const displayed = Number(((await cloudRow.json()) as Array<{ record_version: number }>)[0]?.record_version);
    const versioned = await fetch(`${env.API_URL}/rest/v1/rpc/admin_review_import_row`, {
      method: "POST",
      headers: authHeaders(env, token),
      body: JSON.stringify({ p_row_id: rowId, p_action: "link", p_product_id: productId, p_expected_version: displayed }),
    });
    assert.equal((await versioned.json() as { ok?: boolean }).ok, true);
    await sync(again);
    const applied = new Database(path.join(dir, "sylvia.sqlite"));
    const local = applied.prepare("select review_status, draft_id from import_rows where id = ?").get(rowId) as { review_status: string; draft_id: string };
    assert.equal(local.review_status, "linked");
    assert.equal(local.draft_id, productId);
    applied.close();
    const unacked = await client.query("select count(*)::int as n from public.sync_command_receipts where command_id = $1", [commandId]);
    assert.equal(Number(unacked.rows[0]?.n), 0);
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});
