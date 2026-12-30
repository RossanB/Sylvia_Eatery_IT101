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
import { createKioskServer } from "../http.js";
import { cancelImport, reselectImport, resumeImport, reviewImport, setStageFault, stageImport } from "../ledger.js";
import { applySnapshot, refuseUnversionedImportCommand, runSync } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const port = 3191;
const base = `http://127.0.0.1:${port}`;

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-"));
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

function stage(kiosk: ReturnType<typeof openKiosk>, session: SessionRow, dataDir: string, input: { type?: "catalog" | "sales" | "inventory_balance"; source?: string; file: string; text: string; mapping: Record<string, string> }) {
  return stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(),
    importType: input.type ?? "catalog",
    sourceName: input.source ?? "Shelf",
    fileName: input.file,
    delimiter: ",",
    text: input.text,
    mapping: input.mapping,
    sourceDir: dataDir,
  });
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

function command(input: { cursor: number; rowId: string; jobId: string; action: string; productId?: string | null }): Record<string, unknown> {
  return {
    id: crypto.randomUUID(),
    cursor: input.cursor,
    command_type: "import_row_reviewed",
    created_at: "2026-12-19T02:00:00.000Z",
    base_version: null,
    payload: { row_id: input.rowId, job_id: input.jobId, action: input.action, product_id: input.productId ?? null },
  };
}

function evidence(deviceId: string, row: { id: string; job_id: string; draft_id: string | null }, extra: Record<string, unknown> = {}) {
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

async function hold(kiosk: ReturnType<typeof openKiosk>, row: { id: string; job_id: string; draft_id: string | null }, action: string, productId?: string | null) {
  const held = command({ cursor: 1, rowId: row.id, jobId: row.job_id, action, productId });
  await runSync(kiosk.db, cloudFor([held]), { force: true });
  const conflict = kiosk.db.prepare("select id from sync_conflicts where command_id = ? and status = 'open'").get(String(held.id)) as { id: string };
  return { held, conflict };
}

function snapshot(db: ReturnType<typeof openKiosk>["db"], rowId: string, commandId: string) {
  return {
    row: db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(rowId),
    mapping: db.prepare("select product_id from source_mappings").all(),
    inbox: (db.prepare("select count(*) as n from inbox where id = ?").get(commandId) as { n: number }).n,
    cursor: (db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string } | undefined)?.cursor ?? "0",
    acks: (db.prepare("select count(*) as n from pending_acks where command_id = ?").get(commandId) as { n: number }).n,
    refusals: (db.prepare("select count(*) as n from command_refusals where command_id = ?").get(commandId) as { n: number }).n,
  };
}

test("an approval against a cloud rejection stays held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  stage(kiosk, session, dataDir, { file: "reject.csv", text: "name\nHold snack\n", mapping: { name: "name" } });
  const row = kiosk.db.prepare("select id, job_id, draft_id from import_rows").get() as { id: string; job_id: string; draft_id: string };
  const { held, conflict } = await hold(kiosk, row, "approve", row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "rejected", decision_product_id: null, draft_id: row.draft_id })), reviewerId, { conflictId: conflict.id, reason: "Cloud rejected" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("a rejection against a cloud approval stays held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  stage(kiosk, session, dataDir, { file: "approve.csv", text: "name\nHold water\n", mapping: { name: "name" } });
  const row = kiosk.db.prepare("select id, job_id, draft_id from import_rows").get() as { id: string; job_id: string; draft_id: string };
  const { held, conflict } = await hold(kiosk, row, "reject", null);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "approved", decision_product_id: row.draft_id })), reviewerId, { conflictId: conflict.id, reason: "Cloud approved" });
  assert.equal(result.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();
});

test("a contradictory link and an unknown action stay held", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  stage(kiosk, session, dataDir, { file: "link.csv", text: "name,code\nHold link,AA1\n", mapping: { name: "name", code: "code" } });
  const row = kiosk.db.prepare("select id, job_id, draft_id, source_key from import_rows").get() as { id: string; job_id: string; draft_id: string; source_key: string };
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Link A', 'active', 'piece')").run(first);
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Link B', 'active', 'piece')").run(second);
  const { held, conflict } = await hold(kiosk, row, "link", first);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const contradicted = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "linked", decision_product_id: second, mapping_product_id: second })), reviewerId, { conflictId: conflict.id, reason: "Other link" });
  assert.equal(contradicted.held, true);
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)), before);
  kiosk.close();

  const again = setup();
  stage(again.kiosk, again.session, again.dataDir, { file: "unknown.csv", text: "name\nUnknown action\n", mapping: { name: "name" } });
  const unknownRow = again.kiosk.db.prepare("select id, job_id, draft_id from import_rows").get() as { id: string; job_id: string; draft_id: string };
  const unknown = await hold(again.kiosk, unknownRow, "merge", unknownRow.draft_id);
  const unknownBefore = snapshot(again.kiosk.db, unknownRow.id, String(unknown.held.id));
  const unknownResult = await refuseUnversionedImportCommand(again.kiosk.db, cloudFor([], async () => evidence(again.deviceId, unknownRow)), again.reviewerId, { conflictId: unknown.conflict.id, reason: "Unknown action" });
  assert.equal(unknownResult.held, true);
  assert.deepEqual(snapshot(again.kiosk.db, unknownRow.id, String(unknown.held.id)), unknownBefore);
  again.kiosk.close();
});

test("a matching final decision can be refused without changing the row", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  stage(kiosk, session, dataDir, { file: "final.csv", text: "name\nFinal snack\n", mapping: { name: "name" } });
  const row = kiosk.db.prepare("select id, job_id, draft_id, record_version from import_rows").get() as { id: string; job_id: string; draft_id: string; record_version: number };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "approve", productId: row.draft_id, expectedVersion: row.record_version });
  const { held, conflict } = await hold(kiosk, row, "approve", row.draft_id);
  const before = snapshot(kiosk.db, row.id, String(held.id));
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row, { review_status: "approved", decision_product_id: row.draft_id, record_version: 2 })), reviewerId, { conflictId: conflict.id, reason: "Already approved" });
  assert.equal(result.held, false);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "approved");
  assert.deepEqual(snapshot(kiosk.db, row.id, String(held.id)).row, before.row);
  kiosk.close();
});

test("a matching pending review can still be refused", async () => {
  const { kiosk, session, dataDir, deviceId, reviewerId } = setup();
  stage(kiosk, session, dataDir, { file: "pending.csv", text: "name\nPending snack\n", mapping: { name: "name" } });
  const row = kiosk.db.prepare("select id, job_id, draft_id from import_rows").get() as { id: string; job_id: string; draft_id: string };
  const { conflict } = await hold(kiosk, row, "approve", row.draft_id);
  const result = await refuseUnversionedImportCommand(kiosk.db, cloudFor([], async () => evidence(deviceId, row)), reviewerId, { conflictId: conflict.id, reason: "No version" });
  assert.equal(result.held, false);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, "1");
  kiosk.close();
});

test("a schema 10 database upgrades without inventing mappings", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-upgrade-"));
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  fixture.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
  for (const file of fs.readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "0011").sort()) {
    fixture.exec(fs.readFileSync(path.join(migrations, file), "utf8"));
    fixture.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
  }
  const jobId = crypto.randomUUID();
  const rowId = crypto.randomUUID();
  fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at) values (?, 'catalog', 'Shelf', 'old.csv', 'hash-old', ',', 'ready', 10, 1, 1, '2026-12-19T00:00:00.000Z')").run(jobId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, source_key, review_status) values (?, ?, 1, '{}', '{}', 'unmatched', 'code:00123', 'approve')").run(rowId, jobId);
  const linkId = crypto.randomUUID();
  const rejectId = crypto.randomUUID();
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, source_key, review_status) values (?, ?, 2, '{}', '{}', 'unmatched', 'code:LINK', 'link')").run(linkId, jobId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, source_key, review_status) values (?, ?, 3, '{}', '{}', 'unmatched', 'code:NO', 'reject')").run(rejectId, jobId);
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 16);
  assert.equal((upgraded.db.prepare("select review_status from import_rows where id = ?").get(rowId) as { review_status: string }).review_status, "approved");
  assert.equal((upgraded.db.prepare("select review_status from import_rows where id = ?").get(linkId) as { review_status: string }).review_status, "linked");
  assert.equal((upgraded.db.prepare("select review_status from import_rows where id = ?").get(rejectId) as { review_status: string }).review_status, "rejected");
  assert.equal((upgraded.db.prepare("select count(*) as n from source_mappings").get() as { n: number }).n, 0);
  upgraded.close();
});

test("unknown products with a code, barcode, or name become pending drafts", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "code.csv", text: "code\n00123\n", mapping: { code: "code" } });
  stage(kiosk, session, dataDir, { file: "barcode.csv", text: "barcode\n000111\n", mapping: { barcode: "barcode" } });
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "sales.csv", text: "Item,quantity,amount\nNamed snack,1,20\n", mapping: { name: "Item", quantity: "quantity", amount: "amount" } });
  stage(kiosk, session, dataDir, { type: "inventory_balance", file: "count.csv", text: "name,quantity\nCount snack,4\n", mapping: { name: "name", quantity: "quantity" } });
  const drafts = kiosk.db.prepare("select name, selling_price_centavos, barcode, sku, status from products where status = 'draft' order by name").all() as Array<{ name: string; selling_price_centavos: number | null; barcode: string | null; sku: string | null; status: string }>;
  assert.equal(drafts.length, 4);
  for (const draft of drafts) {
    assert.equal(draft.selling_price_centavos, null);
    assert.equal(draft.barcode, null);
    assert.equal(draft.sku, null);
    assert.equal(draft.status, "draft");
  }
  assert.equal(drafts.some((draft) => draft.name === "Incomplete: 00123"), true);
  assert.equal(drafts.some((draft) => draft.name === "Incomplete: 000111"), true);
  assert.equal((kiosk.db.prepare("select quantity, has_baseline from stock_balances").all() as Array<{ quantity: number | null; has_baseline: number }>).every((row) => row.quantity === null && row.has_baseline === 0), true);
  assert.equal((kiosk.db.prepare("select count(*) as n from stock_movements").get() as { n: number }).n, 0);
  kiosk.close();
});

test("an approved mapping is reused and a rejected draft is not", () => {
  const { kiosk, session, dataDir } = setup();
  const active = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Mapped tin', 'active', 'piece')").run(active);
  kiosk.db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, 'Shelf', 'code', 'MAP1', ?)").run(crypto.randomUUID(), active);
  stage(kiosk, session, dataDir, { file: "mapped.csv", text: "code\nMAP1\n", mapping: { code: "code" } });
  const mapped = kiosk.db.prepare("select match_status, draft_id from import_rows").get() as { match_status: string; draft_id: string | null };
  assert.equal(mapped.match_status, "mapped");
  assert.equal(mapped.draft_id, active);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 0);
  stage(kiosk, session, dataDir, { file: "reject-me.csv", text: "name\nRejected snack\n", mapping: { name: "name" } });
  const rejected = kiosk.db.prepare("select id, record_version, draft_id from import_rows where source_key = 'name:rejected snack'").get() as { id: string; record_version: number; draft_id: string };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: rejected.id, action: "reject", productId: rejected.draft_id, expectedVersion: rejected.record_version });
  stage(kiosk, session, dataDir, { file: "reject-again.csv", text: "name,quantity\nRejected snack,1\n", mapping: { name: "name", quantity: "quantity" } });
  const again = kiosk.db.prepare("select match_status, duplicate_note, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'reject-again.csv')").get() as { match_status: string; duplicate_note: string | null; draft_id: string | null };
  assert.equal(again.match_status, "unmatched");
  assert.equal(again.duplicate_note, "rejected_draft");
  assert.equal(again.draft_id, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where name = 'Rejected snack'").get() as { n: number }).n, 1);
  kiosk.close();
});

test("different flavors and missing identity stay distinct", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "flavor.csv", text: "name\nCola original\nCola lemon\n", mapping: { name: "name" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 2);
  stage(kiosk, session, dataDir, { file: "blank.csv", text: "name,quantity\n,1\n", mapping: { name: "name", quantity: "quantity" } });
  const blank = kiosk.db.prepare("select match_status, draft_id, duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'blank.csv')").get() as { match_status: string; draft_id: string | null; duplicate_note: string | null };
  assert.equal(blank.match_status, "unmatched");
  assert.equal(blank.draft_id, null);
  assert.equal(blank.duplicate_note, "insufficient_identity");
  kiosk.close();
});

test("later identifiers reuse the same draft", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "barcode-first.csv", text: "barcode\n000222\n", mapping: { barcode: "barcode" } });
  stage(kiosk, session, dataDir, { file: "code-later.csv", text: "code,barcode\nPOS9,000222\n", mapping: { code: "code", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { file: "code-first.csv", text: "code\nPOS8\n", mapping: { code: "code" } });
  stage(kiosk, session, dataDir, { file: "barcode-later.csv", text: "code,barcode\nPOS8,000333\n", mapping: { code: "code", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { file: "name-first.csv", text: "name\nPlain snack\n", mapping: { name: "name" } });
  stage(kiosk, session, dataDir, { file: "name-later.csv", text: "name,barcode\nPlain snack,000444\n", mapping: { name: "name", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { type: "sales", file: "same-sales.csv", text: "name,quantity\nPlain snack,1\n", mapping: { name: "name", quantity: "quantity" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 3);
  kiosk.close();
});

test("contradictory sizes, packs, codes, and mappings stay in review", () => {
  const { kiosk, session, dataDir } = setup();
  const active = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Cola 250 ml', 'active', 'piece', '555')").run(active);
  kiosk.db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(active);
  stage(kiosk, session, dataDir, { file: "size.csv", text: "name\nCola 500 ml\n", mapping: { name: "name" } });
  stage(kiosk, session, dataDir, { file: "pack.csv", text: "name\nCrackers pack of 12\nCrackers\n", mapping: { name: "name" } });
  stage(kiosk, session, dataDir, { file: "codes.csv", text: "name,code\nShared name,A1\nShared name,B2\n", mapping: { name: "name", code: "code" } });
  kiosk.db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, 'Shelf', 'code', 'REUSE', ?)").run(crypto.randomUUID(), active);
  stage(kiosk, session, dataDir, { file: "reuse.csv", text: "code,barcode\nREUSE,999\n", mapping: { code: "code", barcode: "barcode" } });
  const size = kiosk.db.prepare("select match_status from import_rows where job_id = (select id from import_jobs where file_name = 'size.csv')").get() as { match_status: string };
  assert.equal(size.match_status, "draft");
  assert.equal((kiosk.db.prepare("select count(*) as n from products where name = 'Crackers pack of 12' or name = 'Crackers'").get() as { n: number }).n, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where name = 'Shared name'").get() as { n: number }).n, 2);
  const reuse = kiosk.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'reuse.csv')").get() as { match_status: string; draft_id: string | null };
  assert.equal(reuse.match_status, "ambiguous");
  assert.equal(reuse.draft_id, null);
  const row = kiosk.db.prepare("select id, record_version from import_rows where source_key = 'code:A1'").get() as { id: string; record_version: number };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "link", productId: active, expectedVersion: row.record_version });
  const other = kiosk.db.prepare("select id, record_version from import_rows where source_key = 'code:B2'").get() as { id: string; record_version: number };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: other.id, action: "link", productId: active, expectedVersion: other.record_version });
  assert.throws(() => reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: other.id, action: "link", productId: crypto.randomUUID(), expectedVersion: other.record_version + 1 }), /already reviewed|different product|no longer/);
  const mapped = kiosk.db.prepare("select product_id from source_mappings where external_value = 'A1'").get() as { product_id: string };
  assert.equal(mapped.product_id, active);
  const pending = stage(kiosk, session, dataDir, { file: "relink.csv", text: "name,code\nShared name,A1\n", mapping: { name: "name", code: "code" } });
  const pendingRow = kiosk.db.prepare("select id, record_version from import_rows where job_id = ?").get(pending.id) as { id: string; record_version: number };
  const otherProduct = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Other tin', 'active', 'piece')").run(otherProduct);
  assert.throws(() => reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: pendingRow.id, action: "link", productId: otherProduct, expectedVersion: pendingRow.record_version }), /already linked/);
  assert.equal((kiosk.db.prepare("select product_id from source_mappings where external_value = 'A1'").get() as { product_id: string }).product_id, active);
  kiosk.close();
});

test("transaction identity stays separate from product identity", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "txn.csv", text: "transaction,line,name,code\nT1,1,Crackers,C1\nT1,2,Crackers,C1\n", mapping: { transactionId: "transaction", lineId: "line", name: "name", code: "code" } });
  const rows = kiosk.db.prepare("select source_key, transaction_key from import_rows order by row_number").all() as Array<{ source_key: string; transaction_key: string }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.source_key, "code:C1");
  assert.equal(rows[0]?.transaction_key?.includes("T1"), true);
  assert.equal(rows[0]?.source_key.startsWith("txn:"), false);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.throws(() => stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "txn-reordered.csv", text: "transaction,line,name,code\nT1,2,Crackers,C1\nT1,1,Crackers,C1\n", mapping: { transactionId: "transaction", lineId: "line", name: "name", code: "code" } }), /repeats a previous export/);
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "txn-corrected.csv", text: "transaction,line,name,code\nT1,1,Water,C2\nT1,2,Crackers,C1\n", mapping: { transactionId: "transaction", lineId: "line", name: "name", code: "code" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where duplicate_note = 'overlapping_transaction'").get() as { n: number }).n >= 1, true);
  kiosk.close();
});

test("identical sales without a transaction id stay two rows", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "same.csv", text: "Item,quantity,amount\nCrackers,1,20\nCrackers,1,20\n", mapping: { name: "Item", quantity: "quantity", amount: "amount" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where duplicate_note = 'possible_duplicate'").get() as { n: number }).n, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where duplicate_note like 'possible:%'").get() as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "one.csv", text: "Item,quantity,amount\nWater,1,15\n", mapping: { name: "Item", quantity: "quantity", amount: "amount" } });
  assert.equal((kiosk.db.prepare("select duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'one.csv')").get() as { duplicate_note: string | null }).duplicate_note, null);
  kiosk.close();
});

test("a rolled-back stage leaves no job and a committed stage survives a missing file", () => {
  const { kiosk, session, dataDir } = setup();
  setStageFault("before-commit");
  assert.throws(() => stage(kiosk, session, dataDir, { file: "rollback.csv", text: "name\nRollback snack\n", mapping: { name: "name" } }), /stage-fault:before-commit/);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_jobs").get() as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select count(*) as n from products").get() as { n: number }).n, 0);
  setStageFault("after-commit");
  assert.throws(() => stage(kiosk, session, dataDir, { file: "commit.csv", text: "name\nCommit snack\n", mapping: { name: "name" } }), /stage-fault:after-commit/);
  const job = kiosk.db.prepare("select id, status from import_jobs").get() as { id: string; status: string };
  assert.equal(job.status, "ready");
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  fs.rmSync(path.join(dataDir, "import-sources", `${job.id}.csv.partial`), { force: true });
  fs.rmSync(path.join(dataDir, "import-sources", `${job.id}.csv`), { force: true });
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  assert.equal((reopened.db.prepare("select source_state from import_jobs where id = ?").get(job.id) as { source_state: string }).source_state, "reselect");
  assert.equal((reopened.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  assert.throws(() => resumeImport(reopened.db, session, { operationId: crypto.randomUUID(), jobId: job.id, sourceDir: dataDir }), /Select the same file again/);
  reselectImport(reopened.db, session, { operationId: crypto.randomUUID(), jobId: job.id, text: "name\nCommit snack\n", sourceDir: dataDir });
  assert.equal((reopened.db.prepare("select source_state from import_jobs where id = ?").get(job.id) as { source_state: string }).source_state, "present");
  reopened.close();
});

test("forced faults during staging roll back or keep the committed job", () => {
  for (const point of ["during-copy", "before-draft", "before-row", "before-outbox", "before-commit"]) {
    const { kiosk, session, dataDir } = setup();
    setStageFault(point);
    assert.throws(() => stage(kiosk, session, dataDir, { file: `${point}.csv`, text: `name\n${point} snack\n`, mapping: { name: "name" } }), new RegExp(`stage-fault:${point}`));
    assert.equal((kiosk.db.prepare("select count(*) as n from import_jobs").get() as { n: number }).n, 0);
    assert.equal((kiosk.db.prepare("select count(*) as n from products").get() as { n: number }).n, 0);
    kiosk.close();
  }
  const committed = setup();
  setStageFault("before-rename");
  assert.throws(() => stage(committed.kiosk, committed.session, committed.dataDir, { file: "rename.csv", text: "name\nRename snack\n", mapping: { name: "name" } }), /stage-fault:before-rename/);
  assert.equal((committed.kiosk.db.prepare("select status from import_jobs").get() as { status: string }).status, "ready");
  assert.equal((committed.kiosk.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  committed.kiosk.close();
});

test("both partial and final files keep the committed rows", () => {
  const { kiosk, session, dataDir } = setup();
  const staged = stage(kiosk, session, dataDir, { file: "both.csv", text: "name\nBoth snack\n", mapping: { name: "name" } });
  fs.writeFileSync(path.join(dataDir, "import-sources", `${staged.id}.csv.partial`), "name\nBoth snack\n");
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  assert.equal((reopened.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  assert.equal(fs.existsSync(path.join(dataDir, "import-sources", `${staged.id}.csv`)), true);
  reopened.close();
});

test("a disk write failure leaves no import", () => {
  const { kiosk, session, dataDir } = setup();
  fs.writeFileSync(path.join(dataDir, "import-sources"), "not-a-directory");
  assert.throws(() => stage(kiosk, session, dataDir, { file: "disk.csv", text: "name\nDisk snack\n", mapping: { name: "name" } }), /could not be saved|ENOTDIR|EEXIST|not a directory/i);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_jobs").get() as { n: number }).n, 0);
  kiosk.close();
});

test("a rename failure keeps the committed rows and asks for the file", () => {
  const { kiosk, session, dataDir } = setup();
  setStageFault("after-commit");
  assert.throws(() => stage(kiosk, session, dataDir, { file: "rename-fail.csv", text: "name\nRename fail\n", mapping: { name: "name" } }), /stage-fault:after-commit/);
  const job = kiosk.db.prepare("select id from import_jobs").get() as { id: string };
  fs.mkdirSync(path.join(dataDir, "import-sources", `${job.id}.csv`));
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  assert.equal((reopened.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  assert.equal((reopened.db.prepare("select source_state from import_jobs where id = ?").get(job.id) as { source_state: string }).source_state, "reselect");
  reopened.close();
});

test("a modified saved copy asks for the same file again", () => {
  const { kiosk, session, dataDir } = setup();
  const staged = stage(kiosk, session, dataDir, { file: "modified.csv", text: "name\nModified snack\n", mapping: { name: "name" } });
  fs.writeFileSync(path.join(dataDir, "import-sources", `${staged.id}.csv`), "name\nChanged snack\n");
  assert.throws(() => resumeImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, sourceDir: dataDir }), /does not match/);
  assert.throws(() => reselectImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, text: "name\nChanged snack\n", sourceDir: dataDir }), /not the import/);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 1);
  kiosk.close();
});

test("startup finishes a committed partial file and removes an orphan partial", () => {
  const { kiosk, session, dataDir } = setup();
  setStageFault("after-commit");
  assert.throws(() => stage(kiosk, session, dataDir, { file: "partial.csv", text: "name\nPartial snack\n", mapping: { name: "name" } }), /stage-fault:after-commit/);
  const job = kiosk.db.prepare("select id from import_jobs").get() as { id: string };
  assert.equal(fs.existsSync(path.join(dataDir, "import-sources", `${job.id}.csv.partial`)), true);
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  assert.equal(fs.existsSync(path.join(dataDir, "import-sources", `${job.id}.csv`)), true);
  assert.equal(fs.existsSync(path.join(dataDir, "import-sources", `${job.id}.csv.partial`)), false);
  reopened.close();

  const orphanDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-orphan-"));
  const fresh = openKiosk({ dataDir: orphanDir, runtime: "test", migrationsDir: migrations });
  fresh.close();
  fs.mkdirSync(path.join(orphanDir, "import-sources"), { recursive: true });
  const orphan = "55000000-0000-4000-8000-000000000099";
  fs.writeFileSync(path.join(orphanDir, "import-sources", `${orphan}.csv.partial`), "name\nOrphan\n");
  fs.writeFileSync(path.join(orphanDir, "keep-me.txt"), "unrelated");
  const cleaned = openKiosk({ dataDir: orphanDir, runtime: "test", migrationsDir: migrations });
  assert.equal(fs.existsSync(path.join(orphanDir, "import-sources", `${orphan}.csv.partial`)), true);
  assert.equal(fs.existsSync(path.join(orphanDir, "keep-me.txt")), true);
  cleaned.close();
});

test("a killed process during staging does not leave a half-written job", async () => {
  for (const point of ["during-copy", "before-draft", "before-row", "before-outbox", "before-commit"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-kill-"));
    const child = spawn(process.execPath, [path.join("kiosk", "dist", "tests", "stage-crash.js"), dir, point], { stdio: "ignore", env: { ...process.env, SYLVIA_KIOSK_RUNTIME: "test" } });
    await new Promise((resolve) => child.once("exit", resolve));
    const reopened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
    assert.equal((reopened.db.prepare("select count(*) as n from import_jobs").get() as { n: number }).n, 0);
    assert.equal((reopened.db.prepare("select count(*) as n from products").get() as { n: number }).n, 0);
    const leftovers = fs.existsSync(path.join(dir, "import-sources")) ? fs.readdirSync(path.join(dir, "import-sources")) : [];
    assert.equal(leftovers.length, 0);
    reopened.close();
  }
});

test("a killed process after commit does not recreate the import", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-kill-"));
  const child = spawn(process.execPath, [path.join("kiosk", "dist", "tests", "stage-crash.js"), dir, "after-commit"], { stdio: "ignore", env: { ...process.env, SYLVIA_KIOSK_RUNTIME: "test" } });
  await new Promise((resolve) => child.once("exit", resolve));
  const reopened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((reopened.db.prepare("select count(*) as n from import_jobs where status = 'ready'").get() as { n: number }).n, 1);
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  const again = {
    token_hash: "", identity_id: "35000000-0000-4000-8000-000000000099", locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "stager", display_name: "stager", role: "admin" as const, employee_id: "45000000-0000-4000-8000-000000000099", credential_epoch: 1,
  };
  const replay = stageImport(reopened.db, again, {
    operationId: "stage-crash", importType: "catalog", sourceName: "Shelf", fileName: "crash.csv", delimiter: ",",
    text: "name,code\nCrash snack,00123\n", mapping: { name: "name", code: "code" }, sourceDir: dir,
  });
  assert.equal(replay.ok, true);
  assert.equal((reopened.db.prepare("select count(*) as n from import_jobs").get() as { n: number }).n, 1);
  reopened.close();
});

test("cancel keeps the job, blocks review, and restage waits until sync finishes", () => {
  const { kiosk, session, dataDir } = setup();
  const staged = stage(kiosk, session, dataDir, { file: "cancel.csv", text: "name\nCancel snack\n", mapping: { name: "name" } });
  const row = kiosk.db.prepare("select id, record_version from import_rows").get() as { id: string; record_version: number };
  const cancelled = cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, sourceDir: dataDir });
  assert.equal(cancelled.pendingSync, true);
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, sourceDir: dataDir });
  assert.equal((kiosk.db.prepare("select status from import_jobs where id = ?").get(staged.id) as { status: string }).status, "cancelled");
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'import_job_cancelled'").get() as { n: number }).n, 1);
  assert.equal(fs.existsSync(path.join(dataDir, "import-sources", `${staged.id}.csv`)), false);
  assert.throws(() => reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "approve", expectedVersion: row.record_version }), /cancelled/);
  assert.throws(() => stage(kiosk, session, dataDir, { file: "cancel-again.csv", text: "name\nCancel snack\n", mapping: { name: "name" } }), /still synchronizing/);
  const reviewed = setup();
  const reviewedJob = stage(reviewed.kiosk, reviewed.session, reviewed.dataDir, { file: "reviewed.csv", text: "name\nReviewed snack\n", mapping: { name: "name" } });
  const reviewedRow = reviewed.kiosk.db.prepare("select id, record_version, draft_id from import_rows").get() as { id: string; record_version: number; draft_id: string };
  reviewImport(reviewed.kiosk.db, reviewed.session, { operationId: crypto.randomUUID(), rowId: reviewedRow.id, action: "approve", productId: reviewedRow.draft_id, expectedVersion: reviewedRow.record_version });
  cancelImport(reviewed.kiosk.db, reviewed.session, { operationId: crypto.randomUUID(), jobId: reviewedJob.id, sourceDir: reviewed.dataDir });
  reviewed.kiosk.db.prepare("update outbox set status = 'synced'").run();
  assert.throws(() => stage(reviewed.kiosk, reviewed.session, reviewed.dataDir, { file: "reviewed-again.csv", text: "name\nReviewed snack\n", mapping: { name: "name" } }), /review decisions/);
  reviewed.kiosk.close();
  kiosk.db.prepare("update outbox set status = 'synced'").run();
  const restaged = stage(kiosk, session, dataDir, { file: "cancel-again.csv", text: "name\nCancel snack\n", mapping: { name: "name" } });
  assert.equal(restaged.id, staged.id);
  assert.equal((kiosk.db.prepare("select status from import_jobs where id = ?").get(staged.id) as { status: string }).status, "ready");
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  kiosk.close();
});

test("cancelling one import keeps a draft used by another", () => {
  const { kiosk, session, dataDir } = setup();
  const first = stage(kiosk, session, dataDir, { file: "shared-a.csv", text: "name\nShared draft\n", mapping: { name: "name" } });
  stage(kiosk, session, dataDir, { type: "sales", source: "Shelf", file: "shared-b.csv", text: "name,quantity\nShared draft,1\n", mapping: { name: "name", quantity: "quantity" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: first.id, sourceDir: dataDir });
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where job_id <> ?").get(first.id) as { n: number }).n, 1);
  kiosk.close();
});

test("a restored database does not invent a second draft", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-restore-"));
  const kiosk = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  const productId = crypto.randomUUID();
  applySnapshot(kiosk.db, {
    device_id: crypto.randomUUID(),
    generation: 1,
    last_applied_seq: 0,
    cursor: 0,
    products: [{ id: productId, name: "Restored snack", status: "active", base_unit: "piece", track_stock: 1, selling_price_centavos: null, barcode: null, source_label: "Restored snack", record_version: 1 }],
    balances: [{ product_id: productId, quantity: null, has_baseline: 0 }],
  });
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(kiosk.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "Owner", role: "admin", employee_id: crypto.randomUUID(), credential_epoch: 1,
  } as SessionRow;
  stage(kiosk, session, dataDir, { file: "restore.csv", text: "name\nRestored snack\n", mapping: { name: "name" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from products").get() as { n: number }).n, 1);
  const row = kiosk.db.prepare("select match_status, duplicate_note, draft_id from import_rows").get() as { match_status: string; duplicate_note: string | null; draft_id: string | null };
  assert.equal(row.match_status, "suggested");
  assert.equal(row.draft_id, productId);
  kiosk.close();

  const incomplete = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-incomplete-"));
  const restored = openKiosk({ dataDir: incomplete, runtime: "test", migrationsDir: migrations });
  applySnapshot(restored.db, {
    device_id: crypto.randomUUID(),
    generation: 1,
    last_applied_seq: 0,
    cursor: 0,
    products: [{ id: crypto.randomUUID(), name: "Other restored", status: "active", base_unit: "piece", track_stock: 1 }],
    balances: [],
  });
  restored.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(restored.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(restored.db, id);
  stage(restored, session, incomplete, { file: "unknown.csv", text: "name\nBrand new snack\n", mapping: { name: "name" } });
  const held = restored.db.prepare("select match_status, duplicate_note from import_rows").get() as { match_status: string; duplicate_note: string | null };
  assert.equal(held.match_status, "unmatched");
  assert.equal(held.duplicate_note, "identity_incomplete");
  assert.equal((restored.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 0);
  restored.close();
});

test("private cells stay out of the outbox and staff cannot read imports", async () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "private.csv", text: "Item,Customer,quantity\nCrackers,Ada Private,1\n", mapping: { name: "Item", quantity: "quantity" } });
  const payloads = (kiosk.db.prepare("select payload from outbox").all() as Array<{ payload: string }>).map((row) => row.payload).join("\n");
  assert.equal(payloads.includes("Ada Private"), false);
  assert.equal(payloads.includes("Customer"), false);
  const staffId = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'mina', 'Mina', 'staff', ?, 1, 0, 1)").run(staffId, crypto.randomUUID());
  storeCredential(kiosk.db, staffId, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, staffId);
  const server = createKioskServer({ handle: kiosk }, 0, dataDir);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const listen = typeof address === "object" && address ? address.port : 0;
    const origin = `http://127.0.0.1:${listen}`;
    const signed = await fetch(`${origin}/api/session/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, host: `127.0.0.1:${listen}`, "x-sylvia-request": "1" },
      body: JSON.stringify({ loginName: "mina", password: "correct-horse" }),
    });
    const cookie = (signed.headers.get("set-cookie") ?? "").split(";")[0];
    const state = await fetch(`${origin}/api/state`, { headers: { cookie, host: `127.0.0.1:${listen}` } });
    const body = await state.text();
    assert.equal(body.includes("Ada Private"), false);
    assert.equal(body.includes("private.csv"), false);
    assert.equal(body.includes("costCentavos"), false);
  } finally {
    server.close();
    kiosk.close();
  }
});

function status(): { API_URL: string; ANON_KEY: string; SERVICE_ROLE_KEY: string; DB_URL: string } {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as { API_URL?: string; ANON_KEY?: string; SERVICE_ROLE_KEY?: string; DB_URL?: string };
  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY || !parsed.DB_URL) throw new Error("Local Supabase is not running.");
  if (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost")) throw new Error("Supabase is not local.");
  return parsed as { API_URL: string; ANON_KEY: string; SERVICE_ROLE_KEY: string; DB_URL: string };
}

async function createUser(env: { API_URL: string; SERVICE_ROLE_KEY: string }, email: string, password: string): Promise<string> {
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

test("prepared drafts synchronize and a later ordinary sync still works", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5b-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5b-${crypto.randomUUID()}@example.test`;
  const staffEmail = `staff-5b-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const staffProfile = crypto.randomUUID();
  const staffEmployee = crypto.randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b-process-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5b-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const staffAuth = await createUser(env, staffEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5B kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify([
        { id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5B owner", credential_epoch: 1 },
        { id: staffProfile, auth_user_id: staffAuth, role: "staff", display_name: "Phase 5B cashier", credential_epoch: 1 },
      ]),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify([
        { id: employeeId, profile_id: profileId },
        { id: staffEmployee, profile_id: staffProfile },
      ]),
    });
    fs.writeFileSync(credentialPath, JSON.stringify({ apiUrl: env.API_URL, anonKey: env.ANON_KEY, email: deviceEmail, password, deviceId }));
    const fixture = new Database(path.join(dir, "sylvia.sqlite"));
    fixture.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
    for (const file of fs.readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
      fixture.exec(fs.readFileSync(path.join(migrations, file), "utf8"));
      fixture.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
    }
    fixture.prepare("update device_state set device_id = ?, generation = 1, fence_status = 'healthy', bootstrap_completed = 0 where id = 1").run(deviceId);
    fixture.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(profileId, employeeId);
    const verifier = hashPassword("correct-horse");
    storeCredential(fixture, profileId, verifier.salt, verifier.hash);
    grantSyntheticVerifier(fixture, profileId);
    fixture.close();

    child = startKiosk(dir, credentialPath);
    await ready();
    const cookie = await signIn("owner");
    const marker = crypto.randomUUID().slice(0, 8);
    const snack = `Sync snack ${marker}`;
    const code = `00${marker}`;
    const fileText = `name,code,Customer\n${snack},${code},Ada Private\n`;
    const staged = await fetch(`${base}/api/imports/stage`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        importType: "catalog",
        sourceName: "Shelf",
        fileName: "sync.csv",
        delimiter: ",",
        text: fileText,
        mapping: { name: "name", code: "code" },
      }),
    });
    assert.equal(staged.ok, true);
    const syncResponse = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(syncResponse.ok, true);
    const drafts = await client.query("select name, selling_price_centavos, barcode, sku, status from public.products where name = $1", [snack]);
    assert.equal(drafts.rows.length, 1);
    assert.equal(drafts.rows[0].status, "draft");
    assert.equal(drafts.rows[0].selling_price_centavos, null);
    assert.equal(drafts.rows[0].barcode, null);
    assert.equal(drafts.rows[0].sku, null);
    const raw = await client.query("select raw from public.import_rows where raw->>'original_name' = $1", [snack]);
    const stored = raw.rows[0]?.raw as { code?: string } | undefined;
    assert.equal(raw.rows.length, 1);
    assert.equal(JSON.stringify(stored).includes("Ada Private"), false);
    assert.equal(stored?.code, code);
    const syncedLocal = new Database(path.join(dir, "sylvia.sqlite"));
    assert.equal((syncedLocal.prepare("select count(*) as n from outbox where status != 'synced'").get() as { n: number }).n, 0);
    syncedLocal.close();
    const staffTokenResponse = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: env.ANON_KEY, authorization: `Bearer ${env.ANON_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ email: staffEmail, password }),
    });
    const staffToken = (await staffTokenResponse.json() as { access_token?: string }).access_token ?? "";
    const staffRows = await fetch(`${env.API_URL}/rest/v1/import_rows?select=id,raw`, { headers: { apikey: env.ANON_KEY, authorization: `Bearer ${staffToken}` } });
    const staffBody = await staffRows.json() as unknown[];
    assert.equal(Array.isArray(staffBody) && staffBody.length === 0, true);
    const later = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(later.ok, true);
    const local = new Database(path.join(dir, "sylvia.sqlite"));
    const jobId = (local.prepare("select id from import_jobs").get() as { id: string }).id;
    local.close();
    const cancelled = await fetch(`${base}/api/imports/cancel`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID(), jobId }) });
    assert.equal(cancelled.ok, true);
    const cancelSync = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(cancelSync.ok, true);
    const cloudJob = await client.query("select status from public.import_jobs where id = $1", [jobId]);
    assert.equal(cloudJob.rows[0]?.status, "cancelled");
    const restaged = await fetch(`${base}/api/imports/stage`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        importType: "catalog",
        sourceName: "Shelf",
        fileName: "sync-again.csv",
        delimiter: ",",
        text: fileText,
        mapping: { name: "name", code: "code" },
      }),
    });
    assert.equal(restaged.ok, true);
    const restageSync = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(restageSync.ok, true);
    const restagedJob = await client.query("select status from public.import_jobs where id = $1", [jobId]);
    assert.equal(restagedJob.rows[0]?.status, "staged");
    const restagedRows = await client.query("select count(*)::int as n from public.import_rows where job_id = $1", [jobId]);
    assert.equal(restagedRows.rows[0]?.n, 1);
    const after = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(after.ok, true);
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});
