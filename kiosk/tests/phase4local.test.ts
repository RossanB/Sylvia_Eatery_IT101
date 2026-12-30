import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { grantSyntheticVerifier, hashPassword, storeCredential } from "../auth.js";
import { openKiosk } from "../db.js";
import { recordTrustedSync } from "../ledger.js";
import { CloudError, type CloudApi } from "../cloud.js";
import { eventHash } from "../canonical.js";
import { applySnapshot, describeConflictValues, reconcileConflict, runSync, type SyncOutcome } from "../sync.js";
import { postCount, postReceipt, postRemoval } from "../ledger.js";
import { createKioskServer } from "../http.js";
import type { SessionRow } from "../auth.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function kiosk() {
  return openKiosk({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase4-")), runtime: "test", migrationsDir: migrations });
}

function person(db: ReturnType<typeof kiosk>["db"]) {
  const id = crypto.randomUUID();
  const verifier = hashPassword("correct-horse");
  db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, 'owner', 'Owner', 'admin', ?, 1, 0, 1)")
    .run(id, crypto.randomUUID());
  storeCredential(db, id, verifier.salt, verifier.hash);
  grantSyntheticVerifier(db, id);
  db.prepare("update offline_verifiers set synthetic = 0 where identity_id = ?").run(id);
  return id;
}

function product(db: ReturnType<typeof kiosk>["db"]) {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, name, status, base_unit, record_version) values (?, 'Crackers', 'active', 'piece', 1)").run(id);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 4, 1, 1)").run(id);
  db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, 4, '2026-12-01T00:00:00.000Z')").run(crypto.randomUUID(), id);
  return id;
}

test("an interrupted snapshot does not mark the kiosk bootstrapped", () => {
  const handle = kiosk();
  assert.throws(() => applySnapshot(handle.db, {
    device_id: crypto.randomUUID(), generation: 1, last_applied_seq: 0, cursor: 0,
    products: [{ id: crypto.randomUUID(), status: "active", base_unit: "piece" }],
  }), /NOT NULL|null/);
  assert.equal((handle.db.prepare("select bootstrap_completed from device_state where id = 1").get() as { bootstrap_completed: number }).bootstrap_completed, 0);
  assert.equal((handle.db.prepare("select count(*) as n from products").get() as { n: number }).n, 0);
  handle.close();
});

test("a snapshot keeps the batch time and does not invent a lease", () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const batchId = crypto.randomUUID();
  applySnapshot(handle.db, {
    device_id: deviceId, generation: 2, last_applied_seq: 4, cursor: 9,
    products: [{ id: productId, name: "Crackers", status: "active", base_unit: "piece", track_stock: true, record_version: 3 }],
    batches: [{ id: batchId, product_id: productId, quantity: 2, blocked: true, created_at: "2026-01-02T03:04:05.000Z" }],
    leases: [{ range_start: 20, range_end: 25, generation: 2 }],
    consumptions: [{ sku: "SYL-00020", product_id: productId }],
  });
  const batch = handle.db.prepare("select blocked, created_at from stock_batches where id = ?").get(batchId) as { blocked: number; created_at: string };
  assert.equal(batch.blocked, 1);
  assert.equal(batch.created_at, "2026-01-02T03:04:05.000Z");
  const lease = handle.db.prepare("select range_start, range_end, next_value from sku_lease").get() as { range_start: number; range_end: number; next_value: number };
  assert.deepEqual(lease, { range_start: 20, range_end: 25, next_value: 21 });
  const sequences = handle.db.prepare("select last_allocated_seq, acknowledged_seq from device_state where id = 1").get() as { last_allocated_seq: number; acknowledged_seq: number };
  assert.equal(sequences.last_allocated_seq, 4);
  assert.equal(sequences.acknowledged_seq, 4);
  assert.throws(() => applySnapshot(handle.db, { device_id: deviceId, generation: 2, last_applied_seq: 0, cursor: 0 }), /local records/);
  handle.close();
});

test("one command commits the business row, inbox, and cursor together", async () => {
  const handle = kiosk();
  const productId = product(handle.db);
  const commandId = crypto.randomUUID();
  let acked: string[] = [];
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1, already_applied: [], voided: [] }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, server_time: "2026-12-17T03:00:00.000Z", commands: [{
        id: commandId, cursor: 1, command_type: "price_change", created_at: "2026-12-17T02:00:00.000Z", base_version: 1,
        payload: { product_id: productId, base_version: 1, record_version: 2, old_centavos: null, new_centavos: 1500, pos_task_id: commandId },
      }],
    }),
    ack: async (ids) => { acked = ids; },
    lease: async () => null,
  };
  handle.db.prepare("update device_state set bootstrap_completed = 1, fence_status = 'healthy' where id = 1").run();
  const outcome: SyncOutcome = await runSync(handle.db, cloud, { force: true });
  assert.equal(outcome, "ok");
  assert.equal((handle.db.prepare("select selling_price_centavos, record_version from products where id = ?").get(productId) as { selling_price_centavos: number; record_version: number }).record_version, 2);
  assert.equal((handle.db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string }).cursor, "1");
  assert.ok(handle.db.prepare("select 1 from inbox where id = ?").get(commandId));
  assert.deepEqual(acked, [commandId]);
  acked = [];
  await runSync(handle.db, cloud, { force: true });
  assert.equal((handle.db.prepare("select count(*) as n from price_history where product_id = ?").get(productId) as { n: number }).n, 1);
  assert.equal((handle.db.prepare("select count(*) as n from pos_tasks where id = ?").get(commandId) as { n: number }).n, 1);
  handle.close();
});

test("a lost acknowledgement is retried without applying the command again", async () => {
  const handle = kiosk();
  const productId = product(handle.db);
  const commandId = crypto.randomUUID();
  let fail = true;
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1 }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, server_time: "2026-12-17T03:00:00.000Z", commands: [{
        id: commandId, cursor: 1, command_type: "restock_checkoff", created_at: "2026-12-17T02:00:00.000Z", base_version: null,
        payload: { product_id: productId, checked: false, label: "Rice" },
      }],
    }),
    ack: async () => { if (fail) throw new CloudError("The cloud is unavailable.", "network"); },
    lease: async () => null,
  };
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  assert.equal(await runSync(handle.db, cloud, { force: true }), "network");
  assert.equal((handle.db.prepare("select checked from restock_items where id = ?").get(productId) as { checked: number }).checked, 0);
  assert.equal((handle.db.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 1);
  fail = false;
  cloud.ack = async (ids) => { assert.deepEqual(ids, [commandId]); };
  await runSync(handle.db, cloud, { force: true });
  assert.equal((handle.db.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
  assert.equal((handle.db.prepare("select count(*) as n from restock_items").get() as { n: number }).n, 1);
  handle.close();
});

test("an adjustment request does not change stock and a rejected head blocks the next event", async () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  handle.db.prepare("update products set selling_price_centavos = 1000 where id = ?").run(productId);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const head = {
    event_id: "head", type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 1, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, centavos: 1000 }, created_at: "2026-12-17T00:00:00.000Z",
  };
  const next = { ...head, event_id: "next", device_seq: 2 };
  const reported: number[] = [];
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async (body) => { reported.push(Number(body.last_applied_seq)); return { status: "healthy", generation: 1 }; },
    push: async () => ({ results: [{ event_id: "head", device_id: device.device_id, generation: device.generation, device_seq: 1, payload_hash: eventHash(head), status: "rejected", reason: "version_conflict" }, { event_id: "next", status: "applied" }] }),
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-17T03:00:00.000Z", commands: [{
        id: crypto.randomUUID(), cursor: 1, command_type: "adjustment_request", created_at: "2026-12-17T02:00:00.000Z", base_version: null,
        payload: { id: "adj-local-1", request_id: "adj-local-1", product_id: productId, quantity_delta: 5, note: "Count was short" },
      }],
    }),
    ack: async () => undefined,
    lease: async () => null,
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_version, created_at, status, operation_id) values ('head', 1, 'price_change', ?, 2, '2026-12-17T00:00:00.000Z', 'pending', 'op-1')").run(JSON.stringify(head));
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_version, created_at, status, operation_id) values ('next', 2, 'price_change', ?, 2, '2026-12-17T00:00:00.000Z', 'pending', 'op-2')").run(JSON.stringify(next));
  handle.db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values ('head', ?, null, 1000, ?, '2026-12-17T00:00:00.000Z')").run(productId, owner);
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  const outcome = await runSync(handle.db, cloud, { force: true });
  assert.equal(outcome, "rejected");
  assert.equal(reported[0], 0);
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'next'").get() as { status: string }).status, "pending");
  assert.equal((handle.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, 4);
  assert.equal((handle.db.prepare("select status from adjustment_requests where product_id = ?").get(productId) as { status: string }).status, "waiting");
  const conflict = handle.db.prepare("select id from sync_conflicts where event_id = 'head'").get() as { id: string };
  const unconfirmed = reconcileConflict(handle.db, owner, { conflictId: conflict.id, reason: "The cloud has not voided this sequence", action: "void" });
  assert.equal(unconfirmed.held, true);
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'head'").get() as { status: string }).status, "rejected");
  const corrected = reconcileConflict(handle.db, owner, { conflictId: conflict.id, reason: "Use the shelf price", action: "correct", replacement: { centavos: 1500 } });
  assert.equal(corrected.held, false);
  assert.equal((handle.db.prepare("select device_seq, event_id, status from outbox where event_id = 'head'").get() as { device_seq: number; event_id: string; status: string }).event_id, "head");
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1500);
  assert.equal((handle.db.prepare("select new_centavos from price_history where id = 'head'").get() as { new_centavos: number }).new_centavos, 1500);
  assert.equal((handle.db.prepare("select count(*) as n from reconciliation_audit where event_id = 'head'").get() as { n: number }).n, 1);
  handle.db.prepare("delete from outbox").run();
  await runSync(handle.db, cloud, { force: true });
  assert.equal(reported.at(-1), 0);
  handle.close();
});

test("a matching acknowledgment advances the checkpoint after the outbox row is gone", async () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const event = {
    event_id: "applied-1", type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 1, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: crypto.randomUUID(), centavos: 100 }, created_at: "2026-12-17T00:00:00.000Z",
  };
  let reported = -1;
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async (body) => { reported = Number(body.last_applied_seq); return { status: "healthy", generation: 1 }; },
    push: async () => ({ results: [{ event_id: event.event_id, device_id: device.device_id, generation: device.generation, device_seq: 1, payload_hash: eventHash(event), status: "applied" }] }),
    pull: async () => ({ schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-17T03:00:00.000Z", commands: [] }),
    ack: async () => undefined,
    lease: async () => null,
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_version, created_at, status, operation_id) values ('applied-1', 1, 'price_change', ?, 2, '2026-12-17T00:00:00.000Z', 'pending', 'op-applied')").run(JSON.stringify(event));
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  await runSync(handle.db, cloud, { force: true });
  assert.equal((handle.db.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, 1);
  handle.db.prepare("delete from outbox").run();
  cloud.push = async () => ({ results: [{ event_id: event.event_id, status: "applied" }] });
  await runSync(handle.db, cloud, { force: true });
  assert.equal(reported, 1);
  handle.close();
});

test("a mismatched acknowledgment does not mark the event synced", async () => {
  const handle = kiosk();
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const event = {
    event_id: "mismatch", type: "price_change", actor_profile_id: "actor", device_id: device.device_id, generation: device.generation,
    device_seq: 1, payload_version: 2, schema_version: 1, base_version: 1, payload: { centavos: 100 }, created_at: "2026-12-17T00:00:00.000Z",
  };
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1 }),
    push: async () => ({ results: [{ event_id: "mismatch", device_id: device.device_id, generation: device.generation, device_seq: 1, payload_hash: "different", status: "applied" }] }),
    pull: async () => ({ schema_version: 1, commands: [] }),
    ack: async () => undefined,
    lease: async () => null,
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_version, created_at, status, operation_id) values ('mismatch', 1, 'price_change', ?, 2, '2026-12-17T00:00:00.000Z', 'pending', 'op-mismatch')").run(JSON.stringify(event));
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  await runSync(handle.db, cloud, { force: true });
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'mismatch'").get() as { status: string }).status, "pending");
  assert.equal((handle.db.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, 0);
  handle.close();
});

test("an invalid employee role is not applied or acknowledged", async () => {
  const handle = kiosk();
  const commandId = crypto.randomUUID();
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation: 1 }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-17T03:00:00.000Z",
      commands: [{ id: commandId, cursor: 4, command_type: "employee_upsert", created_at: "2026-12-17T03:00:00.000Z", base_version: null, payload: { profile_id: crypto.randomUUID(), role: "manager", display_name: "Pat" } }],
    }),
    ack: async () => undefined,
    lease: async () => null,
  };
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  await runSync(handle.db, cloud, { force: true });
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(commandId), undefined);
  assert.equal((handle.db.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
  handle.close();
});

test("trusted sync renews only a current verifier", () => {
  const handle = kiosk();
  const current = person(handle.db);
  const expired = crypto.randomUUID();
  handle.db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, active) values (?, 'old', 'Old', 'staff', ?, 1, 1)").run(expired, crypto.randomUUID());
  handle.db.prepare("insert into offline_verifiers (identity_id, credential_epoch, verifier_expires_at, synthetic) values (?, 1, '2020-01-01T00:00:00.000Z', 0)").run(expired);
  const before = (handle.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(current) as { verifier_expires_at: string }).verifier_expires_at;
  recordTrustedSync(handle.db, "2026-12-17T03:00:00.000Z");
  const after = (handle.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(current) as { verifier_expires_at: string }).verifier_expires_at;
  assert.notEqual(after, before);
  assert.equal((handle.db.prepare("select verifier_expires_at from offline_verifiers where identity_id = ?").get(expired) as { verifier_expires_at: string }).verifier_expires_at, "2020-01-01T00:00:00.000Z");
  recordTrustedSync(handle.db, "2026-12-17T01:00:00.000Z");
  assert.equal((handle.db.prepare("select last_successful_sync_at from device_state where id = 1").get() as { last_successful_sync_at: string }).last_successful_sync_at, "2026-12-17T03:00:00.000Z");
  handle.close();
});

function sessionFor(db: ReturnType<typeof kiosk>["db"], identityId: string): SessionRow {
  const identity = db.prepare("select login_name, display_name, role, employee_id, credential_epoch from identities where id = ?").get(identityId) as SessionRow;
  return { ...identity, token_hash: "token", identity_id: identityId, locked: 0, expires_at: "2099-01-01T00:00:00.000Z" };
}

function commandConflict(db: ReturnType<typeof kiosk>["db"], command: Record<string, unknown>): string {
  const id = crypto.randomUUID();
  db.prepare("insert into sync_conflicts (id, command_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'version', null, ?, 'open', '2026-12-17T00:00:00.000Z')")
    .run(id, command.id, (command.payload as { product_id?: string }).product_id ?? null, JSON.stringify(command));
  return id;
}

test("remote acceptance keeps selling price and purchase cost apart", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  handle.db.prepare("update products set selling_price_centavos = 1000 where id = ?").run(productId);
  handle.db.prepare("insert into product_costs (product_id, cost_centavos) values (?, 400)").run(productId);
  const costCommand = { id: crypto.randomUUID(), cursor: 4, command_type: "cost_change", created_at: "2026-12-17T00:00:00.000Z", base_version: null, payload: { product_id: productId, old_centavos: 400, new_centavos: 500 } };
  const accepted = reconcileConflict(handle.db, owner, { conflictId: commandConflict(handle.db, costCommand), reason: "Use the supplier cost", action: "accept-remote" });
  assert.equal(accepted.held, false);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1000);
  assert.equal((handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, 500);
  assert.equal((handle.db.prepare("select count(*) as n from price_history where product_id = ?").get(productId) as { n: number }).n, 0);
  assert.equal((handle.db.prepare("select count(*) as n from pos_tasks").get() as { n: number }).n, 0);
  assert.equal((handle.db.prepare("select count(*) as n from cost_history where product_id = ?").get(productId) as { n: number }).n, 1);
  const duplicate = reconcileConflict(handle.db, owner, { conflictId: commandConflict(handle.db, costCommand), reason: "Repeat the cost", action: "accept-remote" });
  assert.equal(duplicate.held, true);
  assert.equal((handle.db.prepare("select count(*) as n from cost_history where product_id = ?").get(productId) as { n: number }).n, 1);
  const priceCommand = { id: crypto.randomUUID(), cursor: 5, command_type: "price_change", created_at: "2026-12-17T00:00:00.000Z", base_version: 1, payload: { product_id: productId, old_centavos: 1000, new_centavos: 1800, record_version: 4, pos_task_id: crypto.randomUUID() } };
  const priced = reconcileConflict(handle.db, owner, { conflictId: commandConflict(handle.db, priceCommand), reason: "Use the shelf price", action: "accept-remote" });
  assert.equal(priced.held, false);
  assert.equal((handle.db.prepare("select selling_price_centavos, record_version from products where id = ?").get(productId) as { selling_price_centavos: number; record_version: number }).selling_price_centavos, 1800);
  assert.equal((handle.db.prepare("select record_version from products where id = ?").get(productId) as { record_version: number }).record_version, 4);
  assert.equal((handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, 500);
  assert.equal((handle.db.prepare("select count(*) as n from pos_tasks").get() as { n: number }).n, 1);
  const zero = { id: crypto.randomUUID(), cursor: 6, command_type: "price_change", created_at: "2026-12-17T00:00:00.000Z", base_version: 4, payload: { product_id: productId, new_centavos: 0, record_version: 5 } };
  assert.equal(reconcileConflict(handle.db, owner, { conflictId: commandConflict(handle.db, zero), reason: "A zero price was not confirmed", action: "accept-remote" }).held, true);
  const unsupported = { id: crypto.randomUUID(), cursor: 7, command_type: "count_decision", created_at: "2026-12-17T00:00:00.000Z", base_version: null, payload: { product_id: productId, new_centavos: 900 } };
  assert.equal(reconcileConflict(handle.db, owner, { conflictId: commandConflict(handle.db, unsupported), reason: "A count is not a price", action: "accept-remote" }).held, true);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1800);
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(zero.id), undefined);
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(unsupported.id), undefined);
  const hidden = describeConflictValues(null, JSON.stringify(costCommand), "staff");
  assert.equal(hidden.remoteSummary, "Purchase cost stays private.");
  assert.equal(/\d/.test(hidden.remoteSummary ?? ""), false);
  assert.match(describeConflictValues(null, JSON.stringify(costCommand), "admin").remoteSummary ?? "", /Purchase cost/);
  handle.close();
});

test("an unsupported void stays held and a supported stock void keeps quantity and revision aligned", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const attendance = { event_id: "attendance-void", type: "attendance_clock_in", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: 1, payload_version: 2, schema_version: 1, base_version: null, payload: { employee_id: owner }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id, cloud_void_confirmed) values ('attendance-void', 1, 'attendance_clock_in', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'void_confirmed', 'op-attendance', 1)").run(JSON.stringify(attendance), eventHash(attendance));
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('attendance-conflict', 'attendance-void', 'sequence_void', ?, 'open', '2026-12-17T00:00:00.000Z')").run(JSON.stringify(attendance));
  assert.equal(reconcileConflict(handle.db, owner, { conflictId: "attendance-conflict", reason: "Attendance is not voided here", action: "void" }).held, true);
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'attendance-void'").get() as { status: string }).status, "void_confirmed");
  const price = { event_id: "price-void", type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: 1, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, centavos: 1000 }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("delete from outbox where event_id = 'attendance-void'").run();
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id, cloud_void_confirmed) values ('price-void', 1, 'price_change', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'void_confirmed', 'op-price', 1)").run(JSON.stringify(price), eventHash(price));
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('price-conflict', 'price-void', 'sequence_void', ?, 'open', '2026-12-17T00:00:00.000Z')").run(JSON.stringify(price));
  handle.db.prepare("update products set selling_price_centavos = 1000 where id = ?").run(productId);
  assert.equal(reconcileConflict(handle.db, owner, { conflictId: "price-conflict", reason: "A price is not voided here", action: "void" }).held, true);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1000);
  const batchId = (handle.db.prepare("select id from stock_batches where product_id = ?").get(productId) as { id: string }).id;
  handle.db.prepare("insert into stock_reconcile (product_id) values (?)").run(productId);
  handle.db.prepare("update stock_batches set quantity = 6 where id = ?").run(batchId);
  handle.db.prepare("update stock_balances set quantity = 6, inventory_revision = 3 where product_id = ?").run(productId);
  handle.db.prepare("delete from stock_reconcile where product_id = ?").run(productId);
  const receipt = { event_id: "receipt-void", type: "stock_receipt", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: 1, payload_version: 2, schema_version: 1, base_version: null, payload: { lines: [{ product_id: productId, quantity: 2 }] }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("delete from outbox where event_id = 'price-void'").run();
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id, cloud_void_confirmed) values ('receipt-void', 1, 'stock_receipt', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'void_confirmed', 'op-receipt', 1)").run(JSON.stringify(receipt), eventHash(receipt));
  handle.db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values ('move-1', 'receipt-void', ?, 'stock_receipt', 2, 'in', 'Delivery', ?, 1, '2026-12-17T00:00:00.000Z')").run(productId, batchId);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('receipt-conflict', 'receipt-void', 'sequence_void', ?, 'open', '2026-12-17T00:00:00.000Z')").run(JSON.stringify(receipt));
  handle.db.prepare("update device_state set last_allocated_seq = 1 where id = 1").run();
  const reversed = reconcileConflict(handle.db, owner, { conflictId: "receipt-conflict", reason: "The delivery was voided", action: "void" });
  assert.equal(reversed.held, false);
  assert.equal((handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number }).quantity, 4);
  assert.equal((handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number }).inventory_revision, 2);
  assert.equal((handle.db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity, 4);
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'receipt-void'").get() as { status: string }).status, "voided");
  const repeated = reconcileConflict(handle.db, owner, { conflictId: "receipt-conflict", reason: "The delivery was voided", action: "void" });
  assert.equal(repeated.held, true);
  assert.equal((handle.db.prepare("select count(*) as n from stock_reversals").get() as { n: number }).n, 1);
  const session = sessionFor(handle.db, owner);
  postCount(handle.db, session, { operationId: crypto.randomUUID(), submissionId: crypto.randomUUID(), productId, counted: 4 });
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 1, note: "After the void" });
  assert.equal((handle.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, 5);
  assert.equal((handle.db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number }).quantity, 5);
  handle.close();
});

test("a confirmed void stays visible through repeated synchronization until it is reconciled", async () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const batchId = (handle.db.prepare("select id from stock_batches where product_id = ?").get(productId) as { id: string }).id;
  handle.db.prepare("insert into stock_reconcile (product_id) values (?)").run(productId);
  handle.db.prepare("update stock_batches set quantity = 6 where id = ?").run(batchId);
  handle.db.prepare("update stock_balances set quantity = 6 where product_id = ?").run(productId);
  handle.db.prepare("delete from stock_reconcile where product_id = ?").run(productId);
  const receipt = { event_id: "held-void", type: "stock_receipt", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: 1, payload_version: 2, schema_version: 1, base_version: null, payload: { lines: [{ product_id: productId, quantity: 2 }] }, created_at: "2026-12-17T00:00:00.000Z" };
  const later = { event_id: "after-void", type: "stock_receipt", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: 2, payload_version: 2, schema_version: 1, base_version: null, payload: { lines: [{ product_id: productId, quantity: 1 }] }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id, cloud_void_confirmed) values ('held-void', 1, 'stock_receipt', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'void_confirmed', 'op-held', 1)").run(JSON.stringify(receipt), eventHash(receipt));
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_version, created_at, status, operation_id) values ('after-void', 2, 'stock_receipt', ?, 2, '2026-12-17T00:00:00.000Z', 'pending', 'op-after')").run(JSON.stringify(later));
  handle.db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values ('held-move', 'held-void', ?, 'stock_receipt', 2, 'in', 'Delivery', ?, 1, '2026-12-17T00:00:00.000Z')").run(productId, batchId);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('held-conflict', 'held-void', 'sequence_void', ?, 'open', '2026-12-17T00:00:00.000Z')").run(JSON.stringify(receipt));
  handle.db.prepare("update device_state set bootstrap_completed = 1, last_allocated_seq = 2 where id = 1").run();
  let reports = 0;
  const cloud: CloudApi = {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async (body) => {
      reports += 1;
      const described = (body.pending as Array<{ event_id: string }>) ?? [];
      const voidDescribed = described.some((item) => item.event_id === "held-void");
      if (reports <= 3) assert.equal(voidDescribed, true);
      return { status: "healthy", generation: device.generation, voided: voidDescribed ? ["held-void"] : [], already_applied: [] };
    },
    push: async () => ({ results: [{ event_id: "after-void", device_id: device.device_id, generation: device.generation, device_seq: 2, payload_hash: eventHash(later), status: "applied" }] }),
    pull: async () => ({ schema_version: 1, commands: [] }),
    ack: async () => undefined,
    lease: async () => null,
  };
  for (let attempt = 0; attempt < 3; attempt += 1) await runSync(handle.db, cloud, { force: true });
  assert.equal(reports, 3);
  assert.equal((handle.db.prepare("select status, cloud_void_confirmed from outbox where event_id = 'held-void'").get() as { status: string; cloud_void_confirmed: number }).status, "void_confirmed");
  assert.equal((handle.db.prepare("select cloud_void_confirmed from outbox where event_id = 'held-void'").get() as { cloud_void_confirmed: number }).cloud_void_confirmed, 1);
  assert.equal((handle.db.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, 0);
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'after-void'").get() as { status: string }).status, "pending");
  assert.equal((handle.db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number }).quantity, 6);
  const reconciled = reconcileConflict(handle.db, owner, { conflictId: "held-conflict", reason: "Reverse the voided delivery", action: "void" });
  assert.equal(reconciled.held, false);
  await runSync(handle.db, cloud, { force: true });
  assert.equal((handle.db.prepare("select status from outbox where event_id = 'after-void'").get() as { status: string }).status, "synced");
  assert.equal((handle.db.prepare("select acknowledged_seq from device_state where id = 1").get() as { acknowledged_seq: number }).acknowledged_seq, 2);
  handle.close();
});

function stockPrint(db: ReturnType<typeof kiosk>["db"], productId: string, eventId: string): string {
  return JSON.stringify({
    balance: db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId),
    batches: db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId),
    movements: db.prepare("select id, quantity, direction, affects_balance from stock_movements order by id").all(),
    reversals: db.prepare("select count(*) as n from stock_reversals").get(),
    audit: db.prepare("select count(*) as n from reconciliation_audit").get(),
    event: db.prepare("select payload, payload_hash, status, cloud_void_confirmed from outbox where event_id = ?").get(eventId),
    acknowledged: db.prepare("select acknowledged_seq from device_state where id = 1").get(),
    checkpoint: db.prepare("select sync_phase, sync_error from device_state where id = 1").get(),
  });
}

test("a cloud-confirmed void cannot be corrected and a rejected quantity correction keeps the shared revision", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const session = sessionFor(handle.db, owner);
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 2, note: "Rejected delivery" });
  const posted = handle.db.prepare("select event_id from outbox where event_type = 'stock_receipt'").get() as { event_id: string };
  assert.equal((handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number }).inventory_revision, 2);
  handle.db.prepare("update outbox set status = 'void_confirmed', cloud_void_confirmed = 1 where event_id = ?").run(posted.event_id);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('void-correct', ?, 'sequence_void', '{}', 'open', '2026-12-17T00:00:00.000Z')").run(posted.event_id);
  const before = stockPrint(handle.db, productId, posted.event_id);
  for (const action of ["correct", "accept-remote", "correct"] as const) {
    const attempt = reconcileConflict(handle.db, owner, { conflictId: "void-correct", reason: "Try to rewrite the void", action, replacement: { quantity: 3 } });
    assert.equal(attempt.held, true);
    assert.equal(stockPrint(handle.db, productId, posted.event_id), before);
  }
  const synced = { event_id: "already-synced", type: "stock_receipt", actor_profile_id: owner, device_id: "device", generation: 1, device_seq: 9, payload_version: 2, schema_version: 1, base_version: null, payload: { quantity: 1 }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('already-synced', 9, 'stock_receipt', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'synced', 'op-synced')").run(JSON.stringify(synced), eventHash(synced));
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('synced-conflict', 'already-synced', 'version', '{}', 'open', '2026-12-17T00:00:00.000Z')").run();
  assert.equal(reconcileConflict(handle.db, owner, { conflictId: "synced-conflict", reason: "A synced event stays put", action: "correct", replacement: { quantity: 4 } }).held, true);
  assert.equal((handle.db.prepare("select status, payload from outbox where event_id = 'already-synced'").get() as { status: string; payload: string }).status, "synced");

  const otherId = product(handle.db);
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId: otherId, quantity: 2, note: "Needs a new quantity" });
  const rejected = handle.db.prepare("select event_id from outbox where event_type = 'stock_receipt' and payload like ?").get(`%${otherId}%`) as { event_id: string };
  handle.db.prepare("update outbox set status = 'rejected', rejection_reason = 'origin_collision' where event_id = ?").run(rejected.event_id);
  handle.db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values ('qty-correct', ?, ?, 'origin_collision', '{}', 'open', '2026-12-17T00:00:00.000Z')").run(rejected.event_id, otherId);
  const revised = reconcileConflict(handle.db, owner, { conflictId: "qty-correct", reason: "The delivery was three", action: "correct", replacement: { quantity: 3 } });
  assert.equal(revised.held, false);
  const corrected = handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(otherId) as { quantity: number; inventory_revision: number };
  assert.equal(corrected.quantity, 7);
  assert.equal(corrected.inventory_revision, 2);
  assert.equal((handle.db.prepare("select status from outbox where event_id = ?").get(rejected.event_id) as { status: string }).status, "pending");
  assert.equal((handle.db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(otherId) as { quantity: number }).quantity, 7);
  handle.close();
});

test("a later count follows the released revision only when it matches the restored quantity", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const session = sessionFor(handle.db, owner);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 2, note: "Voided delivery" });
  const receipt = handle.db.prepare("select event_id, device_seq from outbox where event_type = 'stock_receipt'").get() as { event_id: string; device_seq: number };
  const matchingId = crypto.randomUUID();
  const differingId = crypto.randomUUID();
  const matchingSubmission = crypto.randomUUID();
  const differingSubmission = crypto.randomUUID();
  const matching = { event_id: matchingId, type: "stock_count_adjustment", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: receipt.device_seq + 1, payload_version: 2, schema_version: 1, base_version: null, payload: { product_id: productId, counted: 4, inventory_revision: 2, submission_id: matchingSubmission }, created_at: "2026-12-17T00:00:00.000Z" };
  const differing = { event_id: differingId, type: "stock_count_adjustment", actor_profile_id: owner, device_id: device.device_id, generation: device.generation, device_seq: receipt.device_seq + 2, payload_version: 2, schema_version: 1, base_version: null, payload: { product_id: productId, counted: 9, inventory_revision: 2, submission_id: differingSubmission }, created_at: "2026-12-17T00:00:00.000Z" };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values (?, ?, 'stock_count_adjustment', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'pending', ?)").run(matchingId, receipt.device_seq + 1, JSON.stringify(matching), eventHash(matching), crypto.randomUUID());
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values (?, ?, 'stock_count_adjustment', ?, ?, 2, '2026-12-17T00:00:00.000Z', 'pending', ?)").run(differingId, receipt.device_seq + 2, JSON.stringify(differing), eventHash(differing), crypto.randomUUID());
  handle.db.prepare("insert into count_submissions (id, product_id, counted, recorded_quantity, inventory_revision, status, submitter_id, created_at) values (?, ?, 4, 6, 2, 'pending', ?, '2026-12-17T00:00:00.000Z')").run(matchingSubmission, productId, owner);
  handle.db.prepare("insert into count_submissions (id, product_id, counted, recorded_quantity, inventory_revision, status, submitter_id, created_at) values (?, ?, 9, 6, 2, 'pending', ?, '2026-12-17T00:00:00.000Z')").run(differingSubmission, productId, owner);
  const receiptPayload = (handle.db.prepare("select payload from outbox where event_id = ?").get(receipt.event_id) as { payload: string }).payload;
  handle.db.prepare("update outbox set status = 'void_confirmed', cloud_void_confirmed = 1, payload_hash = ? where event_id = ?").run(eventHash(JSON.parse(receiptPayload) as Record<string, unknown>), receipt.event_id);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('count-void', ?, 'sequence_void', '{}', 'open', '2026-12-17T00:00:00.000Z')").run(receipt.event_id);
  const reversed = reconcileConflict(handle.db, owner, { conflictId: "count-void", reason: "Release the unapplied delivery", action: "void" });
  assert.equal(reversed.held, false);
  const balance = handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
  assert.equal(balance.quantity, 4);
  assert.equal(balance.inventory_revision, 1);
  const matched = JSON.parse((handle.db.prepare("select payload, status from outbox where event_id = ?").get(matchingId) as { payload: string; status: string }).payload) as { payload: { inventory_revision: number } };
  assert.equal(matched.payload.inventory_revision, 1);
  assert.equal((handle.db.prepare("select status from outbox where event_id = ?").get(matchingId) as { status: string }).status, "pending");
  const matchedSubmission = handle.db.prepare("select inventory_revision, status from count_submissions where id = ?").get(matchingSubmission) as { inventory_revision: number; status: string };
  assert.equal(matchedSubmission.inventory_revision, 1);
  assert.equal(matchedSubmission.status, "pending");
  assert.equal((handle.db.prepare("select status from outbox where event_id = ?").get(differingId) as { status: string }).status, "conflict");
  assert.equal((handle.db.prepare("select status from count_submissions where id = ?").get(differingSubmission) as { status: string }).status, "stale");
  assert.equal((handle.db.prepare("select payload from outbox where event_id = ?").get(differingId) as { payload: string }).payload, JSON.stringify(differing));
  handle.close();
});

test("a receipt and a removal that return to the same quantity still advance the shared revision", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const session = sessionFor(handle.db, owner);
  const submissionId = crypto.randomUUID();
  postCount(handle.db, session, { operationId: crypto.randomUUID(), submissionId, productId, counted: 4 });
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 2, note: "In" });
  postRemoval(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 2, note: "Out", type: "damage" });
  const balance = handle.db.prepare("select quantity, inventory_revision from stock_balances where product_id = ?").get(productId) as { quantity: number; inventory_revision: number };
  const cited = handle.db.prepare("select inventory_revision from count_submissions where id = ?").get(submissionId) as { inventory_revision: number };
  assert.equal(balance.quantity, 4);
  assert.equal(balance.inventory_revision, 3);
  assert.equal(cited.inventory_revision, 1);
  assert.notEqual(cited.inventory_revision, balance.inventory_revision);
  handle.close();
});

test("a confirmed void cannot be corrected over HTTP and an unknown action is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-phase4-http-"));
  const handle = openKiosk({ dataDir: dir, runtime: "test", migrationsDir: migrations });
  const owner = person(handle.db);
  const productId = product(handle.db);
  const session = sessionFor(handle.db, owner);
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId, quantity: 2, note: "Confirmed void" });
  const posted = handle.db.prepare("select event_id from outbox where event_type = 'stock_receipt'").get() as { event_id: string };
  handle.db.prepare("update outbox set status = 'void_confirmed', cloud_void_confirmed = 1 where event_id = ?").run(posted.event_id);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('http-void', ?, 'sequence_void', '{}', 'open', '2026-12-17T00:00:00.000Z')").run(posted.event_id);
  const server = createKioskServer({ handle }, 0, dir);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const signed = await fetch(`${origin}/api/session/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1" },
    body: JSON.stringify({ loginName: "owner", password: "correct-horse" }),
  });
  const cookie = (signed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const call = (body: Record<string, unknown>) => fetch(`${origin}/api/sync/reconcile`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host: `127.0.0.1:${port}`, "x-sylvia-request": "1", cookie },
    body: JSON.stringify(body),
  });
  const before = stockPrint(handle.db, productId, posted.event_id);
  const missing = await call({ conflictId: "http-void", reason: "Missing action" });
  assert.equal(missing.status, 422);
  const unknown = await call({ conflictId: "http-void", reason: "Unknown action", action: "rewrite" });
  assert.equal(unknown.status, 422);
  const corrected = await call({ conflictId: "http-void", reason: "Correct the void", action: "correct", replacement: { quantity: 3 } });
  assert.equal(corrected.status, 200);
  assert.equal((await corrected.json() as { held?: boolean }).held, true);
  const again = await call({ conflictId: "http-void", reason: "Correct the void again", action: "correct", replacement: { quantity: 8 } });
  assert.equal((await again.json() as { held?: boolean }).held, true);
  assert.equal(stockPrint(handle.db, productId, posted.event_id), before);
  server.close();
  handle.close();
});

test("a zero price correction keeps the confirmation that was actually given", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  handle.db.prepare("insert into product_costs (product_id, cost_centavos) values (?, 640)").run(productId);
  handle.db.prepare("insert into pos_tasks (id, product_id, status) values ('existing-task', ?, 'open')").run(productId);
  const priceEvent = (id: string, seq: number, centavos: number, confirm: boolean) => ({
    event_id: id, type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: seq, payload_version: 2, schema_version: 1, base_version: 1,
    payload: { product_id: productId, centavos, confirm_zero: confirm }, created_at: "2026-12-19T00:00:00.000Z",
  });
  const store = (event: ReturnType<typeof priceEvent>, status: string) => {
    handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values (?, ?, 'price_change', ?, ?, 2, '2026-12-19T00:00:00.000Z', ?, ?)").run(event.event_id, event.device_seq, JSON.stringify(event), eventHash(event), status, event.event_id);
    handle.db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, 1000, ?, ?, '2026-12-19T00:00:00.000Z')").run(event.event_id, productId, event.payload.centavos, owner);
  };
  const open = (eventId: string) => {
    handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values (?, ?, 'version', '{}', 'open', '2026-12-19T00:00:00.000Z')").run(eventId, eventId);
  };
  const fingerprint = (eventId: string) => JSON.stringify({
    price: handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId),
    cost: handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId),
    payload: handle.db.prepare("select payload, payload_hash, status, device_seq from outbox where event_id = ?").get(eventId),
    history: handle.db.prepare("select new_centavos from price_history where id = ?").get(eventId),
    audit: handle.db.prepare("select count(*) as n from reconciliation_audit").get(),
    tasks: handle.db.prepare("select count(*) as n from pos_tasks").get(),
    checkpoint: handle.db.prepare("select acknowledged_seq from device_state where id = 1").get(),
  });
  const rejected = priceEvent("price-zero", 41, 1000, false);
  store(rejected, "rejected");
  open("price-zero");
  const before = fingerprint("price-zero");
  const unconfirmed = reconcileConflict(handle.db, owner, { conflictId: "price-zero", reason: "A zero price needs confirmation", action: "correct", replacement: { centavos: 0, confirm_zero: false } });
  assert.equal(unconfirmed.held, true);
  assert.equal(fingerprint("price-zero"), before);
  const confirmed = reconcileConflict(handle.db, owner, { conflictId: "price-zero", reason: "This item is free today", action: "correct", replacement: { centavos: 0, confirm_zero: true } });
  assert.equal(confirmed.held, false);
  const stored = JSON.parse((handle.db.prepare("select payload, payload_hash, device_seq from outbox where event_id = 'price-zero'").get() as { payload: string; payload_hash: string; device_seq: number }).payload) as { event_id: string; device_seq: number; payload: { centavos: number; confirm_zero: boolean } };
  const row = handle.db.prepare("select payload_hash, device_seq, status from outbox where event_id = 'price-zero'").get() as { payload_hash: string; device_seq: number; status: string };
  assert.equal(stored.event_id, "price-zero");
  assert.equal(stored.device_seq, 41);
  assert.equal(row.device_seq, 41);
  assert.equal(row.status, "pending");
  assert.equal(stored.payload.centavos, 0);
  assert.equal(stored.payload.confirm_zero, true);
  assert.equal(row.payload_hash, eventHash(stored));
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 0);
  assert.equal((handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, 640);
  assert.equal((handle.db.prepare("select count(*) as n from pos_tasks").get() as { n: number }).n, 1);
  const stale = priceEvent("price-stale", 42, 0, true);
  store(stale, "conflict");
  open("price-stale");
  const cleared = reconcileConflict(handle.db, owner, { conflictId: "price-stale", reason: "The price is no longer zero", action: "correct", replacement: { centavos: 2500, confirm_zero: true } });
  assert.equal(cleared.held, false);
  const stalePayload = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'price-stale'").get() as { payload: string }).payload) as { payload: { centavos: number; confirm_zero: boolean } };
  assert.equal(stalePayload.payload.centavos, 2500);
  assert.equal(stalePayload.payload.confirm_zero, false);
  const boundary = priceEvent("price-boundary", 43, 100, false);
  store(boundary, "rejected");
  open("price-boundary");
  const acceptedMoney = reconcileConflict(handle.db, owner, { conflictId: "price-boundary", reason: "Use the documented money limit", action: "correct", replacement: { centavos: 1_000_000_000 } });
  assert.equal(acceptedMoney.held, false);
  const boundaryPayload = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'price-boundary'").get() as { payload: string }).payload) as { payload: { centavos: number; confirm_zero: boolean } };
  assert.equal(boundaryPayload.payload.centavos, 1_000_000_000);
  assert.equal(boundaryPayload.payload.confirm_zero, false);
  const over = priceEvent("price-over", 44, 100, false);
  store(over, "rejected");
  open("price-over");
  const overBefore = fingerprint("price-over");
  const tooMuch = reconcileConflict(handle.db, owner, { conflictId: "price-over", reason: "Above the money limit", action: "correct", replacement: { centavos: 10_000_000_000 } });
  assert.equal(tooMuch.held, true);
  assert.equal(fingerprint("price-over"), overBefore);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1_000_000_000);
  const catalog = priceEvent("catalog-price", 51, 500, false);
  const upsert = {
    event_id: "catalog-upsert", type: "product_upsert", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 50, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, name: "Crackers" }, created_at: "2026-12-19T00:00:00.000Z",
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('catalog-upsert', 50, 'product_upsert', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'rejected', 'catalog-upsert')").run(JSON.stringify(upsert), eventHash(upsert));
  store(catalog, "pending");
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, remote_value, status, created_at) values ('catalog-upsert', 'catalog-upsert', 'version', '{}', ?, 'open', '2026-12-19T00:00:00.000Z')").run(JSON.stringify({ payload: { record_version: 4 } }));
  const dependentZero = reconcileConflict(handle.db, owner, { conflictId: "catalog-upsert", reason: "Confirm the free shelf price", action: "correct", replacement: { name: "Named crackers", centavos: 0, confirm_zero: true } });
  assert.equal(dependentZero.held, false);
  const dependentStored = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'catalog-price'").get() as { payload: string }).payload) as { event_id: string; device_seq: number; payload: { centavos: number; confirm_zero: boolean } };
  assert.equal(dependentStored.event_id, "catalog-price");
  assert.equal(dependentStored.device_seq, 51);
  assert.equal(dependentStored.payload.centavos, 0);
  assert.equal(dependentStored.payload.confirm_zero, true);
  assert.equal((handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, 640);
  const unknownProduct = product(handle.db);
  const unknownUpsert = {
    event_id: "unknown-upsert", type: "product_upsert", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 60, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: unknownProduct, name: "Unpriced" }, created_at: "2026-12-19T00:00:00.000Z",
  };
  const unknownPrice = {
    event_id: "unknown-price", type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 61, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: unknownProduct, centavos: null, confirm_zero: false }, created_at: "2026-12-19T00:00:00.000Z",
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('unknown-upsert', 60, 'product_upsert', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'rejected', 'unknown-upsert')").run(JSON.stringify(unknownUpsert), eventHash(unknownUpsert));
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('unknown-price', 61, 'price_change', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'pending', 'unknown-price')").run(JSON.stringify(unknownPrice), eventHash(unknownPrice));
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, remote_value, status, created_at) values ('unknown-upsert', 'unknown-upsert', 'version', '{}', ?, 'open', '2026-12-19T00:00:00.000Z')").run(JSON.stringify({ payload: { record_version: 2 } }));
  const keptUnknown = reconcileConflict(handle.db, owner, { conflictId: "unknown-upsert", reason: "Keep the price unknown", action: "correct", replacement: { name: "Still unpriced" } });
  assert.equal(keptUnknown.held, false);
  const unknownStored = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'unknown-price'").get() as { payload: string }).payload) as { payload: { centavos: null; confirm_zero: boolean } };
  assert.equal(unknownStored.payload.centavos, null);
  assert.equal(unknownStored.payload.confirm_zero, false);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(unknownProduct) as { selling_price_centavos: number | null }).selling_price_centavos, null);
  const staleDependent = priceEvent("dependent-stale", 71, 0, true);
  const staleUpsert = {
    event_id: "dependent-upsert", type: "product_upsert", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 70, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, name: "Named crackers" }, created_at: "2026-12-19T00:00:00.000Z",
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('dependent-upsert', 70, 'product_upsert', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'conflict', 'dependent-upsert')").run(JSON.stringify(staleUpsert), eventHash(staleUpsert));
  store(staleDependent, "pending");
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, remote_value, status, created_at) values ('dependent-upsert', 'dependent-upsert', 'version', '{}', ?, 'open', '2026-12-19T00:00:00.000Z')").run(JSON.stringify({ payload: { record_version: 6 } }));
  const dependentCleared = reconcileConflict(handle.db, owner, { conflictId: "dependent-upsert", reason: "The replacement is no longer zero", action: "correct", replacement: { name: "Priced crackers", centavos: 1800, confirm_zero: true } });
  assert.equal(dependentCleared.held, false);
  const clearedDependent = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'dependent-stale'").get() as { payload: string }).payload) as { payload: { centavos: number; confirm_zero: boolean } };
  assert.equal(clearedDependent.payload.centavos, 1800);
  assert.equal(clearedDependent.payload.confirm_zero, false);
  const session = sessionFor(handle.db, owner);
  const counted = product(handle.db);
  postReceipt(handle.db, session, { operationId: crypto.randomUUID(), productId: counted, quantity: 1, note: "Boundary delivery" });
  const receipt = handle.db.prepare("select event_id from outbox where event_type = 'stock_receipt' order by device_seq desc limit 1").get() as { event_id: string };
  handle.db.prepare("update outbox set status = 'rejected' where event_id = ?").run(receipt.event_id);
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, status, created_at) values ('quantity-boundary', ?, 'version', '{}', 'open', '2026-12-19T00:00:00.000Z')").run(receipt.event_id);
  const quantityBefore = (handle.db.prepare("select quantity from stock_balances where product_id = ?").get(counted) as { quantity: number }).quantity;
  const quantityHeld = reconcileConflict(handle.db, owner, { conflictId: "quantity-boundary", reason: "Quantity stays under one billion", action: "correct", replacement: { quantity: 1_000_000_000 } });
  assert.equal(quantityHeld.held, true);
  assert.equal((handle.db.prepare("select quantity from stock_balances where product_id = ?").get(counted) as { quantity: number }).quantity, quantityBefore);
  handle.close();
});

test("an invalid supplied price holds a combined correction and a missing price does not", () => {
  const handle = kiosk();
  const owner = person(handle.db);
  const productId = product(handle.db);
  handle.db.prepare("insert into product_costs (product_id, cost_centavos) values (?, 640)").run(productId);
  const device = handle.db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const upsert = {
    event_id: "combined-upsert", type: "product_upsert", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 80, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, name: "Crackers" }, created_at: "2026-12-19T00:00:00.000Z",
  };
  const price = {
    event_id: "combined-price", type: "price_change", actor_profile_id: owner, device_id: device.device_id, generation: device.generation,
    device_seq: 81, payload_version: 2, schema_version: 1, base_version: 1, payload: { product_id: productId, centavos: 1500, confirm_zero: false }, created_at: "2026-12-19T00:00:00.000Z",
  };
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('combined-upsert', 80, 'product_upsert', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'rejected', 'combined-upsert')").run(JSON.stringify(upsert), eventHash(upsert));
  handle.db.prepare("insert into outbox (event_id, device_seq, event_type, payload, payload_hash, payload_version, created_at, status, operation_id) values ('combined-price', 81, 'price_change', ?, ?, 2, '2026-12-19T00:00:00.000Z', 'pending', 'combined-price')").run(JSON.stringify(price), eventHash(price));
  handle.db.prepare("insert into sync_conflicts (id, event_id, reason, local_value, remote_value, status, created_at) values ('combined-upsert', 'combined-upsert', 'version', '{}', ?, 'open', '2026-12-19T00:00:00.000Z')").run(JSON.stringify({ payload: { record_version: 4 } }));
  const before = () => JSON.stringify({
    name: handle.db.prepare("select name, selling_price_centavos, record_version from products where id = ?").get(productId),
    cost: handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId),
    upsert: handle.db.prepare("select payload, payload_hash, status from outbox where event_id = 'combined-upsert'").get(),
    price: handle.db.prepare("select payload, payload_hash, status from outbox where event_id = 'combined-price'").get(),
    audit: handle.db.prepare("select count(*) as n from reconciliation_audit").get(),
  });
  const unchanged = before();
  for (const centavos of [null, "0", true, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_000_000_000]) {
    const held = reconcileConflict(handle.db, owner, { conflictId: "combined-upsert", reason: "Invalid replacement price", action: "correct", replacement: { name: "Renamed crackers", centavos } });
    assert.equal(held.held, true);
    assert.equal(before(), unchanged);
  }
  const named = reconcileConflict(handle.db, owner, { conflictId: "combined-upsert", reason: "Name only", action: "correct", replacement: { name: "Renamed crackers" } });
  assert.equal(named.held, false);
  assert.equal((handle.db.prepare("select name from products where id = ?").get(productId) as { name: string }).name, "Renamed crackers");
  const keptPrice = JSON.parse((handle.db.prepare("select payload from outbox where event_id = 'combined-price'").get() as { payload: string }).payload) as { payload: { centavos: number; confirm_zero: boolean } };
  assert.equal(keptPrice.payload.centavos, 1500);
  assert.equal(keptPrice.payload.confirm_zero, false);
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos, 1500);
  assert.equal((handle.db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number }).cost_centavos, 640);
  handle.close();
});
