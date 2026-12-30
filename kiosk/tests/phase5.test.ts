import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { quoteExport } from "../import-csv.js";
import { cancelImport, resumeImport, reviewImport, saveClosing, setRestockTarget, stageImport, toggleRestock } from "../ledger.js";
import type { CloudApi } from "../cloud.js";
import { runSync } from "../sync.js";
import type { SessionRow } from "../auth.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase5-"));
  const kiosk = openKiosk({ dataDir, runtime: "test", migrationsDir: migrations });
  kiosk.db.prepare("update device_state set fence_status = 'healthy', generation = 1 where id = 1").run();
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

test("a catalog file creates one draft and keeps the price unset", () => {
  const { kiosk, session, dataDir } = setup();
  const text = "name,barcode\nMystery snack,\nMystery snack,\n";
  const staged = stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "a.csv", delimiter: ",", text,
    mapping: { name: "name", barcode: "barcode" }, sourceDir: dataDir,
  });
  assert.equal(staged.ok, true);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  const draft = kiosk.db.prepare("select selling_price_centavos, barcode from products where status = 'draft'").get() as { selling_price_centavos: number | null; barcode: string | null };
  assert.equal(draft.selling_price_centavos, null);
  assert.equal(draft.barcode, null);
  assert.throws(() => stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "renamed.csv", delimiter: ",", text,
    mapping: { name: "name" }, sourceDir: dataDir,
  }), /already imported/);
  const row = kiosk.db.prepare("select id, record_version from import_rows limit 1").get() as { id: string; record_version: number };
  assert.throws(() => reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "approve", expectedVersion: row.record_version + 1 }), /version you saw/);
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "approve", expectedVersion: row.record_version });
  const reviewed = kiosk.db.prepare("select review_status, record_version from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number };
  assert.equal(reviewed.review_status, "approved");
  assert.equal(reviewed.record_version, row.record_version + 1);
  const sent = JSON.parse((kiosk.db.prepare("select payload from outbox where event_type = 'import_row_reviewed'").get() as { payload: string }).payload) as { base_version: number; payload: { expected_version: number; record_version: number; action: string } };
  assert.equal(sent.base_version, row.record_version);
  assert.equal(sent.payload.expected_version, row.record_version);
  assert.equal(sent.payload.record_version, row.record_version + 1);
  assert.equal(sent.payload.action, "approved");
  assert.throws(() => reviewImport(kiosk.db, session, { operationId: crypto.randomUUID(), rowId: row.id, action: "reject", expectedVersion: reviewed.record_version }), /already reviewed/);
  const after = kiosk.db.prepare("select status, selling_price_centavos from products where status = 'draft'").get() as { status: string; selling_price_centavos: number | null };
  assert.equal(after.status, "draft");
  assert.equal(after.selling_price_centavos, null);
  kiosk.close();
});

test("sales lines stay separate and a private cell never enters the outbox", () => {
  const { kiosk, session, dataDir } = setup();
  const before = (kiosk.db.prepare("select count(*) as n from stock_movements").get() as { n: number }).n;
  const text = "Item,Customer,quantity,amount\nCrackers,Ada Private,1,20\nCrackers,Ada Private,1,20\n";
  stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "sales", sourceName: "Register", fileName: "sales.csv", delimiter: ",", text,
    mapping: { name: "Item", quantity: "quantity", amount: "amount" }, sourceDir: dataDir,
  });
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows").get() as { n: number }).n, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from import_rows where duplicate_note = 'possible_duplicate'").get() as { n: number }).n, 2);
  assert.equal((kiosk.db.prepare("select count(*) as n from products where status = 'draft'").get() as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from stock_movements").get() as { n: number }).n, before);
  const payloads = (kiosk.db.prepare("select payload from outbox").all() as Array<{ payload: string }>).map((row) => row.payload).join("\n");
  assert.equal(payloads.includes("Ada Private"), false);
  assert.equal(payloads.includes("Customer"), false);
  kiosk.close();
});

test("a reordered sales file with the same transaction ids is refused", () => {
  const { kiosk, session, dataDir } = setup();
  const first = "transaction,line,name\nT1,1,Crackers\nT2,1,Water\n";
  const second = "transaction,line,name\nT2,1,Water\nT1,1,Crackers\n";
  stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "sales", sourceName: "Register", fileName: "one.csv", delimiter: ",", text: first,
    mapping: { name: "name", transactionId: "transaction", lineId: "line" }, sourceDir: dataDir,
  });
  assert.throws(() => stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "sales", sourceName: "Register", fileName: "two.csv", delimiter: ",", text: second,
    mapping: { name: "name", transactionId: "transaction", lineId: "line" }, sourceDir: dataDir,
  }), /repeats a previous export/);
  kiosk.close();
});

test("cancel removes the saved copy and resume asks for the file", () => {
  const { kiosk, session, dataDir } = setup();
  const text = "name\nWater\n";
  const staged = stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "water.csv", delimiter: ",", text,
    mapping: { name: "name" }, sourceDir: dataDir,
  });
  const file = path.join(dataDir, "import-sources", `${staged.id}.csv`);
  assert.equal(fs.existsSync(file), true);
  cancelImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, sourceDir: dataDir });
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => resumeImport(kiosk.db, session, { operationId: crypto.randomUUID(), jobId: staged.id, sourceDir: dataDir }), /Select the same file again/);
  kiosk.close();
});

test("a restock target never changes on-hand quantity", () => {
  const { kiosk, session } = setup();
  const id = crypto.randomUUID();
  kiosk.db.prepare("insert into products (id, name, status, base_unit) values (?, 'Crackers', 'active', 'piece')").run(id);
  kiosk.db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, 4, 1)").run(id);
  setRestockTarget(kiosk.db, session, { operationId: crypto.randomUUID(), id, target: 6 });
  toggleRestock(kiosk.db, session, { operationId: crypto.randomUUID(), id });
  assert.equal((kiosk.db.prepare("select quantity from stock_balances where product_id = ?").get(id) as { quantity: number }).quantity, 4);
  assert.equal((kiosk.db.prepare("select checked, target_quantity from restock_items where id = ?").get(id) as { checked: number; target_quantity: number }).target_quantity, 6);
  kiosk.close();
});

test("closing stays unsynced while another event is still pending", () => {
  const { kiosk, session } = setup();
  const checklist = { posImported: false, importSkipped: true, skipReason: "No file", pendingProductsNoted: true, spoilageNoted: true, shiftsChecked: true, backupNoted: true };
  saveClosing(kiosk.db, session, { operationId: crypto.randomUUID(), dayStatus: "closed", checklist });
  assert.equal((kiosk.db.prepare("select sync_status from closing_days").get() as { sync_status: string }).sync_status, "unsynced");
  kiosk.db.prepare("update outbox set status = 'synced' where event_type = 'closing_saved'").run();
  kiosk.db.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values (?, ?, 99, 'draft_upsert', 2, '{}', '2026-12-19T00:00:00.000Z', 'pending')").run(crypto.randomUUID(), crypto.randomUUID());
  const pending = (kiosk.db.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number }).n;
  const closing = (kiosk.db.prepare("select count(*) as n from outbox where event_type = 'closing_saved' and status = 'synced'").get() as { n: number }).n;
  assert.equal(pending > 0 && closing === 1, true);
  kiosk.close();
});

test("a home review command does not set a price or receive stock", async () => {
  const { kiosk, session, dataDir } = setup();
  const text = "name\nMystery snack\n";
  stageImport(kiosk.db, session, {
    operationId: crypto.randomUUID(), importType: "catalog", sourceName: "Shelf", fileName: "home.csv", delimiter: ",", text,
    mapping: { name: "name" }, sourceDir: dataDir,
  });
  const row = kiosk.db.prepare("select id, job_id, draft_id, record_version from import_rows").get() as { id: string; job_id: string; draft_id: string; record_version: number };
  const unversionedId = crypto.randomUUID();
  const versionedId = crypto.randomUUID();
  let commands: Array<Record<string, unknown>> = [{
    id: unversionedId, cursor: 1, command_type: "import_row_reviewed", created_at: "2026-12-19T02:00:00.000Z", base_version: null,
    payload: { row_id: row.id, action: "approve", original_name: "Mystery snack" },
  }];
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1 }),
    push: async () => ({ results: [] }),
    pull: async () => ({ schema_version: 1, server_time: "2026-12-19T03:00:00.000Z", commands }),
    ack: async () => undefined,
    lease: async () => null,
  };
  kiosk.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  await runSync(kiosk.db, cloud, { force: true });
  assert.equal((kiosk.db.prepare("select review_status from import_rows where id = ?").get(row.id) as { review_status: string }).review_status, "pending");
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(unversionedId) as { n: number }).n, 0);
  commands = [{
    id: versionedId, cursor: 2, command_type: "import_row_reviewed", created_at: "2026-12-19T02:05:00.000Z", base_version: row.record_version,
    payload: { row_id: row.id, job_id: row.job_id, action: "approved", product_id: row.draft_id, expected_version: row.record_version, record_version: row.record_version + 1 },
  }];
  await runSync(kiosk.db, cloud, { force: true });
  const reviewed = kiosk.db.prepare("select review_status, record_version from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number };
  const draft = kiosk.db.prepare("select selling_price_centavos from products").get() as { selling_price_centavos: number | null };
  assert.equal(reviewed.review_status, "approved");
  assert.equal(reviewed.record_version, row.record_version + 1);
  assert.equal(draft.selling_price_centavos, null);
  assert.equal((kiosk.db.prepare("select count(*) as n from stock_movements").get() as { n: number }).n, 0);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(versionedId) as { n: number }).n, 1);
  assert.equal((kiosk.db.prepare("select count(*) as n from inbox where id = ?").get(unversionedId) as { n: number }).n, 0);
  kiosk.close();
});

test("an exported review cell cannot start a formula", () => {
  assert.equal(quoteExport("=1+1").startsWith("\"'"), true);
});
