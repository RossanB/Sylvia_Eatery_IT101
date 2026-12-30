import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openKiosk } from "../db.js";
import { CloudError, type CloudApi } from "../cloud.js";
import { runSync } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function kiosk() {
  return openKiosk({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b11-")), runtime: "test", migrationsDir: migrations });
}

function product(db: ReturnType<typeof kiosk>["db"]) {
  const id = crypto.randomUUID();
  db.prepare("insert into products (id, name, status, base_unit, record_version, selling_price_centavos) values (?, 'Crackers', 'active', 'piece', 1, 1000)").run(id);
  db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, 4, 1, 1)").run(id);
  return id;
}

function ready(db: ReturnType<typeof kiosk>["db"], deviceId: string) {
  db.prepare("update device_state set device_id = ?, generation = 1, bootstrap_completed = 1 where id = 1").run(deviceId);
}

function cloudFor(commands: Array<Record<string, unknown>>, acked: string[], generation = 1): CloudApi {
  return {
    snapshot: async () => { throw new Error("no snapshot"); },
    report: async () => ({ status: "healthy", generation, already_applied: [], voided: [] }),
    push: async () => ({ results: [] }),
    pull: async () => ({
      schema_version: 1, min_payload_version: 1, max_payload_version: 2, server_time: "2026-12-21T03:00:00.000Z",
      commands,
    }),
    ack: async (ids) => { acked.push(...ids); },
    lease: async () => null,
  };
}

test("an identical duplicate adjustment request is acknowledged and a contradictory duplicate is not", async () => {
  const handle = kiosk();
  const productId = product(handle.db);
  const requestId = crypto.randomUUID();
  handle.db.prepare("update device_state set bootstrap_completed = 1 where id = 1").run();
  const acked: string[] = [];
  const firstId = crypto.randomUUID();
  assert.equal(await runSync(handle.db, cloudFor([{
    id: firstId, cursor: 1, command_type: "adjustment_request", created_at: "2026-12-21T02:00:00.000Z", base_version: null,
    payload: { request_id: requestId, product_id: productId, quantity_delta: -2, note: "Authoritative" },
  }], acked), { force: true }), "ok");
  const identicalId = crypto.randomUUID();
  assert.equal(await runSync(handle.db, cloudFor([{
    id: identicalId, cursor: 2, command_type: "adjustment_request", created_at: "2026-12-21T02:01:00.000Z", base_version: null,
    payload: { request_id: requestId, product_id: productId, quantity_delta: -2, note: "Authoritative" },
  }], acked), { force: true }), "ok");
  assert.ok(acked.includes(identicalId));
  const conflictId = crypto.randomUUID();
  assert.equal(await runSync(handle.db, cloudFor([{
    id: conflictId, cursor: 3, command_type: "adjustment_request", created_at: "2026-12-21T02:02:00.000Z", base_version: null,
    payload: { request_id: requestId, product_id: productId, quantity_delta: -9, note: "Authoritative" },
  }], acked), { force: true }), "conflict");
  assert.equal(acked.includes(conflictId), false);
  assert.equal((handle.db.prepare("select quantity_delta from adjustment_requests where id = ?").get(requestId) as { quantity_delta: number }).quantity_delta, -2);
  handle.close();
});

test("an ineligible targeted command is skipped without acknowledgement and a later broadcast still applies", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  const productId = product(handle.db);
  ready(handle.db, deviceId);
  const acked: string[] = [];
  const targetedId = crypto.randomUUID();
  const priceId = crypto.randomUUID();
  const outcome = await runSync(handle.db, cloudFor([
    { id: targetedId, cursor: 1, command_type: "price_change", created_at: "2026-12-21T02:00:00.000Z", base_version: 1, audience_device_id: otherId, eligible: false, payload: {} },
    { id: priceId, cursor: 2, command_type: "price_change", created_at: "2026-12-21T02:01:00.000Z", base_version: 1, audience_device_id: null, eligible: true, payload: { product_id: productId, base_version: 1, record_version: 2, old_centavos: 1000, new_centavos: 1500, pos_task_id: priceId } },
  ], acked), { force: true });
  assert.equal(outcome, "ok");
  assert.equal((handle.db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number }).selling_price_centavos, 1500);
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(targetedId), undefined);
  assert.deepEqual(acked, [priceId]);
  assert.equal((handle.db.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
  handle.close();
});

test("a leftover ineligible acknowledgement is dropped instead of retrying forever", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  ready(handle.db, deviceId);
  const leftover = crypto.randomUUID();
  handle.db.prepare("insert into pending_acks (command_id, queued_at) values (?, ?)").run(leftover, "2026-12-21T02:00:00.000Z");
  const cloud: CloudApi = {
    ...cloudFor([], []),
    ack: async () => { throw new CloudError("command_ineligible", "unauthorized"); },
  };
  assert.equal(await runSync(handle.db, cloud, { force: true }), "ok");
  assert.equal((handle.db.prepare("select count(*) as n from pending_acks").get() as { n: number }).n, 0);
  handle.close();
});

test("a malformed revocation identity is not acknowledged as completed", async () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  ready(handle.db, deviceId);
  const acked: string[] = [];
  const revokeId = crypto.randomUUID();
  await runSync(handle.db, cloudFor([
    { id: revokeId, cursor: 1, command_type: "device_revoked", created_at: "2026-12-21T02:00:00.000Z", base_version: null, payload: { device_id: "not-a-device", generation: 1 } },
  ], acked), { force: true });
  assert.equal((handle.db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked, 0);
  assert.equal(handle.db.prepare("select 1 from inbox where id = ?").get(revokeId), undefined);
  assert.deepEqual(acked, []);
  handle.close();
});
