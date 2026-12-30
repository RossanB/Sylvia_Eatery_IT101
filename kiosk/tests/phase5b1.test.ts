import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import pg from "pg";
import { grantSyntheticVerifier, hashPassword, storeCredential, type SessionRow } from "../auth.js";
import { openKiosk } from "../db.js";
import { cancelImport, reviewImport, stageImport } from "../ledger.js";
import { decideMatch, emptyMatchContext, formatName, namesCompatible, rememberDraft, tokensAgree, type MatchContext, type RowIdentity } from "../import-match.js";
import { applySnapshot } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const port = 3192;
const base = `http://127.0.0.1:${port}`;

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-"));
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
  return { kiosk, session, dataDir, deviceId };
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

function identity(input: Partial<RowIdentity> & { sourceName?: string }): RowIdentity {
  return {
    sourceName: input.sourceName ?? "Shelf",
    originalName: input.originalName ?? null,
    barcode: input.barcode ?? null,
    code: input.code ?? null,
    transactionId: input.transactionId ?? null,
    lineId: input.lineId ?? null,
  };
}

function remember(ctx: MatchContext, row: RowIdentity, draftId: string, name: string): void {
  const key = row.code ? `code:${row.code}` : row.barcode ? `barcode:${row.barcode}` : row.originalName ? `name:${row.originalName.trim().toLowerCase()}` : draftId;
  rememberDraft(ctx, row, draftId, `${ctx.sourceName}:${key}`, null, name);
}

function applyVersion11(db: InstanceType<typeof Database>): void {
  db.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
  for (const file of fs.readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "0012").sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), "utf8"));
    db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
  }
}

test("harmless formatting stays compatible and remaining variant terms stay distinct", () => {
  assert.equal(formatName("Milk 250ml"), formatName("Milk 250 ml"));
  assert.equal(formatName("Milk 250ml"), formatName("Milk, 250ml"));
  assert.equal(tokensAgree("Milk 250ml", "Milk, 250ml"), true);
  assert.equal(namesCompatible("Milk Strawberry 250ml", "Milk Chocolate 250ml"), false);
  assert.equal(namesCompatible("Piattos Cheese 85g", "Piattos Sour Cream 85g"), false);
  assert.equal(namesCompatible("Coke Original 330ml", "Coke Zero 330ml"), false);
  assert.equal(namesCompatible("Pancit Canton Original", "Pancit Canton Chilimansi"), false);
  assert.equal(tokensAgree("Milk 250ml", null), true);
});

test("same code with a different barcode or size does not reuse the draft", () => {
  const ctx = emptyMatchContext("Shelf");
  const first = identity({ originalName: "Milk 250ml", barcode: "001", code: "A" });
  const created = decideMatch(ctx, first);
  assert.equal(created.createDraft, true);
  remember(ctx, first, "draft-a", "Milk 250ml");
  const barcodeConflict = decideMatch(ctx, identity({ originalName: "Milk 500ml", barcode: "002", code: "A" }));
  assert.equal(barcodeConflict.matchStatus, "ambiguous");
  assert.equal(barcodeConflict.createDraft, false);
  assert.equal(barcodeConflict.productId, null);
  const sameName = decideMatch(ctx, identity({ originalName: "Milk 250ml", barcode: "002", code: "A" }));
  assert.equal(sameName.matchStatus, "ambiguous");
  assert.equal(sameName.createDraft, false);
});

test("code from one draft and barcode from another stay ambiguous", () => {
  const ctx = emptyMatchContext("Shelf");
  const first = identity({ originalName: "Milk", barcode: "001", code: "A" });
  const second = identity({ originalName: "Juice", barcode: "002", code: "B" });
  remember(ctx, first, "draft-a", "Milk");
  remember(ctx, second, "draft-b", "Juice");
  const crossed = decideMatch(ctx, identity({ originalName: "Milk", barcode: "002", code: "A" }));
  assert.equal(crossed.matchStatus, "ambiguous");
  assert.equal(crossed.createDraft, false);
  assert.equal(crossed.productId, null);
});

test("an alias does not override a contradictory barcode", () => {
  const ctx = emptyMatchContext("Shelf");
  ctx.products.push({ id: "milk", name: "Milk", status: "active", barcode: "001", sku: null, aliases: ["Fresh milk"], packFactor: null });
  const alias = decideMatch(ctx, identity({ originalName: "Fresh milk", barcode: "002" }));
  assert.equal(alias.matchStatus, "ambiguous");
  assert.equal(alias.productId, null);
  const exact = decideMatch(ctx, identity({ originalName: "Milk", barcode: "002" }));
  assert.equal(exact.matchStatus, "ambiguous");
  const compatible = decideMatch(ctx, identity({ originalName: "Fresh milk", barcode: "001" }));
  assert.equal(compatible.matchStatus, "mapped");
  assert.equal(compatible.productId, "milk");
});

test("compatible reuse and later identifier enrichment still work", () => {
  const ctx = emptyMatchContext("Shelf");
  const first = identity({ originalName: "Milk", barcode: "001", code: "A" });
  remember(ctx, first, "draft-a", "Milk");
  const same = decideMatch(ctx, identity({ originalName: "Milk", barcode: "001", code: "A" }));
  assert.equal(same.matchStatus, "draft");
  assert.equal(same.productId, "draft-a");
  const absent = decideMatch(ctx, identity({ originalName: "Milk", code: "A" }));
  assert.equal(absent.matchStatus, "draft");
  const enrichCtx = emptyMatchContext("Shelf");
  const codeOnly = identity({ code: "POS8" });
  remember(enrichCtx, codeOnly, "draft-b", "Incomplete: POS8");
  const later = decideMatch(enrichCtx, identity({ code: "POS8", barcode: "000333" }));
  assert.equal(later.matchStatus, "draft");
  assert.equal(later.productId, "draft-b");
});

test("staging holds contradictory drafts and does not write trusted evidence", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "first.csv", text: "name,code,barcode\nMilk 250ml,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const first = kiosk.db.prepare("select id, draft_id from import_rows").get() as { id: string; draft_id: string };
  const evidenceBefore = (kiosk.db.prepare("select count(*) as n from draft_identity_evidence where status = 'active'").get() as { n: number }).n;
  stage(kiosk, session, dataDir, { file: "conflict.csv", text: "name,code,barcode\nMilk 500ml,A,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const held = kiosk.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'conflict.csv')").get() as { match_status: string; draft_id: string | null };
  assert.equal(held.match_status, "ambiguous");
  assert.equal(held.draft_id, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select barcode from products where id = ?").get(first.draft_id) as { barcode: string | null }).barcode, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from draft_identity_evidence where status = 'active'").get() as { n: number }).n, evidenceBefore);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from source_mappings").get() as { n: number }).n, 0);
  kiosk.close();
});

test("crossed identifiers in a later file stay held after restart", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "a.csv", text: "name,code,barcode\nMilk,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { file: "b.csv", text: "name,code,barcode\nJuice,B,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "cross.csv", text: "name,code,barcode\nMilk,A,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const held = reopened.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'cross.csv')").get() as { match_status: string; draft_id: string | null };
  assert.equal(held.match_status, "ambiguous");
  assert.equal(held.draft_id, null);
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 2);
  reopened.close();
});

test("variant conflicts stay distinct across imports and restart", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "strawberry.csv", text: "name,code,barcode\nMilk Strawberry 250ml,FLV,111\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "chocolate.csv", text: "name,code,barcode\nMilk Chocolate 250ml,FLV,111\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const held = reopened.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'chocolate.csv')").get() as { match_status: string; draft_id: string | null };
  assert.equal(held.match_status, "ambiguous");
  assert.equal(held.draft_id, null);
  stage(reopened, session, dataDir, { file: "format-space.csv", text: "name\nMilk Strawberry 250 ml\n", mapping: { name: "name" } });
  stage(reopened, session, dataDir, { file: "format-comma.csv", text: "name\n\"Milk Strawberry, 250ml\"\n", mapping: { name: "name" } });
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  stage(reopened, session, dataDir, { file: "piattos.csv", text: "name\nPiattos Cheese 85g\nPiattos Sour Cream 85g\n", mapping: { name: "name" } });
  stage(reopened, session, dataDir, { file: "coke.csv", text: "name\nCoke Original 330ml\nCoke Zero 330ml\n", mapping: { name: "name" } });
  stage(reopened, session, dataDir, { file: "pancit.csv", text: "name\nPancit Canton Original\nPancit Canton Chilimansi\n", mapping: { name: "name" } });
  assert.equal((reopened.db.prepare("select count(*) as n from products where name like 'Piattos%'").get() as { n: number }).n, 2);
  assert.equal((reopened.db.prepare("select count(*) as n from products where name like 'Coke%'").get() as { n: number }).n, 2);
  assert.equal((reopened.db.prepare("select count(*) as n from products where name like 'Pancit%'").get() as { n: number }).n, 2);
  reopened.close();
});

test("an alias match with a contradictory barcode stays in review", () => {
  const { kiosk, session, dataDir } = setup();
  const productId = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Milk', 'active', 'piece', '001')").run(productId);
  kiosk.db.prepare("insert into product_aliases (id, product_id, alias) values (?, ?, 'Fresh milk')").run(crypto.randomUUID(), productId);
  stage(kiosk, session, dataDir, { file: "alias.csv", text: "name,barcode\nFresh milk,002\nMilk,002\n", mapping: { name: "name", barcode: "barcode" } });
  const rows = kiosk.db.prepare("select match_status, draft_id from import_rows order by row_number").all() as Array<{ match_status: string; draft_id: string | null }>;
  assert.equal(rows.every((row) => row.match_status === "ambiguous" && row.draft_id === null), true);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 0);
  kiosk.close();
});

test("approved mappings stay unchanged after an ambiguous import", () => {
  const { kiosk, session, dataDir } = setup();
  const productId = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Mapped milk', 'active', 'piece', '001')").run(productId);
  kiosk.db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, 'Shelf', 'code', 'MAP1', ?)").run(crypto.randomUUID(), productId);
  stage(kiosk, session, dataDir, { file: "mapped-conflict.csv", text: "name,code,barcode\nMapped milk,MAP1,999\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const held = kiosk.db.prepare("select match_status, draft_id from import_rows").get() as { match_status: string; draft_id: string | null };
  assert.equal(held.match_status, "ambiguous");
  assert.equal(held.draft_id, null);
  assert.equal((kiosk.db.prepare("select product_id from source_mappings where external_value = 'MAP1'").get() as { product_id: string }).product_id, productId);
  kiosk.close();
});

test("source-specific codes and leading zeroes stay distinct", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { source: "Shelf", file: "shelf.csv", text: "code,note\n00123,shelf\n", mapping: { code: "code" } });
  stage(kiosk, session, dataDir, { source: "Register", file: "register.csv", text: "code,note\n00123,register\n", mapping: { code: "code" } });
  stage(kiosk, session, dataDir, { source: "Shelf", file: "plain.csv", text: "code,note\n123,plain\n", mapping: { code: "code" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 3);
  kiosk.close();
});

test("repeated legitimate sales stay separate and later valid rows still draft", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "base.csv", text: "name,code,barcode\nMilk,A,001\nJuice,B,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { type: "sales", source: "Register", file: "sales.csv", text: "name,quantity\nWater,1\nWater,1\n", mapping: { name: "name", quantity: "quantity" } });
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where job_id = (select id from import_jobs where file_name = 'sales.csv')").get() as { n: number }).n, 2);
  stage(kiosk, session, dataDir, { file: "mixed.csv", text: "name,code,barcode\nMilk,A,002\nSoda,C,003\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const mixed = kiosk.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'mixed.csv') order by row_number").all() as Array<{ match_status: string; draft_id: string | null }>;
  assert.equal(mixed[0]?.match_status, "ambiguous");
  assert.equal(mixed[0]?.draft_id, null);
  assert.equal(mixed[1]?.match_status, "draft");
  assert.ok(mixed[1]?.draft_id);
  kiosk.close();
});

test("rejected drafts, archived products, and duplicate barcodes stay held", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "reject-me.csv", text: "name\nRejected snack\n", mapping: { name: "name" } });
  const rejected = kiosk.db.prepare("select id, record_version, draft_id from import_rows").get() as { id: string; record_version: number; draft_id: string };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: rejected.id, action: "reject", productId: rejected.draft_id, expectedVersion: rejected.record_version });
  stage(kiosk, session, dataDir, { file: "reject-again.csv", text: "name,quantity\nRejected snack,1\n", mapping: { name: "name", quantity: "quantity" } });
  const again = kiosk.db.prepare("select match_status, duplicate_note, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'reject-again.csv')").get() as { match_status: string; duplicate_note: string | null; draft_id: string | null };
  assert.equal(again.match_status, "unmatched");
  assert.equal(again.duplicate_note, "rejected_draft");
  const archived = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Old tin', 'archived', 'piece', '777')").run(archived);
  stage(kiosk, session, dataDir, { file: "archived.csv", text: "barcode\n777\n", mapping: { barcode: "barcode" } });
  assert.equal((kiosk.db.prepare("select match_status from import_rows where job_id = (select id from import_jobs where file_name = 'archived.csv')").get() as { match_status: string }).match_status, "ambiguous");
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Dup A', 'active', 'piece', '888')").run(first);
  kiosk.db.prepare("insert into products (id, name, status, base_unit, barcode) values (?, 'Dup B', 'active', 'piece', '888')").run(second);
  stage(kiosk, session, dataDir, { file: "dup.csv", text: "barcode\n888\n", mapping: { barcode: "barcode" } });
  assert.equal((kiosk.db.prepare("select duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'dup.csv')").get() as { duplicate_note: string }).duplicate_note, "duplicate_barcode");
  kiosk.close();
});

test("fresh and uninterrupted installs still discover unfamiliar products", () => {
  const { kiosk, session, dataDir } = setup();
  assert.equal((kiosk.db.prepare("select import_identity_complete, bootstrap_completed, database_id from device_state where id = 1").get() as { import_identity_complete: number; bootstrap_completed: number; database_id: string | null }).import_identity_complete, 1);
  stage(kiosk, session, dataDir, { file: "fresh.csv", text: "name\nFresh snack\n", mapping: { name: "name" } });
  assert.equal((kiosk.db.prepare("select match_status from import_rows").get() as { match_status: string }).match_status, "draft");
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "later.csv", text: "name\nLater snack\n", mapping: { name: "name" } });
  assert.equal((reopened.db.prepare("select match_status from import_rows where job_id = (select id from import_jobs where file_name = 'later.csv')").get() as { match_status: string }).match_status, "draft");
  reopened.close();
});

test("restored identity stays incomplete even after later local imports", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-restore-"));
  const kiosk = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  applySnapshot(kiosk.db, {
    device_id: crypto.randomUUID(),
    generation: 1,
    last_applied_seq: 0,
    cursor: 0,
    products: [{ id: crypto.randomUUID(), name: "Restored snack", status: "active", base_unit: "piece", track_stock: 1 }],
    balances: [],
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
  stage(kiosk, session, dataDir, { file: "known.csv", text: "name\nRestored snack\n", mapping: { name: "name" } });
  stage(kiosk, session, dataDir, { file: "unknown.csv", text: "name\nBrand new snack\n", mapping: { name: "name" } });
  const held = kiosk.db.prepare("select match_status, duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'unknown.csv')").get() as { match_status: string; duplicate_note: string | null };
  assert.equal(held.match_status, "unmatched");
  assert.equal(held.duplicate_note, "identity_incomplete");
  assert.equal((kiosk.db.prepare("select import_identity_complete from device_state where id = 1").get() as { import_identity_complete: number }).import_identity_complete, 0);
  kiosk.db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, 'Shelf', 'name', 'restored snack', ?)").run(crypto.randomUUID(), (kiosk.db.prepare("select id from products where name = 'Restored snack'").get() as { id: string }).id);
  stage(kiosk, session, dataDir, { file: "still-unknown.csv", text: "name\nAnother new snack\n", mapping: { name: "name" } });
  assert.equal((kiosk.db.prepare("select duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'still-unknown.csv')").get() as { duplicate_note: string }).duplicate_note, "identity_incomplete");
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 0);
  kiosk.close();
});

test("a previously restored schema 11 database stays incomplete after later jobs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-upgrade-complete-"));
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  applyVersion11(fixture);
  fixture.prepare("update device_state set bootstrap_completed = 1, database_id = ?, import_identity_complete = 1 where id = 1").run(crypto.randomUUID());
  const jobId = crypto.randomUUID();
  fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at, source_state) values (?, 'catalog', 'Shelf', 'later.csv', 'hash-later', ',', 'ready', 10, 1, 1, '2026-12-19T00:00:00.000Z', 'present')").run(jobId);
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 16);
  assert.equal((upgraded.db.prepare("select import_identity_complete from device_state where id = 1").get() as { import_identity_complete: number }).import_identity_complete, 0);
  upgraded.close();
});

test("schema 11 contradictory drafts backfill as conflicted without rewriting products", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-backfill-"));
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  applyVersion11(fixture);
  const draftId = crypto.randomUUID();
  const variantDraft = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  fixture.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Milk 250ml', 'draft', 'piece', 'Shelf:code:A', null, null)").run(draftId);
  fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(draftId);
  fixture.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Milk Strawberry 250ml', 'draft', 'piece', 'Shelf:code:FLV', null, null)").run(variantDraft);
  fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(variantDraft);
  fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at, source_state) values (?, 'catalog', 'Shelf', 'old.csv', 'hash-old-b1', ',', 'ready', 10, 4, 4, '2026-12-19T00:00:00.000Z', 'present')").run(jobId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 1, '{}', ?, 'draft', ?, 'code:A', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk 250ml", barcode: "001", code: "A" }), draftId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 2, '{}', ?, 'draft', ?, 'code:A', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk 500ml", barcode: "002", code: "A" }), draftId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 3, '{}', ?, 'draft', ?, 'code:FLV', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk Strawberry 250ml", barcode: "111", code: "FLV" }), variantDraft);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 4, '{}', ?, 'draft', ?, 'code:FLV', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk Chocolate 250ml", barcode: "111", code: "FLV" }), variantDraft);
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select name, barcode, status from products where id = ?").get(draftId) as { name: string; barcode: string | null; status: string }).name, "Milk 250ml");
  assert.equal((upgraded.db.prepare("select barcode from products where id = ?").get(draftId) as { barcode: string | null }).barcode, null);
  assert.equal((upgraded.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 2);
  assert.equal((upgraded.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ? and status = 'conflicted'").get(draftId) as { n: number }).n > 0, true);
  assert.equal((upgraded.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ? and status = 'conflicted'").get(variantDraft) as { n: number }).n > 0, true);
  assert.equal((upgraded.db.prepare("select count(*) as n from draft_identity_evidence where status = 'active'").get() as { n: number }).n, 0);
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  upgraded.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(upgraded.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(upgraded.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "Owner", role: "admin", employee_id: crypto.randomUUID(), credential_epoch: 1,
  } as SessionRow;
  stage(upgraded, session, dir, { file: "again.csv", text: "name,code,barcode\nMilk 250ml,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const held = upgraded.db.prepare("select match_status, draft_id, duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = 'again.csv')").get() as { match_status: string; draft_id: string | null; duplicate_note: string | null };
  assert.equal(held.match_status, "ambiguous");
  assert.equal(held.draft_id, null);
  upgraded.close();
});

test("cancellation withdraws exclusive evidence and keeps shared draft evidence", () => {
  const { kiosk, session, dataDir } = setup();
  const first = stage(kiosk, session, dataDir, { file: "shared-a.csv", text: "name,barcode\nShared draft,000555\n", mapping: { name: "name", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { type: "sales", source: "Shelf", file: "shared-b.csv", text: "name,code,quantity\nShared draft,KEEP,1\n", mapping: { name: "name", code: "code", quantity: "quantity" } });
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: first.id, sourceDir: dataDir });
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: first.id, sourceDir: dataDir });
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'import_job_cancelled'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from draft_identity_evidence where job_id = ? and status = 'withdrawn'").get(first.id) as { n: number }).n > 0, true);
  assert.equal((kiosk.db.prepare("select count(*) as n from draft_identity_evidence where kind = 'code' and value = 'KEEP' and status = 'active'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  kiosk.db.prepare("update outbox set status = 'synced'").run();
  const restaged = stage(kiosk, session, dataDir, { file: "shared-a-again.csv", text: "name,barcode\nShared draft,000555\n", mapping: { name: "name", barcode: "barcode" } });
  assert.equal(restaged.id, first.id);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "after-restart.csv", text: "name,code\nShared draft,KEEP\n", mapping: { name: "name", code: "code" } });
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  reopened.close();
});

test("a cancelled conflict does not poison a later valid import", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "good.csv", text: "name,code,barcode\nMilk,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const conflict = stage(kiosk, session, dataDir, { file: "bad.csv", text: "name,code,barcode\nMilk,A,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: conflict.id, sourceDir: dataDir });
  kiosk.db.prepare("update outbox set status = 'synced'").run();
  stage(kiosk, session, dataDir, { file: "good-again.csv", text: "name,code,barcode,note\nMilk,A,001,again\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const reused = kiosk.db.prepare("select match_status, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'good-again.csv')").get() as { match_status: string; draft_id: string | null };
  assert.equal(reused.match_status, "draft");
  assert.ok(reused.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  kiosk.close();
});

test("owned interrupted files are removed and unrelated UUID files stay", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-files-"));
  const fresh = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  fresh.close();
  fs.mkdirSync(path.join(dir, "import-sources"), { recursive: true });
  const owned = "55000000-0000-4000-8000-000000000091";
  const unrelated = "55000000-0000-4000-8000-000000000092";
  fs.writeFileSync(path.join(dir, "import-sources", `${owned}.owner`), JSON.stringify({ jobId: owned, operationId: "op-1", sourceHash: "abc" }));
  fs.writeFileSync(path.join(dir, "import-sources", `${owned}.csv.partial`), "name\nOwned\n");
  fs.writeFileSync(path.join(dir, "import-sources", `${unrelated}.csv.partial`), "name\nUnrelated\n");
  fs.writeFileSync(path.join(dir, "import-sources", `${unrelated}.csv`), "name\nUnrelated csv\n");
  fs.writeFileSync(path.join(dir, "keep-me.txt"), "unrelated");
  const outside = path.join(dir, "outside.csv.partial");
  fs.writeFileSync(outside, "name\nOutside\n");
  const link = path.join(dir, "import-sources", "55000000-0000-4000-8000-000000000093.csv.partial");
  let linked = false;
  try {
    fs.symlinkSync(outside, link);
    linked = true;
  } catch {
    linked = false;
  }
  const cleaned = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal(fs.existsSync(path.join(dir, "import-sources", `${owned}.csv.partial`)), false);
  assert.equal(fs.existsSync(path.join(dir, "import-sources", `${unrelated}.csv.partial`)), true);
  assert.equal(fs.existsSync(path.join(dir, "import-sources", `${unrelated}.csv`)), true);
  assert.equal(fs.existsSync(path.join(dir, "keep-me.txt")), true);
  assert.equal(fs.existsSync(outside), true);
  if (linked) assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  cleaned.close();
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

test("an ambiguous held row synchronizes without creating another draft", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5b1-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5b1-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b1-process-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5b1-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5B.1 kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5B.1 owner", credential_epoch: 1 }),
    });
    await fetch(`${env.API_URL}/rest/v1/employees`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: employeeId, profile_id: profileId }),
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
    const first = await fetch(`${base}/api/imports/stage`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "sync-a.csv", delimiter: ",",
        text: `name,code,barcode\nSync milk ${marker},A${marker},001${marker}\n`, mapping: { name: "name", code: "code", barcode: "barcode" },
      }),
    });
    assert.equal(first.ok, true);
    const conflict = await fetch(`${base}/api/imports/stage`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "sync-b.csv", delimiter: ",",
        text: `name,code,barcode\nSync milk ${marker},A${marker},002${marker}\n`, mapping: { name: "name", code: "code", barcode: "barcode" },
      }),
    });
    assert.equal(conflict.ok, true);
    const syncResponse = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(syncResponse.ok, true);
    const drafts = await client.query("select name, status from public.products where name = $1", [`Sync milk ${marker}`]);
    assert.equal(drafts.rows.length, 1);
    const held = await client.query("select raw from public.import_rows where raw->>'original_name' = $1 and raw->>'barcode' = $2", [`Sync milk ${marker}`, `002${marker}`]);
    assert.equal(held.rows.length, 1);
    assert.equal((held.rows[0]?.raw as { match_status?: string }).match_status, "ambiguous");
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});
