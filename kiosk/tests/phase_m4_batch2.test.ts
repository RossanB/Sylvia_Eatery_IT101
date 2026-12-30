import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openKiosk } from "../db.js";
import { applySnapshot } from "../sync.js";

const migrations = path.join(process.cwd(), "kiosk", "migrations");

function kiosk() {
  return openKiosk({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "sylvia-b2-")), runtime: "test", migrationsDir: migrations });
}

test("a snapshot stores a broadcast adjustment and skips a foreign targeted adjustment", () => {
  const handle = kiosk();
  const deviceId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  const productId = crypto.randomUUID();
  const broadcastId = crypto.randomUUID();
  const targetedId = crypto.randomUUID();
  applySnapshot(handle.db, {
    device_id: deviceId, generation: 1, last_applied_seq: 0, cursor: 0,
    products: [{ id: productId, name: "Crackers", status: "active", base_unit: "piece", track_stock: true, record_version: 1 }],
    adjustments: [
      { id: broadcastId, product_id: productId, quantity_delta: 2, note: "Broadcast", status: "waiting", audience_device_id: null },
      { id: targetedId, product_id: productId, quantity_delta: -1, note: "Targeted elsewhere", status: "waiting", audience_device_id: otherId },
    ],
  });
  assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where id = ?").get(broadcastId) as { n: number }).n, 1);
  assert.equal((handle.db.prepare("select count(*) as n from adjustment_requests where id = ?").get(targetedId) as { n: number }).n, 0);
  handle.close();
});
