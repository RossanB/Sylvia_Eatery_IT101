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
import { decideMatch, emptyMatchContext, formatName, namesCompatible, packToken, rememberDraft, sizeToken, tokensAgree, variantKey, type RowIdentity } from "../import-match.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");
const port = 3193;
const base = `http://127.0.0.1:${port}`;

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b11-"));
  const kiosk = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  kiosk.db.prepare("update device_state set fence_status = 'healthy', generation = 1, bootstrap_completed = 0 where id = 1").run();
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  kiosk.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(kiosk.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(kiosk.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "Owner", role: "admin", employee_id: crypto.randomUUID(), credential_epoch: 1,
  } as SessionRow;
  return { kiosk, session, dataDir };
}

function stage(kiosk: ReturnType<typeof openKiosk>, session: SessionRow, dataDir: string, input: { type?: "catalog" | "sales" | "inventory_balance"; source?: string; file: string; text: string; mapping: Record<string, string> }) {
  return stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(),
    importType: input.type ?? "catalog",
    sourceName: input.source ?? "POS",
    fileName: input.file,
    delimiter: ",",
    text: input.text,
    mapping: input.mapping,
    sourceDir: dataDir,
  });
}

function identity(input: Partial<RowIdentity> & { sourceName?: string }): RowIdentity {
  return {
    sourceName: input.sourceName ?? "POS",
    originalName: input.originalName ?? null,
    barcode: input.barcode ?? null,
    code: input.code ?? null,
    transactionId: input.transactionId ?? null,
    lineId: input.lineId ?? null,
  };
}

function rowsFor(kiosk: ReturnType<typeof openKiosk>, file: string) {
  return kiosk.db.prepare("select row_number, match_status, draft_id, duplicate_note from import_rows where job_id = (select id from import_jobs where file_name = ?) order by row_number").all(file) as Array<{
    row_number: number; match_status: string; draft_id: string | null; duplicate_note: string | null;
  }>;
}

function applyThrough(db: InstanceType<typeof Database>, lastExclusive: string): void {
  db.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
  for (const file of fs.readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < lastExclusive).sort()) {
    db.exec(fs.readFileSync(path.join(migrations, file), "utf8"));
    db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, "2026-12-19T00:00:00.000Z");
  }
}

test("production rememberDraft makes a newly created draft reusable in the same context", () => {
  const ctx = emptyMatchContext("POS");
  const first = identity({ originalName: "Milk 250ml", barcode: "001", code: "A" });
  const created = decideMatch(ctx, first);
  assert.equal(created.createDraft, true);
  rememberDraft(ctx, first, "draft-a", "POS:code:A", null, "Milk 250ml");
  const second = decideMatch(ctx, first);
  assert.equal(second.matchStatus, "draft");
  assert.equal(second.productId, "draft-a");
  assert.equal(second.createDraft, false);
  assert.equal(ctx.products.filter((product) => product.id === "draft-a").length, 1);
});

test("decimal sizes and pack notation stay distinct without unit conversion", () => {
  assert.equal(sizeToken("Water 1.5L"), "1.5l");
  assert.equal(sizeToken("Water 1.5 L"), "1.5l");
  assert.equal(sizeToken("Water 5L"), "5l");
  assert.equal(sizeToken("Water 0.5L"), "0.5l");
  assert.equal(sizeToken("Water 500ml"), "500ml");
  assert.equal(sizeToken("Cooking Oil 1.25L"), "1.25l");
  assert.equal(sizeToken("Rice 2.5kg"), "2.5kg");
  assert.equal(formatName("Water 1.5L"), formatName("Water 1.5 L"));
  assert.equal(packToken("Snacks 12 pack"), "pack:12");
  assert.equal(packToken("Snacks pack of 12"), "pack:12");
  assert.equal(packToken("Snacks (12)"), "pack:12");
  assert.equal(namesCompatible("Water 1.5L", "Water 1.5 L"), true);
  assert.equal(namesCompatible("Water 1.5L", "Water 5L"), false);
  assert.equal(namesCompatible("Water 0.5L", "Water 500ml"), false);
  assert.equal(namesCompatible("Snacks", "Snacks 12 pack"), false);
  assert.equal(namesCompatible("Snacks (12)", "Snacks pack of 12"), true);
  assert.equal(tokensAgree("Milk 250ml", "Milk, 250ml"), true);
  assert.equal(variantKey("Water 1.5L"), variantKey("Water 1.5 L"));
});

test("one import reuses identical drafts and keeps each row status", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, {
    file: "same-import.csv",
    text: [
      "name,code,barcode,quantity",
      "Milk 250ml,A,001,",
      "Milk 250ml,A,001,",
      "Milk 250ml,A,001,1",
      "Code only,B,,",
      "Code only,B,,",
      ",,777,",
      ",,777,",
      "Name only,,,",
      "Name only,,,",
      "Milk 250ml,A,,",
      "Milk 250ml,A,001,",
      "Milk 500ml,A,002,",
      "Milk 250ml,A,001,",
    ].join("\n"),
    mapping: { name: "name", code: "code", barcode: "barcode", quantity: "quantity" },
  });
  const rows = rowsFor(kiosk, "same-import.csv");
  const milk = rows[0]?.draft_id;
  const codeOnly = rows[3]?.draft_id;
  const barcodeOnly = rows[5]?.draft_id;
  const nameOnly = rows[7]?.draft_id;
  assert.ok(milk && codeOnly && barcodeOnly && nameOnly);
  assert.equal(rows[0]?.match_status, "draft");
  assert.equal(rows[1]?.match_status, "draft");
  assert.equal(rows[1]?.draft_id, milk);
  assert.equal(rows[2]?.match_status, "draft");
  assert.equal(rows[2]?.draft_id, milk);
  assert.equal(rows[3]?.draft_id, codeOnly);
  assert.equal(rows[4]?.draft_id, codeOnly);
  assert.equal(rows[5]?.draft_id, barcodeOnly);
  assert.equal(rows[6]?.draft_id, barcodeOnly);
  assert.equal(rows[7]?.draft_id, nameOnly);
  assert.equal(rows[8]?.draft_id, nameOnly);
  assert.equal(rows[9]?.draft_id, milk);
  assert.equal(rows[10]?.draft_id, milk);
  assert.equal(rows[11]?.match_status, "ambiguous");
  assert.equal(rows[11]?.draft_id, null);
  assert.equal(rows[12]?.match_status, "draft");
  assert.equal(rows[12]?.draft_id, milk);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 4);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, 4);
  kiosk.close();
});

test("identical sales rows stay separate and reuse one draft", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, {
    type: "sales",
    file: "sales-same.csv",
    text: "name,code,barcode,quantity\nMilk 250ml,A,001,1\nMilk 250ml,A,001,1\n",
    mapping: { name: "name", code: "code", barcode: "barcode", quantity: "quantity" },
  });
  const rows = rowsFor(kiosk, "sales-same.csv");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.match_status, "draft");
  assert.equal(rows[1]?.match_status, "draft");
  assert.equal(rows[0]?.draft_id, rows[1]?.draft_id);
  assert.ok(rows[0]?.draft_id);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, 1);
  kiosk.close();
});

test("reuse stays identical across imports, renamed files, restart, and enrichment", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "first.csv", text: "code\nPOS8\n", mapping: { code: "code" } });
  const original = kiosk.db.prepare("select draft_id from import_rows").get() as { draft_id: string };
  stage(kiosk, session, dataDir, { file: "renamed.csv", text: "code,note\nPOS8,again\n", mapping: { code: "code" } });
  const renamed = rowsFor(kiosk, "renamed.csv")[0];
  assert.equal(renamed?.match_status, "draft");
  assert.equal(renamed?.draft_id, original.draft_id);
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "enriched.csv", text: "code,barcode\nPOS8,000333\n", mapping: { code: "code", barcode: "barcode" } });
  const enriched = rowsFor(reopened, "enriched.csv")[0];
  assert.equal(enriched?.match_status, "draft");
  assert.equal(enriched?.draft_id, original.draft_id);
  stage(reopened, session, dataDir, { file: "after-enrich.csv", text: "code,barcode,note\nPOS8,000333,again\n", mapping: { code: "code", barcode: "barcode" } });
  const again = rowsFor(reopened, "after-enrich.csv")[0];
  assert.equal(again?.draft_id, original.draft_id);
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.equal((reopened.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, 1);
  reopened.close();
});

test("cancelled-only drafts stay held after restart and restage recovers the original draft", () => {
  const { kiosk, session, dataDir } = setup();
  const exclusive = stage(kiosk, session, dataDir, { file: "exclusive.csv", text: "name,code,barcode\nMilk 250ml,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  const original = kiosk.db.prepare("select draft_id from import_rows where job_id = ?").get(exclusive.id) as { draft_id: string };
  const shared = stage(kiosk, session, dataDir, { file: "shared-a.csv", text: "name,barcode\nShared draft,000555\n", mapping: { name: "name", barcode: "barcode" } });
  stage(kiosk, session, dataDir, { type: "sales", file: "shared-b.csv", text: "name,code,quantity\nShared draft,KEEP,1\n", mapping: { name: "name", code: "code", quantity: "quantity" } });
  const sharedDraft = kiosk.db.prepare("select draft_id from import_rows where job_id = ?").get(shared.id) as { draft_id: string };
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: exclusive.id, sourceDir: dataDir });
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: shared.id, sourceDir: dataDir });
  kiosk.db.prepare("update outbox set status = 'synced'").run();
  kiosk.close();
  const reopened = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  stage(reopened, session, dataDir, { file: "code-only.csv", text: "code\nA\n", mapping: { code: "code" } });
  stage(reopened, session, dataDir, { file: "name-only.csv", text: "name\nMilk 250ml\n", mapping: { name: "name" } });
  stage(reopened, session, dataDir, { file: "contradict.csv", text: "name,code,barcode\nMilk 250ml,A,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  for (const file of ["code-only.csv", "name-only.csv", "contradict.csv"]) {
    const held = rowsFor(reopened, file)[0];
    assert.equal(held?.match_status, "ambiguous");
    assert.equal(held?.draft_id, null);
    assert.equal(held?.duplicate_note, "cancelled_draft");
  }
  assert.equal((reopened.db.prepare("select count(*) as n from products where id = ?").get(original.draft_id) as { n: number }).n, 1);
  stage(reopened, session, dataDir, { file: "shared-keep.csv", text: "name,code\nShared draft,KEEP\n", mapping: { name: "name", code: "code" } });
  const kept = rowsFor(reopened, "shared-keep.csv")[0];
  assert.equal(kept?.match_status, "draft");
  assert.equal(kept?.draft_id, sharedDraft.draft_id);
  const upsertsBefore = (reopened.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n;
  const evidenceBefore = (reopened.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ?").get(original.draft_id) as { n: number }).n;
  const restaged = stage(reopened, session, dataDir, { file: "exclusive-again.csv", text: "name,code,barcode\nMilk 250ml,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } });
  assert.equal(restaged.id, exclusive.id);
  const recovered = rowsFor(reopened, "exclusive-again.csv")[0];
  assert.equal(recovered?.match_status, "draft");
  assert.equal(recovered?.draft_id, original.draft_id);
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 2);
  assert.equal((reopened.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, upsertsBefore);
  assert.equal((reopened.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ? and status = 'withdrawn'").get(original.draft_id) as { n: number }).n, 0);
  assert.equal((reopened.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ? and status = 'active'").get(original.draft_id) as { n: number }).n > 0, true);
  assert.equal((reopened.db.prepare("select count(*) as n from draft_identity_evidence where draft_id = ?").get(original.draft_id) as { n: number }).n <= evidenceBefore + 8, true);
  reopened.close();
});

test("manual drafts still match by name and rejected drafts stay unmatched", () => {
  const { kiosk, session, dataDir } = setup();
  const manualId = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Manual tin', 'draft', 'piece', 'POS:name:manual tin', null, null)").run(manualId);
  kiosk.db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(manualId);
  stage(kiosk, session, dataDir, { file: "manual.csv", text: "name\nManual tin\n", mapping: { name: "name" } });
  const manual = rowsFor(kiosk, "manual.csv")[0];
  assert.equal(manual?.match_status, "draft");
  assert.equal(manual?.draft_id, manualId);
  stage(kiosk, session, dataDir, { file: "reject-me.csv", text: "name\nRejected snack\n", mapping: { name: "name" } });
  const rejected = kiosk.db.prepare("select id, record_version, draft_id from import_rows where job_id = (select id from import_jobs where file_name = 'reject-me.csv')").get() as { id: string; record_version: number; draft_id: string };
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: rejected.id, action: "reject", productId: rejected.draft_id, expectedVersion: rejected.record_version });
  stage(kiosk, session, dataDir, { file: "reject-again.csv", text: "name,note\nRejected snack,again\n", mapping: { name: "name" } });
  const again = rowsFor(kiosk, "reject-again.csv")[0];
  assert.equal(again?.match_status, "unmatched");
  assert.equal(again?.duplicate_note, "rejected_draft");
  kiosk.close();
});

test("schema 11 conflicted identifiers stay held after migration and restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b11-conflict-"));
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  applyThrough(fixture, "0012");
  const draftId = crypto.randomUUID();
  const otherDraft = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  fixture.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Milk 250ml', 'draft', 'piece', 'POS:code:A', null, null)").run(draftId);
  fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(draftId);
  fixture.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Other milk', 'draft', 'piece', 'POS:code:Z', null, null)").run(otherDraft);
  fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(otherDraft);
  fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at, source_state) values (?, 'catalog', 'POS', 'old.csv', 'hash-conflict-b11', ',', 'ready', 10, 3, 3, '2026-12-19T00:00:00.000Z', 'present')").run(jobId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 1, '{}', ?, 'draft', ?, 'code:A', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk 250ml", barcode: "001", code: "A" }), draftId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 2, '{}', ?, 'draft', ?, 'code:A', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Milk 500ml", barcode: "002", code: "A" }), draftId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 3, '{}', ?, 'draft', ?, 'code:Z', 'pending')").run(crypto.randomUUID(), jobId, JSON.stringify({ name: "Other milk", barcode: "001", code: "Z" }), otherDraft);
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select version from schema_compatibility where id = 1").get() as { version: number }).version, 16);
  assert.equal((upgraded.db.prepare("select name from products where id = ?").get(draftId) as { name: string }).name, "Milk 250ml");
  upgraded.close();
  const reopened = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  reopened.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)").run(id, crypto.randomUUID());
  storeCredential(reopened.db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(reopened.db, id);
  const session = {
    token_hash: "", identity_id: id, locked: 0, expires_at: "2999-01-01T00:00:00.000Z",
    login_name: "owner", display_name: "Owner", role: "admin", employee_id: crypto.randomUUID(), credential_epoch: 1,
  } as SessionRow;
  const cases: Array<{ file: string; text: string; mapping: Record<string, string> }> = [
    { file: "code.csv", text: "code\nA\n", mapping: { code: "code" } },
    { file: "barcode-001.csv", text: "barcode\n001\n", mapping: { barcode: "barcode" } },
    { file: "barcode-002.csv", text: "barcode\n002\n", mapping: { barcode: "barcode" } },
    { file: "name.csv", text: "name\nMilk 250ml\n", mapping: { name: "name" } },
    { file: "compat.csv", text: "name,code,barcode\nMilk 250ml,A,001\n", mapping: { name: "name", code: "code", barcode: "barcode" } },
    { file: "contra.csv", text: "name,code,barcode\nMilk 250ml,A,002\n", mapping: { name: "name", code: "code", barcode: "barcode" } },
    { file: "shared-barcode.csv", text: "barcode,note\n001,shared\n", mapping: { barcode: "barcode" } },
  ];
  const draftsBefore = (reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n;
  const upsertsBefore = (reopened.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n;
  const mappingsBefore = (reopened.db.prepare("select count(*) as n from source_mappings").get() as { n: number }).n;
  const trustedBefore = (reopened.db.prepare("select count(*) as n from draft_identity_evidence where status = 'active'").get() as { n: number }).n;
  for (const item of cases) {
    stage(reopened, session, dir, item);
    const held = rowsFor(reopened, item.file)[0];
    assert.equal(held?.match_status, "ambiguous", item.file);
    assert.equal(held?.draft_id, null, item.file);
  }
  assert.equal((reopened.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, draftsBefore);
  assert.equal((reopened.db.prepare("select count(*) as n from outbox where event_type = 'draft_upsert'").get() as { n: number }).n, upsertsBefore);
  assert.equal((reopened.db.prepare("select count(*) as n from source_mappings").get() as { n: number }).n, mappingsBefore);
  assert.equal((reopened.db.prepare("select count(*) as n from draft_identity_evidence where status = 'active'").get() as { n: number }).n, trustedBefore);
  reopened.close();
});

test("defective persisted size evidence is recomputed without rewriting labels", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b11-size-"));
  const fixture = new Database(path.join(dir, "sylvia.sqlite"));
  applyThrough(fixture, "0013");
  const draftId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const rowId = crypto.randomUUID();
  fixture.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, 'Water 1.5L', 'draft', 'piece', 'POS:name:water 1.5l', null, null)").run(draftId);
  fixture.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(draftId);
  fixture.prepare("insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at, source_state) values (?, 'catalog', 'POS', 'water.csv', 'hash-water-b11', ',', 'ready', 10, 1, 1, '2026-12-19T00:00:00.000Z', 'present')").run(jobId);
  fixture.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status) values (?, ?, 1, '{}', ?, 'draft', ?, 'name:water 1.5l', 'pending')").run(rowId, jobId, JSON.stringify({ name: "Water 1.5L" }), draftId);
  fixture.prepare("insert into draft_identity_evidence (id, draft_id, job_id, row_id, source_name, kind, value, status) values (?, ?, ?, ?, 'POS', 'name', 'Water 1.5L', 'active')").run(crypto.randomUUID(), draftId, jobId, rowId);
  fixture.prepare("insert into draft_identity_evidence (id, draft_id, job_id, row_id, source_name, kind, value, status) values (?, ?, ?, ?, 'POS', 'size', '5l', 'active')").run(crypto.randomUUID(), draftId, jobId, rowId);
  fixture.prepare("insert into draft_identity_evidence (id, draft_id, job_id, row_id, source_name, kind, value, status) values (?, ?, ?, ?, 'POS', 'variant', '1 water', 'active')").run(crypto.randomUUID(), draftId, jobId, rowId);
  fixture.close();
  const upgraded = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  assert.equal((upgraded.db.prepare("select name from products where id = ?").get(draftId) as { name: string }).name, "Water 1.5L");
  assert.equal((upgraded.db.prepare("select value from draft_identity_evidence where draft_id = ? and kind = 'size'").get(draftId) as { value: string }).value, "1.5l");
  assert.equal((upgraded.db.prepare("select value from draft_identity_evidence where draft_id = ? and kind = 'variant'").get(draftId) as { value: string }).value, "water");
  upgraded.close();
});

test("same-code single item and multipack stay held", () => {
  const { kiosk, session, dataDir } = setup();
  stage(kiosk, session, dataDir, { file: "single.csv", text: "name,code\nSnacks,S1\n", mapping: { name: "name", code: "code" } });
  stage(kiosk, session, dataDir, { file: "pack.csv", text: "name,code\nSnacks 12 pack,S1\n", mapping: { name: "name", code: "code" } });
  const held = rowsFor(kiosk, "pack.csv")[0];
  assert.equal(held?.match_status, "ambiguous");
  assert.equal(held?.draft_id, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  kiosk.close();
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

test("identical rows in one authenticated import synchronize as one draft", async () => {
  const env = status();
  const password = crypto.randomUUID();
  const deviceEmail = `device-5b11-${crypto.randomUUID()}@example.test`;
  const adminEmail = `admin-5b11-${crypto.randomUUID()}@example.test`;
  const profileId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5b11-process-"));
  const credentialPath = path.join(os.tmpdir(), `sylvia-device-5b11-${crypto.randomUUID()}.json`);
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  let child: ChildProcess | null = null;
  try {
    const deviceAuth = await createUser(env, deviceEmail, password);
    const adminAuth = await createUser(env, adminEmail, password);
    const deviceResponse = await fetch(`${env.API_URL}/rest/v1/kiosk_devices`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=representation" },
      body: JSON.stringify({ auth_user_id: deviceAuth, label: "Phase 5B.1.1 kiosk", device_class: "windows_kiosk", activation_state: "active", origin_enabled: true }),
    });
    const deviceId = ((await deviceResponse.json()) as Array<{ id: string }>)[0]?.id ?? "";
    assert.ok(deviceId);
    await fetch(`${env.API_URL}/rest/v1/profiles`, {
      method: "POST",
      headers: { apikey: env.SERVICE_ROLE_KEY, authorization: `Bearer ${env.SERVICE_ROLE_KEY}`, "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ id: profileId, auth_user_id: adminAuth, role: "admin", display_name: "Phase 5B.1.1 owner", credential_epoch: 1 }),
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
    const staged = await fetch(`${base}/api/imports/stage`, {
      method: "POST",
      headers: headers(cookie),
      body: JSON.stringify({
        operationId: crypto.randomUUID(), importType: "catalog", sourceName: "POS", fileName: "sync-same.csv", delimiter: ",",
        text: `name,code,barcode\nSync milk ${marker},A${marker},001${marker}\nSync milk ${marker},A${marker},001${marker}\n`,
        mapping: { name: "name", code: "code", barcode: "barcode" },
      }),
    });
    assert.equal(staged.ok, true);
    const syncResponse = await fetch(`${base}/api/sync`, { method: "POST", headers: headers(cookie), body: JSON.stringify({ operationId: crypto.randomUUID() }) });
    assert.equal(syncResponse.ok, true);
    const drafts = await client.query("select name, status from public.products where name = $1", [`Sync milk ${marker}`]);
    assert.equal(drafts.rows.length, 1);
    const syncedRows = await client.query("select raw from public.import_rows where raw->>'original_name' = $1 order by (raw->>'row_number')::int", [`Sync milk ${marker}`]);
    assert.equal(syncedRows.rows.length, 2);
    assert.equal((syncedRows.rows[0]?.raw as { match_status?: string }).match_status, "draft");
    assert.equal((syncedRows.rows[1]?.raw as { match_status?: string }).match_status, "draft");
    assert.equal((syncedRows.rows[0]?.raw as { draft_id?: string }).draft_id, (syncedRows.rows[1]?.raw as { draft_id?: string }).draft_id);
  } finally {
    await stopKiosk(child);
    await client.end();
  }
});
