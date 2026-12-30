import { CloudError, type CloudApi } from "./cloud.js";
import { eventHash } from "./canonical.js";
import { LedgerError, recordTrustedSync } from "./ledger.js";
import { assertRecoveryMutation, clearRecoveryHoldCoverage, recordRecoveryHoldCoverage } from "./recovery-holds.js";

type Row = Record<string, unknown>;
type Snapshot = {
  error?: string;
  device_id: string;
  generation: number;
  last_applied_seq: number;
  cursor: number;
  server_time?: string;
  products?: Row[];
  balances?: Row[];
  batches?: Row[];
  movements?: Row[];
  reversals?: Row[];
  counts?: Row[];
  costs?: Row[];
  cost_history?: Row[];
  price_history?: Row[];
  shifts?: Row[];
  breaks?: Row[];
  attendance_events?: Row[];
  corrections?: Row[];
  employees?: Row[];
  pos_tasks?: Row[];
  adjustments?: Row[];
  leases?: Row[];
  consumptions?: Row[];
  compatibility?: Row;
};
type Command = { id: string; cursor: number; command_type: string; payload: Row; base_version: number | null; created_at?: string; audience_device_id?: string | null; eligible?: boolean };
type Outcome = "applied" | "conflict" | "stop";
export type SyncOutcome = "ok" | "network" | "unauthorized" | "unconfigured" | "held" | "rejected" | "conflict" | "incompatible" | "revoked" | "busy";

const securityTypes = new Set(["credential_epoch_changed", "device_revoked", "employee_upsert"]);
const voidableEvents = new Set(["stock_receipt", "stock_damage", "stock_spoilage", "stock_supplier_return", "stock_manual_removal"]);
const acceptableCommands = new Set(["price_change", "cost_change", "product_upsert", "draft_upsert"]);
const allowlist = new Set([
  "product_upsert", "price_change", "cost_change", "draft_upsert", "import_row_reviewed", "employee_upsert",
  "credential_epoch_changed", "device_revoked", "attendance_correction", "count_decision", "adjustment_request",
  "restock_checkoff", "pos_task_created",
]);

let current: Promise<SyncOutcome> | null = null;

function text(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function flag(value: unknown): number {
  return value === true || value === 1 || value === "true" ? 1 : 0;
}

function skuNumber(sku: string): number | null {
  const match = /^SYL-(\d{5})$/.exec(sku);
  return match ? Number(match[1]) : null;
}

export function syncBanner(db: KioskSqlite): string {
  const device = db.prepare("select fence_status, sync_phase, last_successful_sync_at, revoked from device_state where id = 1").get() as {
    fence_status: string; sync_phase: string; last_successful_sync_at: string | null; revoked: number;
  };
  const pending = (db.prepare("select count(*) as n from outbox where status = 'pending' and generation = (select generation from device_state where id = 1)").get() as { n: number }).n;
  const waiting = `${pending} ${pending === 1 ? "event is" : "events are"} waiting to sync.`;
  if (device.revoked || device.sync_phase === "revoked") return "This kiosk is revoked. Reading continues until current sign-in verifiers expire.";
  if (device.fence_status === "hold") return "This kiosk is in a fencing hold. Pending events stay here until they are reconciled.";
  const holds = db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'recovery_holds'").get() as { present: number } | undefined;
  if (holds && (db.prepare("select count(*) as n from recovery_holds").get() as { n: number }).n > 0) {
    return "A generation recovery hold is waiting for an administrator.";
  }
  if (device.sync_phase === "incompatible") return "This kiosk version cannot synchronize.";
  if (device.sync_phase === "unconfigured") return `This kiosk has no device credential. ${waiting}`;
  if (device.sync_phase === "unauthorized") return `This kiosk could not sign in to the cloud. ${waiting}`;
  if (device.sync_phase === "conflict") return `A conflict is waiting. ${waiting}`;
  if (device.sync_phase === "rejected") return `The oldest pending event was rejected. ${waiting}`;
  if (device.sync_phase === "unavailable") return `The cloud is unavailable. ${waiting}`;
  if (device.sync_phase === "running") return "Sync is in progress.";
  const success = device.last_successful_sync_at ? ` Last success ${manilaStamp(device.last_successful_sync_at)}.` : "";
  return `Saved on this computer. ${waiting}${success}`;
}

function manilaStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }).format(date);
}

function parsedRecord(raw: string | null): Row | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
  } catch {
    return null;
  }
}

function recordPayload(value: Row): Row {
  return value.payload && typeof value.payload === "object" && !Array.isArray(value.payload) ? value.payload as Row : value;
}

function isCostRecord(value: Row): boolean {
  const payload = recordPayload(value);
  return value.command_type === "cost_change" || value.type === "cost_change" || payload.type === "cost_change";
}

function pesoText(value: unknown): string {
  if (value === null || value === undefined) return "not set";
  return typeof value === "number" && Number.isInteger(value) ? new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value / 100) : "not set";
}

function summarizeRecord(raw: string | null, role: "admin" | "staff"): string | null {
  const value = parsedRecord(raw);
  if (!value) return null;
  if (isCostRecord(value)) return role === "admin" ? `Purchase cost ${pesoText(recordPayload(value).old_centavos)} → ${pesoText(recordPayload(value).new_centavos ?? recordPayload(value).centavos)}` : "Purchase cost stays private.";
  const payload = recordPayload(value);
  if (value.command_type === "price_change" || value.type === "price_change" || payload.new_centavos !== undefined || payload.centavos !== undefined || payload.selling_price_centavos !== undefined) {
    const next = payload.new_centavos ?? payload.centavos ?? payload.selling_price_centavos;
    const previous = payload.old_centavos;
    return previous !== undefined ? `Selling price ${pesoText(previous)} → ${pesoText(next)}` : `Selling price ${pesoText(next)}`;
  }
  if (typeof payload.name === "string" && payload.name.trim()) return `Name ${payload.name.trim()}`;
  if (typeof value.name === "string" && value.name.trim()) return `Name ${value.name.trim()}`;
  return null;
}

export function describeConflictValues(localValue: string | null, remoteValue: string | null, role: "admin" | "staff"): { localSummary: string | null; remoteSummary: string | null; commandType: string | null } {
  const remote = parsedRecord(remoteValue);
  return {
    localSummary: summarizeRecord(localValue, role),
    remoteSummary: summarizeRecord(remoteValue, role),
    commandType: remote && typeof remote.command_type === "string" ? remote.command_type : null,
  };
}

function localBusiness(db: KioskSqlite): boolean {
  for (const table of ["outbox", "products", "identities", "stock_movements", "attendance_shifts", "count_submissions"]) {
    if ((db.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n > 0) return true;
  }
  return false;
}

function installLease(db: KioskSqlite, lease: Row, consumptions: Row[], deviceId: string, generation: number): boolean {
  const start = Number(lease.range_start);
  const end = Number(lease.range_end);
  const leaseGeneration = Number(lease.generation);
  const leaseDevice = text(lease.device_id);
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || leaseGeneration !== generation) return false;
  if (leaseDevice && leaseDevice !== deviceId) return false;
  const used = new Set(consumptions.map((row) => skuNumber(text(row.sku))).filter((value): value is number => value !== null));
  let next = start;
  while (next <= end && used.has(next)) next += 1;
  if (next > end) return false;
  const existing = db.prepare("select next_value from sku_lease where range_start = ? and range_end = ?").get(start, end) as { next_value: number } | undefined;
  const forward = existing ? Math.max(existing.next_value, next) : next;
  if (forward > end) return false;
  if (!existing) {
    db.prepare("insert into sku_lease (range_start, range_end, next_value, device_id, generation) values (?, ?, ?, ?, ?)").run(start, end, forward, deviceId, generation);
  } else {
    db.prepare("update sku_lease set next_value = ?, device_id = ?, generation = ? where range_start = ? and range_end = ?").run(forward, deviceId, generation, start, end);
  }
  for (const row of consumptions) {
    const number = skuNumber(text(row.sku));
    if (number === null || number < start || number > end) continue;
    if (row.product_id) {
      db.prepare("insert into sku_consumed (sku, product_id, consumed_at, generation) values (?, ?, ?, ?) on conflict (sku) do update set generation = excluded.generation").run(
        text(row.sku), text(row.product_id), text(row.consumed_at) || new Date().toISOString(), Number(row.generation ?? generation),
      );
    }
  }
  return true;
}

export function applySnapshot(db: KioskSqlite, snapshot: Snapshot): void {
  const marker = db.prepare("select bootstrap_completed from device_state where id = 1").get() as { bootstrap_completed: number };
  if (marker.bootstrap_completed === 1 || localBusiness(db)) throw new Error("This kiosk already has local records.");
  if (!snapshot.device_id || snapshot.error) throw new Error("The snapshot did not include this device.");
  const compatibility = snapshot.compatibility;
  if (compatibility && (Number(compatibility.schema_version) !== 1 || Number(compatibility.min_payload_version) > 2 || Number(compatibility.max_payload_version) < 2)) {
    throw new CloudError("This kiosk version cannot synchronize.", "incompatible");
  }
  const databaseId = crypto.randomUUID();
  db.transaction(() => {
    clearBusiness(db);
    for (const person of snapshot.employees ?? []) {
      if (person.role !== "admin" && person.role !== "staff") throw new Error("The snapshot has an invalid employee role.");
      db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, ?, ?, ?, ?, ?, 0, ?)")
        .run(person.profile_id, `person-${person.profile_id}`, text(person.display_name) || "Employee", person.role, person.employee_id, Number(person.credential_epoch ?? 1), person.disabled ? 0 : 1);
    }
    for (const product of snapshot.products ?? []) {
      db.prepare(`insert into products (id, sku, name, status, base_unit, track_stock, selling_price_centavos, barcode, source_label, record_version, category, review_note)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        product.id, product.sku ?? null, product.name, product.status, product.base_unit, flag(product.track_stock),
        product.selling_price_centavos ?? null, product.barcode ?? null, product.source_label ?? null, Number(product.record_version ?? 1),
        product.category ?? null, product.review_note ?? null,
      );
      db.prepare("insert into stock_reconcile (product_id) values (?)").run(product.id);
    }
    for (const balance of snapshot.balances ?? []) {
      db.prepare("insert into stock_balances (product_id, quantity, has_baseline, inventory_revision) values (?, ?, ?, ?) on conflict(product_id) do update set quantity = excluded.quantity, has_baseline = excluded.has_baseline, inventory_revision = excluded.inventory_revision")
        .run(balance.product_id, balance.quantity ?? null, flag(balance.has_baseline), Number(balance.inventory_revision ?? 0));
    }
    for (const batch of snapshot.batches ?? []) {
      db.prepare("insert into stock_batches (id, product_id, quantity, expires_on, blocked, created_at) values (?, ?, ?, ?, ?, ?)").run(
        batch.id, batch.product_id, batch.quantity, batch.expires_on ?? null, flag(batch.blocked), text(batch.created_at),
      );
    }
    for (const movement of snapshot.movements ?? []) {
      db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        movement.id, movement.event_id, movement.product_id, movement.movement_type, movement.quantity, movement.direction,
        movement.note ?? null, movement.batch_id ?? null, flag(movement.affects_balance), text(movement.created_at),
      );
    }
    for (const reversal of snapshot.reversals ?? []) {
      db.prepare("insert into stock_reversals (original_movement_id, reversal_movement_id, reversal_event_id) values (?, ?, ?)").run(
        reversal.original_movement_id, reversal.reversal_movement_id, reversal.reversal_event_id,
      );
    }
    db.prepare("delete from stock_reconcile").run();
    for (const count of snapshot.counts ?? []) {
      const linked = (snapshot.movements ?? []).find((movement) => movement.event_id && movement.event_id === count.origin_event_id);
      db.prepare(`insert into count_submissions (id, product_id, counted, inventory_revision, status, batch_id, movement_id, submitter_id, created_at, reason, reviewer_id, decided_at, origin_event_id, confirm_zero)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        count.id, count.product_id, count.counted, count.inventory_revision, count.status, count.batch_id ?? null,
        text(count.movement_id) || text(linked?.id) || null, text(count.submitter_id) || text(snapshot.device_id), text(count.created_at), count.reason ?? null, count.reviewer_id ?? null,
        text(count.decided_at) || null, count.origin_event_id ?? null, count.confirm_zero === true || count.confirm_zero === 1 ? 1 : 0,
      );
    }
    for (const cost of snapshot.costs ?? []) db.prepare("insert into product_costs (product_id, cost_centavos) values (?, ?)").run(cost.product_id, cost.cost_centavos);
    for (const cost of snapshot.cost_history ?? []) {
      db.prepare("insert into cost_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
        cost.id, cost.product_id, cost.old_centavos ?? null, cost.new_centavos ?? null, text(cost.actor_id) || text(snapshot.device_id), text(cost.created_at),
      );
    }
    for (const price of snapshot.price_history ?? []) {
      db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
        price.id, price.product_id, price.old_centavos ?? null, price.new_centavos ?? null, text(price.actor_id) || text(snapshot.device_id), text(price.created_at),
      );
    }
    for (const shift of snapshot.shifts ?? []) {
      db.prepare("insert into attendance_shifts (id, employee_id, clock_in, clock_out, record_version) values (?, ?, ?, ?, ?)").run(shift.id, shift.employee_id, text(shift.clock_in), text(shift.clock_out) || null, Number(shift.record_version ?? 1));
    }
    for (const item of snapshot.breaks ?? []) db.prepare("insert into attendance_breaks (id, shift_id, started_at, ended_at) values (?, ?, ?, ?)").run(item.id, item.shift_id, text(item.started_at), text(item.ended_at) || null);
    for (const event of snapshot.attendance_events ?? []) {
      db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values (?, ?, ?, ?, ?)").run(event.id, event.shift_id, event.employee_id, event.event_type, text(event.occurred_at));
    }
    for (const correction of snapshot.corrections ?? []) {
      db.prepare("insert into attendance_corrections (id, shift_id, reason, previous_clock_in, previous_clock_out, created_at) values (?, ?, ?, ?, ?, ?)").run(
        correction.id, correction.shift_id, text(correction.reason), text(correction.previous_clock_in), text(correction.previous_clock_out) || null, text(correction.created_at),
      );
    }
    for (const task of snapshot.pos_tasks ?? []) db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, ?)").run(task.id, task.product_id, task.status);
    for (const request of snapshot.adjustments ?? []) {
      const audience = text(request.audience_device_id);
      if (audience && audience !== text(snapshot.device_id)) continue;
      db.prepare("insert into adjustment_requests (id, product_id, quantity_delta, note, status) values (?, ?, ?, ?, ?) on conflict (id) do nothing").run(request.id, request.product_id, request.quantity_delta, text(request.note), text(request.status) || "waiting");
    }
    for (const lease of snapshot.leases ?? []) {
      if (Number(lease.generation) !== Number(snapshot.generation)) continue;
      if (!installLease(db, lease, snapshot.consumptions ?? [], text(snapshot.device_id), Number(snapshot.generation))) {
        throw new Error("The snapshot lease cannot be used.");
      }
    }
    const cursor = String(snapshot.cursor ?? 0);
    const appliedSeq = Number(snapshot.last_applied_seq ?? 0);
    db.prepare("insert into command_cursors (name, cursor) values ('main', ?) on conflict(name) do update set cursor = excluded.cursor").run(cursor);
    db.prepare(`update device_state set device_id = ?, generation = ?, bootstrap_completed = 1, database_id = ?, fence_status = 'unknown',
      security_cursor = ?, last_allocated_seq = case when last_allocated_seq < ? then ? else last_allocated_seq end,
      acknowledged_seq = ?, import_identity_complete = 0 where id = 1`).run(
      snapshot.device_id, snapshot.generation, databaseId, cursor, appliedSeq, appliedSeq, appliedSeq,
    );
  }).immediate();
}

function clearBusiness(db: KioskSqlite): void {
  for (const table of ["sessions", "offline_verifiers", "credential_secrets", "security_commands", "pending_acks", "sync_conflicts", "reconciliation_audit", "import_reviews", "adjustment_requests", "attendance_events", "attendance_breaks", "attendance_corrections", "attendance_shifts", "price_history", "product_costs", "cost_history", "stock_reversals", "stock_movements", "stock_batches", "count_submissions", "pos_tasks", "stock_balances", "product_aliases", "product_units", "sku_consumed", "sku_lease", "draft_identity_evidence", "products", "identities", "inbox"]) {
    db.prepare(`delete from ${table}`).run();
  }
}

function phase(db: KioskSqlite, name: string, error: string | null = null): void {
  db.prepare("update device_state set sync_phase = ?, sync_error = ? where id = 1").run(name, error);
}

function postpone(db: KioskSqlite): void {
  const head = db.prepare("select attempts from outbox where status = 'pending' and generation = (select generation from device_state where id = 1) order by device_seq limit 1").get() as { attempts: number } | undefined;
  if (!head) return;
  const wait = Math.min(1000 * 2 ** Math.min(head.attempts, 8), 300_000);
  db.prepare("update outbox set attempts = attempts + 1, next_retry_at = ? where status = 'pending' and generation = (select generation from device_state where id = 1)").run(new Date(Date.now() + wait).toISOString());
}

export async function runSync(db: KioskSqlite, cloud: CloudApi | null, options: { force?: boolean } = {}): Promise<SyncOutcome> {
  if (current) return current;
  current = runOnce(db, cloud, options).finally(() => { current = null; });
  return current;
}

async function runOnce(db: KioskSqlite, cloud: CloudApi | null, options: { force?: boolean }): Promise<SyncOutcome> {
  if (!cloud) {
    phase(db, "unconfigured", "This kiosk has no device credential.");
    return "unconfigured";
  }
  if (!options.force) {
    const waiting = db.prepare("select next_retry_at from outbox where status = 'pending' and generation = (select generation from device_state where id = 1) and next_retry_at is not null order by device_seq limit 1").get() as { next_retry_at: string } | undefined;
    if (waiting && Date.parse(waiting.next_retry_at) > Date.now()) return "network";
  }
  phase(db, "running", null);
  try {
    await bootstrap(db, cloud);
    const report = await fence(db, cloud);
    if (report.status === "healthy") {
      await pushPending(db, cloud);
      await pullCommands(db, cloud);
    }
    const device = db.prepare("select sync_phase, fence_status, revoked from device_state where id = 1").get() as { sync_phase: string; fence_status: string; revoked: number };
    if (device.revoked || device.sync_phase === "revoked") return "revoked";
    if (device.sync_phase === "incompatible") return "incompatible";
    if (device.fence_status === "hold") return "held";
    if (device.sync_phase === "conflict") return "conflict";
    if (device.sync_phase === "rejected") return "rejected";
    return "ok";
  } catch (error) {
    const kind = error instanceof CloudError ? error.kind : "network";
    if (kind === "held") db.prepare("update device_state set fence_status = 'hold', sync_phase = 'idle', sync_error = ? where id = 1").run(error instanceof Error ? error.message : "hold");
    else if (kind === "unauthorized") phase(db, "unauthorized", "This kiosk could not sign in to the cloud.");
    else if (kind === "revoked") {
      db.prepare("update device_state set revoked = 1, sync_phase = 'revoked', fence_status = 'hold' where id = 1").run();
    } else if (kind === "incompatible") phase(db, "incompatible", "This kiosk version cannot synchronize.");
    else if (kind === "rejected") phase(db, "rejected", error instanceof Error ? error.message : "The cloud rejected the request.");
    else {
      postpone(db);
      phase(db, "unavailable", "The cloud is unavailable.");
    }
    if (kind === "network") return "network";
    if (kind === "unauthorized" || kind === "revoked" || kind === "incompatible" || kind === "rejected" || kind === "held") return kind;
    return "network";
  } finally {
    db.prepare("update device_state set sync_phase = 'idle' where id = 1 and sync_phase = 'running'").run();
  }
}

type SnapshotHold = { entered: () => void; released: Promise<void> };

let snapshotWindow: { afterFetch: SnapshotHold; afterApply: SnapshotHold } | null = null;

export function armSnapshotWindow(): { fetched: Promise<void>; applied: Promise<void>; releaseFetch: () => void; releaseApply: () => void } {
  let resolveFetched: () => void = () => undefined;
  let resolveApplied: () => void = () => undefined;
  let resolveFetch: () => void = () => undefined;
  let resolveApply: () => void = () => undefined;
  const fetched = new Promise<void>((resolve) => { resolveFetched = resolve; });
  const applied = new Promise<void>((resolve) => { resolveApplied = resolve; });
  const fetchReleased = new Promise<void>((resolve) => { resolveFetch = resolve; });
  const applyReleased = new Promise<void>((resolve) => { resolveApply = resolve; });
  snapshotWindow = {
    afterFetch: { entered: resolveFetched, released: fetchReleased },
    afterApply: { entered: resolveApplied, released: applyReleased },
  };
  return { fetched, applied, releaseFetch: () => resolveFetch(), releaseApply: () => resolveApply() };
}

export function clearSnapshotWindow(): void {
  snapshotWindow = null;
}

async function bootstrap(db: KioskSqlite, cloud: CloudApi): Promise<void> {
  const marker = db.prepare("select bootstrap_completed from device_state where id = 1").get() as { bootstrap_completed: number };
  if (marker.bootstrap_completed === 1 || localBusiness(db)) return;
  const snapshot = await cloud.snapshot() as Snapshot;
  const hold = process.env.SYLVIA_KIOSK_RUNTIME === "test" && process.env.SYLVIA_SYNC_FAULT === "during-snapshot" ? snapshotWindow : null;
  if (hold) {
    hold.afterFetch.entered();
    await hold.afterFetch.released;
  }
  applySnapshot(db, snapshot);
  if (hold) {
    hold.afterApply.entered();
    await hold.afterApply.released;
    snapshotWindow = null;
  }
}

function testFault(point: string): void {
  if (process.env.SYLVIA_KIOSK_RUNTIME !== "test" || process.env.SYLVIA_SYNC_FAULT !== point) return;
  process.exit(86);
}

function acknowledged(db: KioskSqlite): number {
  return (db.prepare("select acknowledged_seq as n from device_state where id = 1").get() as { n: number }).n;
}

function advanceAcknowledged(db: KioskSqlite, seq: number): void {
  const currentSeq = acknowledged(db);
  if (seq === currentSeq + 1) db.prepare("update device_state set acknowledged_seq = ? where id = 1").run(seq);
}

function proofMatches(device: { device_id: string; generation: number }, local: { event_id: string; device_seq: number; payload: string }, item: Row): boolean {
  let envelope: Row;
  try { envelope = JSON.parse(local.payload) as Row; } catch { return false; }
  return item.event_id === local.event_id
    && item.device_id === device.device_id
    && item.device_id === envelope.device_id
    && Number(item.generation) === Number(device.generation)
    && Number(item.generation) === Number(envelope.generation)
    && Number(item.device_seq) === Number(local.device_seq)
    && Number(item.device_seq) === Number(envelope.device_seq)
    && item.payload_hash === eventHash(envelope);
}

function holdVoid(db: KioskSqlite, eventId: string, payload: string): void {
  db.prepare("update outbox set status = 'void_confirmed', cloud_void_confirmed = 1, rejection_reason = 'voided', next_retry_at = null where event_id = ? and status in ('pending', 'rejected', 'conflict')").run(eventId);
  const open = db.prepare("select id from sync_conflicts where event_id = ? and status = 'open'").get(eventId) as { id: string } | undefined;
  if (!open) {
    db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, null, 'sequence_void', ?, null, 'open', ?)").run(
      crypto.randomUUID(), eventId, payload, new Date().toISOString(),
    );
  } else {
    db.prepare("update sync_conflicts set reason = 'sequence_void', local_value = ? where id = ? and status = 'open'").run(payload, open.id);
  }
}

const reversibleEvents = new Set([
  "stock_receipt", "stock_production", "stock_damage", "stock_spoilage", "stock_supplier_return", "stock_manual_removal",
  "stock_opening", "stock_count_adjustment",
]);

type RecoveryEvent = {
  event_id: string;
  device_seq: number;
  generation: number;
  event_type: string;
  payload: string;
  payload_hash: string | null;
  status: string;
  rejection_reason: string | null;
  cloud_void_confirmed: number;
};

type CloudOutcome = { event_id: string; outcome: string; payload_hash: string | null; reason: string | null };

function unfinishedOldEvents(db: KioskSqlite, generation: number): RecoveryEvent[] {
  return db.prepare(`
    select event_id, device_seq, generation, event_type, payload, payload_hash, status, rejection_reason, cloud_void_confirmed
    from outbox
    where generation < ? and status not in ('synced', 'voided')
    order by generation desc, device_seq desc
  `).all(generation) as RecoveryEvent[];
}

function eventPayloadHash(row: RecoveryEvent): string {
  if (row.payload_hash) return row.payload_hash;
  return eventHash(JSON.parse(row.payload) as Row);
}

function alreadyReconciled(db: KioskSqlite, eventId: string): boolean {
  return Boolean(db.prepare("select 1 from recovery_reconciliations where event_id = ?").get(eventId));
}

function recordReconciliation(db: KioskSqlite, row: RecoveryEvent, outcome: string, action: string): void {
  db.prepare(`
    insert into recovery_reconciliations (event_id, generation, outcome, action, created_at)
    values (?, ?, ?, ?, ?)
    on conflict(event_id) do update set outcome = excluded.outcome, action = excluded.action
  `).run(row.event_id, row.generation, outcome, action, new Date().toISOString());
}

function openRecoveryHold(db: KioskSqlite, row: RecoveryEvent, reason: string): void {
  db.prepare(`
    insert into recovery_holds (event_id, generation, event_type, product_id, employee_id, reason, created_at)
    values (?, ?, ?, null, null, ?, ?)
    on conflict(event_id) do update set reason = excluded.reason
  `).run(row.event_id, row.generation, row.event_type, reason, new Date().toISOString());
  const ids = recordRecoveryHoldCoverage(db, row.event_id, row.event_type, row.payload);
  if (!db.prepare("select 1 from sync_conflicts where event_id = ? and status = 'open'").get(row.event_id)) {
    db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'generation_recovery_hold', ?, null, 'open', ?)").run(
      crypto.randomUUID(), row.event_id, ids.productId, row.payload, new Date().toISOString(),
    );
  }
}

function clearRecoveryHold(db: KioskSqlite, eventId: string): void {
  clearRecoveryHoldCoverage(db, eventId);
  db.prepare("delete from recovery_holds where event_id = ?").run(eventId);
  db.prepare("update sync_conflicts set status = 'reconciled' where event_id = ? and status = 'open' and reason = 'generation_recovery_hold'").run(eventId);
}

function laterDependentMovement(db: KioskSqlite, productId: string, row: RecoveryEvent): boolean {
  const currentGeneration = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
  return Boolean(db.prepare(`
    select 1
    from stock_movements later
    join outbox later_event on later_event.event_id = later.event_id
    where later.product_id = ?
      and later.event_id <> ?
      and later.affects_balance = 1
      and later.movement_type <> 'reversal'
      and not exists (select 1 from stock_reversals reversed where reversed.original_movement_id = later.id)
      and (
        later_event.generation > ?
        or (later_event.generation = ? and later_event.device_seq > ?)
        or (later_event.generation = ? and ? > ?)
      )
    limit 1
  `).get(productId, row.event_id, row.generation, row.generation, row.device_seq, currentGeneration, currentGeneration, row.generation));
}

function reverseLocalEvent(db: KioskSqlite, row: RecoveryEvent): boolean {
  let envelope: Row;
  try { envelope = JSON.parse(row.payload) as Row; } catch { return false; }
  if (!reversibleEvents.has(String(envelope.type))) return false;
  const movements = db.prepare("select id, product_id, quantity, direction, batch_id, affects_balance from stock_movements where event_id = ?").all(row.event_id) as Array<{
    id: string; product_id: string; quantity: number; direction: string; batch_id: string | null; affects_balance: number;
  }>;
  if (movements.length === 0) return false;
  if (movements.every((movement) => movement.direction === "note" || movement.affects_balance !== 1) && String(envelope.type) === "stock_count_adjustment") return false;
  if (movements.every((movement) => Boolean(db.prepare("select 1 from stock_reversals where original_movement_id = ?").get(movement.id)))) return true;
  const revisions = new Map<string, number>();
  for (const movement of movements) {
    if (!movement.affects_balance || revisions.has(movement.product_id)) continue;
    const balance = db.prepare("select inventory_revision from stock_balances where product_id = ?").get(movement.product_id) as { inventory_revision: number } | undefined;
    if (!balance) throw new Error("held");
    revisions.set(movement.product_id, balance.inventory_revision);
  }
  for (const movement of movements) {
    if (db.prepare("select 1 from stock_reversals where original_movement_id = ?").get(movement.id)) continue;
    if (movement.affects_balance && laterDependentMovement(db, movement.product_id, row)) throw new Error("held");
    if (movement.direction === "set") {
      const later = db.prepare(`
        select 1 from stock_movements later
        where later.product_id = ? and later.event_id is not null and later.event_id <> ?
          and not exists (select 1 from stock_reversals reversed where reversed.original_movement_id = later.id)
          and later.movement_type <> 'reversal'
        limit 1
      `).get(movement.product_id, row.event_id);
      if (later) throw new Error("held");
      if (movement.batch_id) db.prepare("update stock_batches set quantity = 0 where id = ? and product_id = ?").run(movement.batch_id, movement.product_id);
      db.prepare("update stock_balances set quantity = null, has_baseline = 0 where product_id = ?").run(movement.product_id);
    } else if (movement.direction === "in" || movement.direction === "out") {
      const delta = movement.direction === "in" ? -movement.quantity : movement.quantity;
      adjustStock(db, movement, delta);
    } else if (movement.affects_balance) {
      throw new Error("held");
    }
    const reversalId = crypto.randomUUID();
    const reverseDelta = movement.direction === "in" || movement.direction === "set" ? -movement.quantity : movement.quantity;
    db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, ?, 'reversal', ?, ?, 'Generation recovery', ?, ?, ?)").run(
      reversalId, row.event_id, movement.product_id, movement.quantity, reverseDelta >= 0 ? "in" : "out", movement.batch_id, movement.affects_balance, new Date().toISOString(),
    );
    db.prepare("insert into stock_reversals (original_movement_id, reversal_movement_id, reversal_event_id) values (?, ?, ?)").run(movement.id, reversalId, row.event_id);
  }
  for (const [productId, before] of revisions) {
    if (before < 1) throw new Error("held");
    const released = db.prepare("update stock_balances set inventory_revision = inventory_revision - 1 where product_id = ? and inventory_revision = ?").run(productId, before) as { changes: number };
    if (released.changes !== 1) throw new Error("held");
    stockAgrees(db, productId);
    db.prepare("update count_submissions set status = 'stale' where product_id = ? and status in ('pending', 'approved')").run(productId);
  }
  const body = (envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {}) as Row;
  const submission = text(body.submission_id);
  if (submission) db.prepare("update count_submissions set status = 'stale' where id = ?").run(submission);
  writeAudit(db, row, row.payload, { reversed: true }, "Generation recovery reversed a local effect that the cloud did not keep.", "generation-recovery", movements, null);
  return true;
}

function reverseSupportedEvent(db: KioskSqlite, row: RecoveryEvent): boolean {
  db.exec("savepoint recovery_event");
  try {
    const reversed = reverseLocalEvent(db, row);
    if (!reversed) {
      db.exec("rollback to recovery_event");
      db.exec("release recovery_event");
      return false;
    }
    db.exec("release recovery_event");
    return true;
  } catch {
    db.exec("rollback to recovery_event");
    db.exec("release recovery_event");
    return false;
  }
}

async function readGenerationOutcomes(cloud: CloudApi, generation: number, rows: RecoveryEvent[]): Promise<Map<string, CloudOutcome>> {
  const outcomes = new Map<string, CloudOutcome>();
  if (rows.length === 0) return outcomes;
  if (!cloud.generationOutcomes) {
    for (const row of rows) outcomes.set(row.event_id, { event_id: row.event_id, outcome: "unknown", payload_hash: row.payload_hash, reason: "outcome_unavailable" });
    return outcomes;
  }
  try {
    const body = await cloud.generationOutcomes(generation, rows.map((row) => ({
      event_id: row.event_id,
      device_seq: row.device_seq,
      payload_hash: eventPayloadHash(row),
    })));
    const results = Array.isArray(body.results) ? body.results as Row[] : [];
    for (const item of results) {
      const eventId = text(item.event_id);
      if (!eventId) continue;
      outcomes.set(eventId, {
        event_id: eventId,
        outcome: text(item.outcome) || "unknown",
        payload_hash: text(item.payload_hash) || null,
        reason: text(item.reason) || null,
      });
    }
  } catch {
    for (const row of rows) outcomes.set(row.event_id, { event_id: row.event_id, outcome: "unknown", payload_hash: row.payload_hash, reason: "outcome_unavailable" });
  }
  for (const row of rows) {
    if (!outcomes.has(row.event_id)) outcomes.set(row.event_id, { event_id: row.event_id, outcome: "unknown", payload_hash: row.payload_hash, reason: "outcome_missing" });
  }
  return outcomes;
}

function applyRecoveryOutcome(db: KioskSqlite, row: RecoveryEvent, outcome: CloudOutcome): void {
  if (alreadyReconciled(db, row.event_id) && outcome.outcome !== "unknown") {
    if (outcome.outcome === "applied") {
      db.prepare("update outbox set status = 'synced', rejection_reason = null where event_id = ?").run(row.event_id);
      clearRecoveryHold(db, row.event_id);
    }
    return;
  }
  const hash = eventPayloadHash(row);
  db.prepare("update outbox set payload_hash = ? where event_id = ? and payload_hash is null").run(hash, row.event_id);
  if (outcome.outcome === "applied" && (!outcome.payload_hash || outcome.payload_hash === hash)) {
    db.prepare("update outbox set status = 'synced', rejection_reason = null where event_id = ?").run(row.event_id);
    noteSyncedClosing(db, row.payload);
    clearRecoveryHold(db, row.event_id);
    recordReconciliation(db, row, "applied", "kept");
    writeAudit(db, row, row.payload, { kept: true }, "Generation recovery kept a local effect that the cloud had already committed.", "generation-recovery", { status: row.status }, outcome.outcome);
    return;
  }
  if (outcome.outcome === "voided" || row.cloud_void_confirmed === 1 || row.status === "void_confirmed") {
    if (reverseSupportedEvent(db, row)) {
      db.prepare("update outbox set status = 'voided', cloud_void_confirmed = 1, rejection_reason = 'voided' where event_id = ?").run(row.event_id);
      clearRecoveryHold(db, row.event_id);
      recordReconciliation(db, row, "voided", "reversed");
      return;
    }
    db.prepare("update outbox set status = 'quarantined' where event_id = ? and status not in ('synced', 'voided')").run(row.event_id);
    openRecoveryHold(db, row, "void_unreconciled");
    return;
  }
  if (outcome.outcome === "missing" || outcome.outcome === "rejected") {
    if (reverseSupportedEvent(db, row)) {
      db.prepare("update outbox set status = 'quarantined' where event_id = ? and status not in ('synced', 'voided')").run(row.event_id);
      clearRecoveryHold(db, row.event_id);
      recordReconciliation(db, row, outcome.outcome, "reversed");
      return;
    }
    db.prepare("update outbox set status = 'quarantined' where event_id = ? and status not in ('synced', 'voided')").run(row.event_id);
    openRecoveryHold(db, row, outcome.outcome === "rejected" ? "rejected_unreconciled" : "unsupported_effect");
    return;
  }
  db.prepare("update outbox set status = 'quarantined' where event_id = ? and status not in ('synced', 'voided')").run(row.event_id);
  openRecoveryHold(db, row, outcome.reason || outcome.outcome || "unknown_outcome");
}

async function adoptGeneration(db: KioskSqlite, cloud: CloudApi, generation: number): Promise<void> {
  const current = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
  const unfinished = unfinishedOldEvents(db, generation);
  const byGeneration = new Map<number, RecoveryEvent[]>();
  for (const row of unfinished) {
    const group = byGeneration.get(row.generation) ?? [];
    group.push(row);
    byGeneration.set(row.generation, group);
  }
  const outcomes = new Map<string, CloudOutcome>();
  for (const [oldGeneration, rows] of byGeneration) {
    const found = await readGenerationOutcomes(cloud, oldGeneration, rows);
    for (const [eventId, outcome] of found) outcomes.set(eventId, outcome);
  }
  testFault("recovery-before-commit");
  db.transaction(() => {
    const latest = unfinishedOldEvents(db, generation);
    for (const row of latest) {
      applyRecoveryOutcome(db, row, outcomes.get(row.event_id) ?? { event_id: row.event_id, outcome: "unknown", payload_hash: row.payload_hash, reason: "outcome_missing" });
    }
    db.prepare("update outbox set status = 'quarantined' where generation < ? and status not in ('synced', 'voided', 'quarantined')").run(generation);
    if (current !== generation) {
      db.prepare("update device_state set generation = ?, last_allocated_seq = 0, acknowledged_seq = 0, fence_status = 'unknown', sync_error = null where id = 1").run(generation);
    }
  }).immediate();
}

async function reconcileOutstandingOldEffects(db: KioskSqlite, cloud: CloudApi): Promise<void> {
  const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
  const rows = unfinishedOldEvents(db, generation).filter((row) => !alreadyReconciled(db, row.event_id) || Boolean(db.prepare("select 1 from recovery_holds where event_id = ?").get(row.event_id)));
  if (rows.length === 0) return;
  const byGeneration = new Map<number, RecoveryEvent[]>();
  for (const row of rows) {
    const group = byGeneration.get(row.generation) ?? [];
    group.push(row);
    byGeneration.set(row.generation, group);
  }
  const outcomes = new Map<string, CloudOutcome>();
  for (const [oldGeneration, group] of byGeneration) {
    const found = await readGenerationOutcomes(cloud, oldGeneration, group);
    for (const [eventId, outcome] of found) outcomes.set(eventId, outcome);
  }
  db.transaction(() => {
    for (const row of rows) {
      applyRecoveryOutcome(db, row, outcomes.get(row.event_id) ?? { event_id: row.event_id, outcome: "unknown", payload_hash: row.payload_hash, reason: "outcome_missing" });
    }
  }).immediate();
}

async function fence(db: KioskSqlite, cloud: CloudApi): Promise<{ status: string; reason?: string }> {
  const device = db.prepare("select device_id, generation, acknowledged_seq, database_id from device_state where id = 1").get() as { device_id: string; generation: number; acknowledged_seq: number; database_id: string | null };
  const pending = db.prepare("select device_seq, event_id, payload, status from outbox where generation = ? and status in ('pending', 'rejected', 'conflict', 'void_confirmed') order by device_seq").all(device.generation) as Array<{ device_seq: number; event_id: string; payload: string; status: string }>;
  const oldest = pending[0]?.device_seq;
  const reported = oldest !== undefined && oldest <= device.acknowledged_seq ? oldest - 1 : device.acknowledged_seq;
  const described = pending.filter((row) => row.device_seq > reported).map((row) => {
    const hash = eventHash(JSON.parse(row.payload) as Row);
    db.prepare("update outbox set payload_hash = ? where event_id = ?").run(hash, row.event_id);
    return { device_seq: row.device_seq, event_id: row.event_id, payload_hash: hash };
  });
  const report = await cloud.report({ generation: device.generation, last_applied_seq: reported, database_id: device.database_id, schema_version: 1, pending: described });
  const status = text(report.status);
  if (status === "recover") {
    const issued = Number(report.generation);
    if (!Number.isInteger(issued) || issued !== device.generation + 1) {
      db.prepare("update device_state set fence_status = 'hold', sync_error = 'stale_generation' where id = 1").run();
      return { status: "hold", reason: "stale_generation" };
    }
    await adoptGeneration(db, cloud, issued);
    return fence(db, cloud);
  }
  if (status === "hold" || status === "incompatible") {
    db.prepare("update device_state set fence_status = 'hold', sync_phase = ?, sync_error = ? where id = 1").run(status === "incompatible" ? "incompatible" : "idle", text(report.reason) || status);
    return { status, reason: text(report.reason) };
  }
  if (text(report.device_id) && text(report.device_id) !== device.device_id) {
    db.prepare("update device_state set fence_status = 'hold', sync_error = 'device_identity' where id = 1").run();
    return { status: "hold", reason: "device_identity" };
  }
  const appliedIds = new Set((report.already_applied as string[] | undefined) ?? []);
  const voidedIds = new Set((report.voided as string[] | undefined) ?? []);
  db.transaction(() => {
    let seq = acknowledged(db);
    for (const row of pending) {
      if (appliedIds.has(row.event_id) && row.device_seq <= seq + 1) {
        db.prepare("update outbox set status = 'synced', rejection_reason = null where event_id = ? and status = 'pending'").run(row.event_id);
        noteSyncedClosing(db, row.payload);
        if (row.device_seq === seq + 1) {
          seq += 1;
          advanceAcknowledged(db, seq);
        }
      } else if (row.status === "void_confirmed" && row.device_seq === seq + 1) {
        if (voidedIds.has(row.event_id)) holdVoid(db, row.event_id, row.payload);
        break;
      } else if (voidedIds.has(row.event_id) && row.device_seq === seq + 1) {
        holdVoid(db, row.event_id, row.payload);
        break;
      } else break;
    }
  }).immediate();
  db.prepare("update device_state set fence_status = 'healthy', generation = ? where id = 1").run(Number(report.generation ?? device.generation));
  await reconcileOutstandingOldEffects(db, cloud);
  try {
    const lease = await cloud.lease();
    const consumed = Array.isArray(lease?.consumed) ? (lease.consumed as unknown[]).map((item) => typeof item === "string" ? { sku: item } : item as Row) : [];
    if (lease && !installLease(db, lease, consumed, device.device_id, Number(lease.generation ?? device.generation))) {
      db.prepare("update device_state set sync_error = 'sku_exhausted' where id = 1").run();
    }
  } catch (error) {
    if (!(error instanceof CloudError) || error.kind !== "rejected") throw error;
    db.prepare("update device_state set sync_error = ? where id = 1").run(error.message);
  }
  return { status: "healthy" };
}

async function pushPending(db: KioskSqlite, cloud: CloudApi): Promise<void> {
  const generation = (db.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
  const head = db.prepare("select status, event_id, device_seq from outbox where generation = ? and status not in ('synced', 'voided', 'quarantined') order by device_seq limit 1").get(generation) as { status: string; event_id: string; device_seq: number } | undefined;
  if (!head) return;
  if (head.status !== "pending") {
    phase(db, head.status === "void_confirmed" || head.status === "conflict" ? "conflict" : "rejected", head.status);
    return;
  }
  const rows = db.prepare("select event_id, device_seq, payload from outbox where generation = ? and status = 'pending' order by device_seq limit 20").all(generation) as Array<{ event_id: string; device_seq: number; payload: string }>;
  if (rows[0]?.event_id !== head.event_id) return;
  const device = db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const result = await cloud.push(rows.map((row) => JSON.parse(row.payload)));
  testFault("push-before-local-ack");
  db.transaction(() => {
    let seq = acknowledged(db);
    for (const [index, item] of (result.results ?? []).entries()) {
      const local = rows[index];
      if (!local || !proofMatches(device, local, item)) break;
      if ((item.status === "applied" || item.status === "duplicate") && Number(item.device_seq) <= seq + 1) {
        db.prepare("update outbox set status = 'synced', rejection_reason = null, next_retry_at = null, payload_hash = ? where event_id = ? and status = 'pending'").run(item.payload_hash, item.event_id);
        noteSyncedClosing(db, local.payload);
        if (Number(item.device_seq) === seq + 1) {
          seq += 1;
          advanceAcknowledged(db, seq);
        }
      } else if (item.status === "voided" && Number(item.device_seq) === seq + 1) {
        holdVoid(db, local.event_id, local.payload);
        phase(db, "conflict", "sequence_void");
        break;
      } else if (item.status === "rejected" || item.status === "conflict") {
        db.prepare("update outbox set status = ?, rejection_reason = ?, next_retry_at = null, payload_hash = ? where event_id = ? and status = 'pending'").run(item.status, item.reason ?? item.status, item.payload_hash, item.event_id);
        phase(db, item.status === "conflict" ? "conflict" : "rejected", item.reason ?? item.status);
        if (!db.prepare("select 1 from sync_conflicts where event_id = ? and status = 'open'").get(item.event_id)) {
          db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, ?, ?, null, 'open', ?)").run(
            crypto.randomUUID(), item.event_id, null, item.reason ?? item.status, local.payload, new Date().toISOString(),
          );
        }
        break;
      } else break;
    }
  }).immediate();
}

async function flushAcks(db: KioskSqlite, cloud: CloudApi): Promise<void> {
  const ids = (db.prepare("select command_id from pending_acks").all() as Array<{ command_id: string }>).map((row) => row.command_id);
  if (ids.length === 0) return;
  const remove = db.prepare("delete from pending_acks where command_id = ?");
  try {
    await cloud.ack(ids);
    for (const id of ids) remove.run(id);
    return;
  } catch (error) {
    for (const id of ids) {
      try {
        await cloud.ack([id]);
        remove.run(id);
      } catch (itemError) {
        if (itemError instanceof CloudError && itemError.kind === "network") throw itemError;
        const known = db.prepare("select 1 from inbox where id = ?").get(id);
        if (!known) {
          remove.run(id);
          continue;
        }
        throw itemError;
      }
    }
    if (error instanceof CloudError && error.kind === "network") throw error;
  }
}

async function pullCommands(db: KioskSqlite, cloud: CloudApi): Promise<void> {
  await flushAcks(db, cloud);
  const securityCursor = Number((db.prepare("select security_cursor from device_state where id = 1").get() as { security_cursor: string }).security_cursor);
  const mainCursor = Number((db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string } | undefined)?.cursor ?? 0);
  const body = await cloud.pull(Math.min(securityCursor, mainCursor));
  const device = db.prepare("select device_id from device_state where id = 1").get() as { device_id: string };
  if (Number(body.schema_version) !== 1 || Number(body.min_payload_version ?? 1) > 2 || Number(body.max_payload_version ?? 2) < 2) {
    phase(db, "incompatible", "schema_version");
    return;
  }
  if (text(body.device_id) && text(body.device_id) !== device.device_id) {
    phase(db, "incompatible", "device_identity");
    return;
  }
  const commands = (body.commands as Command[] | undefined) ?? [];
  let securityOk = true;
  for (const command of commands.filter((item) => securityTypes.has(item.command_type) && item.cursor > securityCursor)) {
    if (!commandEligible(command, device.device_id)) {
      skipIneligible(db, command, "security");
      continue;
    }
    if (applyCommand(db, command, "security") !== "applied") {
      securityOk = false;
      break;
    }
  }
  for (const command of commands.filter((item) => item.cursor > mainCursor)) {
    if (!commandEligible(command, device.device_id)) {
      skipIneligible(db, command, "main");
      continue;
    }
    if (securityTypes.has(command.command_type)) {
      if (!db.prepare("select 1 from inbox where id = ?").get(command.id)) break;
      db.transaction(() => remember(db, command, "main")).immediate();
      continue;
    }
    if (!allowlist.has(command.command_type)) {
      phase(db, "incompatible", command.command_type);
      securityOk = false;
      break;
    }
    if (db.prepare("select 1 from command_refusals where command_id = ?").get(command.id)) {
      advanceMainCursor(db, command.cursor);
      continue;
    }
    const outcome = applyCommand(db, command, "main");
    if (outcome === "conflict") {
      phase(db, "conflict", command.command_type);
      noteLaterAuthorities(db, commands.filter((item) => item.cursor > mainCursor), command);
      break;
    }
    if (outcome === "stop") break;
  }
  const revoked = (db.prepare("select revoked from device_state where id = 1").get() as { revoked: number }).revoked;
  const serverTime = text(body.server_time);
  if (securityOk && !revoked && serverTime) recordTrustedSync(db, serverTime);
  testFault("before-cloud-ack");
  await flushAcks(db, cloud);
}

function applyCommand(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  if (db.prepare("select 1 from inbox where id = ?").get(command.id)) {
    db.transaction(() => remember(db, command, lane)).immediate();
    return "applied";
  }
  if (db.prepare("select 1 from sync_conflicts where command_id = ? and status = 'open'").get(command.id)) return "conflict";
  if (sameOutgoingEffect(db, command)) {
    db.transaction(() => remember(db, command, lane)).immediate();
    return "applied";
  }
  if (command.command_type === "price_change") return applyPrice(db, command, lane);
  if (command.command_type === "pos_task_created") return applyPosTask(db, command, lane);
  if (command.command_type === "product_upsert" || command.command_type === "draft_upsert") return applyProduct(db, command, lane);
  if (command.command_type === "cost_change") return applyCost(db, command, lane);
  if (command.command_type === "credential_epoch_changed" || command.command_type === "employee_upsert") return applyEmployee(db, command, lane);
  if (command.command_type === "device_revoked") return applyDeviceRevoked(db, command, lane);
  if (command.command_type === "count_decision") return applyCountDecision(db, command, lane);
  if (command.command_type === "adjustment_request") return applyAdjustment(db, command, lane);
  if (command.command_type === "restock_checkoff") return applyRestock(db, command, lane);
  if (command.command_type === "attendance_correction") return applyAttendance(db, command, lane);
  if (command.command_type === "import_row_reviewed") return applyImportReview(db, command, lane);
  return "stop";
}

function sameOutgoingEffect(db: KioskSqlite, command: Command): boolean {
  const payload = command.payload ?? {};
  const eventId = text(payload.event_id);
  if (!eventId) return false;
  const row = db.prepare("select event_type, payload from outbox where event_id = ?").get(eventId) as { event_type: string; payload: string } | undefined;
  if (!row) return false;
  let body: Row = {};
  try {
    const envelope = JSON.parse(row.payload) as Row;
    body = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as Row : {};
  } catch { return false; }
  if (text(payload.product_id) && text(body.product_id) && text(payload.product_id) !== text(body.product_id)) return false;
  if (command.command_type === "pos_task_created") return row.event_type === "price_change" && text(payload.pos_task_id || payload.task_id) === eventId;
  if (command.command_type !== row.event_type) return false;
  if (payload.centavos !== undefined && body.centavos !== undefined && Number(payload.centavos) !== Number(body.centavos)) return false;
  if (payload.new_centavos !== undefined && body.centavos !== undefined && Number(payload.new_centavos) !== Number(body.centavos)) return false;
  return true;
}

function advanceMainCursor(db: KioskSqlite, cursor: number): void {
  db.prepare("insert into command_cursors (name, cursor) values ('main', ?) on conflict(name) do update set cursor = excluded.cursor where cast(command_cursors.cursor as integer) < cast(excluded.cursor as integer)").run(String(cursor));
}

function uuidText(value: unknown): string {
  const raw = text(value);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw) ? raw : "";
}

function commandEligible(command: Command, deviceId: string): boolean {
  if (command.eligible === false) return false;
  const audience = text(command.audience_device_id);
  return !audience || audience === deviceId;
}

function skipIneligible(db: KioskSqlite, command: Command, lane: "main" | "security"): void {
  db.transaction(() => {
    if (lane === "security") db.prepare("update device_state set security_cursor = ? where id = 1 and cast(security_cursor as integer) < ?").run(String(command.cursor), command.cursor);
    else advanceMainCursor(db, command.cursor);
    db.prepare("delete from pending_acks where command_id = ?").run(command.id);
  }).immediate();
}

function canonicalReview(action: string): "approved" | "linked" | "rejected" | null {
  if (action === "approve" || action === "approved") return "approved";
  if (action === "link" || action === "linked") return "linked";
  if (action === "reject" || action === "rejected") return "rejected";
  return null;
}

function reviewExpected(command: Command): number | null {
  const payload = command.payload ?? {};
  const base = payload.expected_version === undefined || payload.expected_version === null ? command.base_version : Number(payload.expected_version);
  return typeof base === "number" && Number.isInteger(base) && base >= 1 ? base : null;
}

function mappingMatches(db: KioskSqlite, sourceName: string, sourceKey: string | null, productId: string): boolean {
  const kind = sourceKey?.split(":")[0] ?? "";
  const value = sourceKey && kind ? sourceKey.slice(kind.length + 1) : "";
  if (!kind || !value || kind === "txn") return false;
  const mapped = db.prepare("select product_id from source_mappings where source_name = ? and external_kind = ? and external_value = ?").get(sourceName, kind, value) as { product_id: string } | undefined;
  return mapped?.product_id === productId;
}

function applyImportReview(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload ?? {};
  const expected = reviewExpected(command);
  const canonical = canonicalReview(text(payload.action));
  const resulting = Number(payload.record_version);
  if (expected === null || !canonical || resulting !== expected + 1) {
    openConflict(db, command, expected === null ? "unversioned_import_review" : "invalid_review", null);
    return "conflict";
  }
  const rowId = text(payload.row_id);
  const row = rowId ? db.prepare("select id, job_id, review_status, record_version, draft_id, source_key from import_rows where id = ?").get(rowId) as { id: string; job_id: string; review_status: string; record_version: number; draft_id: string | null; source_key: string | null } | undefined : undefined;
  if (!row) {
    openConflict(db, command, "missing_row", null);
    return "conflict";
  }
  if (!text(payload.job_id) || text(payload.job_id) !== row.job_id) {
    openConflict(db, command, "version_conflict", row);
    return "conflict";
  }
  const supplied = text(payload.product_id);
  const job = db.prepare("select source_name from import_jobs where id = ?").get(row.job_id) as { source_name: string } | undefined;
  const target = supplied || (canonical === "approved" ? row.draft_id ?? "" : "");
  const productExists = Boolean(target) && Boolean(db.prepare("select 1 from products where id = ?").get(target));
  const sameTarget = canonical === "linked"
    ? Boolean(job) && Boolean(target) && mappingMatches(db, job!.source_name, row.source_key, target) && row.draft_id === target
    : canonical === "approved"
      ? Boolean(row.draft_id) && target === row.draft_id && productExists
      : !supplied || !row.draft_id || supplied === row.draft_id;
  if (canonical === "approved" && (!target || !row.draft_id || target !== row.draft_id)) {
    openConflict(db, command, productExists && target !== row.draft_id ? "version_conflict" : "missing_product", row);
    return "conflict";
  }
  if (canonical === "rejected" && supplied && (!row.draft_id || supplied !== row.draft_id)) {
    openConflict(db, command, "version_conflict", row);
    return "conflict";
  }
  const localStatus = row.review_status === "pending" ? "pending" : canonicalReview(row.review_status);
  const sameDecision = localStatus === canonical && sameTarget;
  const ordinaryDuplicate = sameDecision && row.record_version === resulting;
  const legacyRecovery = sameDecision && row.review_status !== "pending" && row.record_version === 1 && expected === 1;
  if (ordinaryDuplicate || legacyRecovery) {
    db.transaction(() => remember(db, command, lane)).immediate();
    return "applied";
  }
  if (row.review_status !== "pending" || row.record_version !== expected) {
    openConflict(db, command, "version_conflict", row);
    return "conflict";
  }
  if (canonical === "linked") {
    if (!target || !productExists || !job) {
      openConflict(db, command, "missing_product", row);
      return "conflict";
    }
    const kind = row.source_key?.split(":")[0] ?? "";
    const value = row.source_key && kind ? row.source_key.slice(kind.length + 1) : "";
    if (!kind || !value || kind === "txn") {
      openConflict(db, command, "mapping_unavailable", row);
      return "conflict";
    }
  }
  if (canonical === "approved" && (!productExists || target !== row.draft_id)) {
    openConflict(db, command, "missing_product", row);
    return "conflict";
  }
  try {
    db.transaction(() => {
      if (canonical === "linked") {
        const kind = row.source_key?.split(":")[0] ?? "";
        const value = row.source_key!.slice(kind.length + 1);
        if (kind === "txn") throw new Error("held");
        const existing = db.prepare("select product_id from source_mappings where source_name = ? and external_kind = ? and external_value = ?").get(job!.source_name, kind, value) as { product_id: string } | undefined;
        if (existing && existing.product_id !== target) throw new Error("held");
        if (!existing) db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, ?, ?, ?, ?)").run(crypto.randomUUID(), job!.source_name, kind, value, target);
      }
      const changed = db.prepare("update import_rows set review_status = ?, draft_id = coalesce(?, draft_id), record_version = record_version + 1 where id = ? and review_status = 'pending' and record_version = ?").run(canonical, canonical === "linked" ? target : null, row.id, expected) as { changes: number };
      if (changed.changes !== 1) throw new Error("held");
      const stored = db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(row.id) as { review_status: string; record_version: number; draft_id: string | null };
      if (stored.review_status !== canonical || stored.record_version !== resulting) throw new Error("held");
      if ((canonical === "linked" || canonical === "approved") && stored.draft_id !== target) throw new Error("held");
      db.prepare("insert into import_reviews (id, payload, received_at) values (?, ?, ?)").run(command.id, JSON.stringify(payload), text(command.created_at));
      remember(db, command, lane);
    }).immediate();
  } catch {
    openConflict(db, command, "version_conflict", row);
    return "conflict";
  }
  return "applied";
}

function remember(db: KioskSqlite, command: Command, lane: "main" | "security"): void {
  testFault("during-command");
  db.prepare("insert into inbox (id, received_at) values (?, ?) on conflict (id) do nothing").run(command.id, text(command.created_at));
  if (securityTypes.has(command.command_type)) {
    db.prepare("insert into security_commands (command_id, applied_at) values (?, ?) on conflict (command_id) do nothing").run(command.id, text(command.created_at));
  }
  if (lane === "security") db.prepare("update device_state set security_cursor = ? where id = 1 and cast(security_cursor as integer) < ?").run(String(command.cursor), command.cursor);
  else db.prepare("insert into command_cursors (name, cursor) values ('main', ?) on conflict(name) do update set cursor = excluded.cursor where cast(command_cursors.cursor as integer) < cast(excluded.cursor as integer)").run(String(command.cursor));
  db.prepare("insert into pending_acks (command_id, queued_at) values (?, ?) on conflict (command_id) do nothing").run(command.id, new Date().toISOString());
}

function noteLaterAuthorities(db: KioskSqlite, commands: Command[], current: Command): void {
  const productId = text(current.payload.product_id);
  const currentVersion = Number(current.payload.record_version);
  if (!productId || !Number.isInteger(currentVersion)) return;
  const chain = [current];
  for (const later of commands.filter((item) => item.cursor > current.cursor).sort((left, right) => left.cursor - right.cursor)) {
    const version = Number(later.payload.record_version);
    if (later.command_type !== current.command_type || text(later.payload.product_id) !== productId || !Number.isInteger(version) || version <= currentVersion) break;
    if (version <= Number(chain[chain.length - 1]?.payload.record_version)) break;
    chain.push(later);
  }
  const newest = chain[chain.length - 1];
  if (!newest || newest.id === current.id) return;
  const remote = JSON.stringify({ ...newest, superseded: chain.slice(0, -1) });
  db.prepare("update sync_conflicts set remote_value = ? where status = 'open' and record_id = ?").run(remote, productId);
}

function openConflict(db: KioskSqlite, command: Command, reason: string, local: unknown): void {
  if (db.prepare("select 1 from sync_conflicts where command_id = ? and status = 'open'").get(command.id)) return;
  db.prepare("insert into sync_conflicts (id, command_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, ?, ?, ?, 'open', ?)").run(
    crypto.randomUUID(), command.id, text(command.payload.product_id || command.payload.row_id || command.payload.submission_id || command.payload.shift_id),
    reason, JSON.stringify(local), JSON.stringify(command), new Date().toISOString(),
  );
  const productId = text(command.payload.product_id);
  if (!productId || command.payload.record_version === undefined) return;
  const waiting = db.prepare("select id, event_id from sync_conflicts where status = 'open' and event_id is not null and remote_value is null").all() as Array<{ id: string; event_id: string }>;
  for (const row of waiting) {
    const event = db.prepare("select payload from outbox where event_id = ?").get(row.event_id) as { payload: string } | undefined;
    if (!event?.payload.includes(productId)) continue;
    db.prepare("update sync_conflicts set remote_value = ?, record_id = coalesce(record_id, ?) where id = ?").run(JSON.stringify(command), productId, row.id);
  }
}

function applyPrice(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const productId = text(payload.product_id);
  const current = db.prepare("select record_version, selling_price_centavos from products where id = ?").get(productId) as { record_version: number; selling_price_centavos: number | null } | undefined;
  const base = Number(payload.base_version ?? command.base_version);
  if (!current || current.record_version !== base) {
    openConflict(db, command, "version", current ?? null);
    return "conflict";
  }
  const taskId = text(payload.pos_task_id || payload.event_id || command.id);
  const version = payload.record_version === undefined ? current.record_version + 1 : Number(payload.record_version);
  const changed = db.transaction(() => {
    const updated = db.prepare("update products set selling_price_centavos = ?, record_version = ? where id = ? and record_version = ?").run(payload.new_centavos ?? null, version, productId, base) as { changes: number };
    if (updated.changes !== 1) return false;
    db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
      taskId, productId, payload.old_centavos ?? current.selling_price_centavos, payload.new_centavos ?? null, text(payload.actor_profile_id) || text(payload.reviewer_profile_id) || "cloud", text(command.created_at),
    );
    db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, 'open') on conflict (id) do nothing").run(taskId, productId);
    remember(db, command, lane);
    return true;
  }).immediate();
  if (changed) return "applied";
  openConflict(db, command, "version", current);
  return "conflict";
}

function applyPosTask(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const taskId = text(command.payload.pos_task_id || command.payload.task_id || command.id);
  db.transaction(() => {
    if (!db.prepare("select 1 from pos_tasks where id = ?").get(taskId)) {
      db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, 'open')").run(taskId, command.payload.product_id);
    }
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function applyProduct(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const productId = text(payload.product_id || payload.id);
  const current = db.prepare("select record_version from products where id = ?").get(productId) as { record_version: number } | undefined;
  const base = payload.base_version === undefined ? command.base_version : payload.base_version === null ? null : Number(payload.base_version);
  if (current && base !== null && current.record_version !== Number(base)) {
    openConflict(db, command, "version", current);
    return "conflict";
  }
  if (!current && base !== null) {
    openConflict(db, command, "missing", null);
    return "conflict";
  }
  const version = payload.record_version === undefined ? (current?.record_version ?? 0) + 1 : Number(payload.record_version);
  const draft = command.command_type === "draft_upsert";
  db.transaction(() => {
    if (!current) {
      db.prepare("insert into products (id, name, status, base_unit, sku, barcode, source_label, category, track_stock, review_note, record_version, selling_price_centavos) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)")
        .run(productId, payload.name, draft ? "draft" : payload.status ?? "active", payload.base_unit ?? "piece", payload.sku ?? null, draft ? null : payload.barcode ?? null, payload.source_label ?? payload.name, payload.category ?? null, payload.track_stock === false ? 0 : 1, payload.review_note ?? null, version);
      db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(productId);
    } else if (payload.representation === "versioned_patch") {
      if (payload.name !== undefined) db.prepare("update products set name = ? where id = ?").run(payload.name, productId);
      if (payload.category !== undefined) db.prepare("update products set category = ? where id = ?").run(payload.category, productId);
      if (payload.barcode !== undefined) db.prepare("update products set barcode = ? where id = ?").run(payload.barcode, productId);
      if (payload.review_note !== undefined) db.prepare("update products set review_note = ? where id = ?").run(payload.review_note, productId);
      if (payload.source_label !== undefined) db.prepare("update products set source_label = ? where id = ?").run(payload.source_label, productId);
      if (payload.base_unit !== undefined) db.prepare("update products set base_unit = ? where id = ?").run(payload.base_unit, productId);
      if (payload.track_stock !== undefined) db.prepare("update products set track_stock = ? where id = ?").run(payload.track_stock ? 1 : 0, productId);
      if (payload.status !== undefined) db.prepare("update products set status = ? where id = ?").run(payload.status, productId);
      if (payload.sku !== undefined) db.prepare("update products set sku = ? where id = ?").run(payload.sku, productId);
      db.prepare("update products set record_version = ? where id = ?").run(version, productId);
    } else {
      db.prepare("update products set name = ?, status = ?, sku = ?, barcode = ?, source_label = ?, base_unit = ?, track_stock = ?, category = ?, review_note = ?, record_version = ? where id = ?")
        .run(payload.name, draft ? "draft" : payload.status, payload.sku ?? null, draft ? null : payload.barcode ?? null, payload.source_label ?? null, payload.base_unit ?? "piece", payload.track_stock === false ? 0 : 1, payload.category ?? null, payload.review_note ?? null, version, productId);
    }
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function applyCost(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const productId = text(payload.product_id);
  const current = db.prepare("select record_version from products where id = ?").get(productId) as { record_version: number } | undefined;
  const base = payload.base_version === undefined ? command.base_version : Number(payload.base_version);
  if (!current || (base !== null && current.record_version !== Number(base))) {
    openConflict(db, command, "version", current ?? null);
    return "conflict";
  }
  const version = payload.record_version === undefined ? current.record_version : Number(payload.record_version);
  db.transaction(() => {
    const previous = db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number | null } | undefined;
    db.prepare("insert into cost_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
      command.id, productId, previous?.cost_centavos ?? payload.old_centavos ?? null, payload.new_centavos ?? null, text(payload.actor_profile_id) || "cloud", text(command.created_at),
    );
    db.prepare("insert into product_costs (product_id, cost_centavos) values (?, ?) on conflict (product_id) do update set cost_centavos = excluded.cost_centavos").run(productId, payload.new_centavos ?? null);
    if (payload.record_version !== undefined) db.prepare("update products set record_version = ? where id = ?").run(version, productId);
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function applyEmployee(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const profileId = text(payload.profile_id);
  if (!profileId) return "stop";
  if (command.command_type === "employee_upsert" && payload.role !== "admin" && payload.role !== "staff") return "stop";
  const role = payload.role === "staff" ? "staff" : payload.role === "admin" ? "admin" : null;
  db.transaction(() => {
    const existing = db.prepare("select credential_epoch, active from identities where id = ?").get(profileId) as { credential_epoch: number; active: number } | undefined;
    const epoch = Number(payload.credential_epoch ?? existing?.credential_epoch ?? 1);
    const active = payload.disabled === true ? 0 : 1;
    if (!existing && command.command_type === "employee_upsert") {
      db.prepare("insert into identities (id, login_name, display_name, role, employee_id, credential_epoch, synthetic, active) values (?, ?, ?, ?, ?, ?, 0, ?)").run(
        profileId, `person-${profileId}`, text(payload.display_name) || "Employee", role, text(payload.employee_id) || profileId, epoch, active,
      );
    } else if (existing && command.command_type === "employee_upsert") {
      db.prepare("update identities set display_name = ?, role = ?, employee_id = ?, credential_epoch = ?, active = ? where id = ?").run(
        text(payload.display_name) || "Employee", role, text(payload.employee_id) || profileId, epoch, active, profileId,
      );
    } else if (existing) {
      db.prepare("update identities set credential_epoch = ?, active = ? where id = ?").run(epoch, payload.disabled === true ? 0 : existing.active, profileId);
    }
    if (payload.disabled === true || (existing && epoch !== existing.credential_epoch)) {
      db.prepare("delete from sessions where identity_id = ?").run(profileId);
      db.prepare("delete from offline_verifiers where identity_id = ?").run(profileId);
    }
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function sameCount(local: { status: string; counted: number; batch_id: string | null; movement_id: string | null }, payload: Row): boolean {
  return local.status === payload.decision && Number(local.counted) === Number(payload.counted)
    && (local.batch_id ?? null) === (payload.batch_id ?? null) && (local.movement_id ?? null) === (payload.movement_id ?? null);
}

function applyCountDecision(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const submission = db.prepare("select status, counted, batch_id, movement_id, product_id, inventory_revision from count_submissions where id = ?").get(payload.submission_id) as {
    status: string; counted: number; batch_id: string | null; movement_id: string | null; product_id: string; inventory_revision: number;
  } | undefined;
  if (!submission || text(payload.product_id) !== submission.product_id) {
    openConflict(db, command, "count", submission ?? null);
    return "conflict";
  }
  if (submission.status !== "pending") {
    if (sameCount(submission, payload)) {
      db.transaction(() => remember(db, command, lane)).immediate();
      return "applied";
    }
    openConflict(db, command, "count", submission);
    return "conflict";
  }
  try {
    assertRecoveryMutation(db, { type: "stock_count_adjustment", payload, submissionId: text(payload.submission_id) });
  } catch {
    openConflict(db, command, "count", submission);
    return "conflict";
  }
  const current = db.prepare("select quantity, inventory_revision, has_baseline from stock_balances where product_id = ?").get(submission.product_id) as { quantity: number | null; inventory_revision: number; has_baseline: number } | undefined;
  if (!current || Number(payload.inventory_revision) !== current.inventory_revision) {
    openConflict(db, command, "count", { submission, balance: current ?? null });
    return "conflict";
  }
  try {
    db.transaction(() => {
      let movementId: string | null = text(payload.movement_id) || null;
      if (payload.decision === "approved" && Number(payload.counted) !== current.quantity) {
        const delta = Number(payload.quantity_delta ?? Number(payload.counted) - (current.quantity ?? 0));
        const batchId = text(payload.batch_id);
        if (!movementId || db.prepare("select 1 from stock_movements where id = ?").get(movementId)) throw new Error("movement");
        db.prepare("insert into stock_reconcile (product_id) values (?) on conflict (product_id) do nothing").run(submission.product_id);
        if (batchId) {
          const updated = db.prepare("update stock_batches set quantity = quantity + ? where id = ? and product_id = ? and quantity + ? >= 0").run(delta, batchId, submission.product_id, delta) as { changes: number };
          if (updated.changes !== 1) throw new Error("batch");
        }
        const balanceUpdate = db.prepare("update stock_balances set quantity = ?, has_baseline = 1, inventory_revision = inventory_revision + 1 where product_id = ? and inventory_revision = ?").run(payload.counted, submission.product_id, current.inventory_revision) as { changes: number };
        if (balanceUpdate.changes !== 1) throw new Error("balance");
        db.prepare("delete from stock_reconcile where product_id = ?").run(submission.product_id);
        db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, ?, 'stock_count_adjustment', ?, ?, 'Count adjustment', ?, 1, ?)").run(
          movementId, text(payload.origin_event_id) || command.id, submission.product_id, Math.abs(delta), delta >= 0 ? "in" : "out", batchId || null, text(command.created_at),
        );
      } else movementId = submission.movement_id;
      db.prepare("update count_submissions set status = ?, reason = ?, reviewer_id = ?, decided_at = ?, movement_id = ?, batch_id = ? where id = ? and status = 'pending'").run(
        payload.decision, payload.reason ?? null, payload.reviewer_profile_id ?? null, text(command.created_at), movementId, payload.batch_id ?? submission.batch_id, payload.submission_id,
      );
      remember(db, command, lane);
    }).immediate();
  } catch {
    openConflict(db, command, "count", submission);
    return "conflict";
  }
  return "applied";
}

function commandGeneration(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return Number(value);
  return null;
}

function applyDeviceRevoked(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload ?? {};
  const target = uuidText(payload.device_id);
  const generation = commandGeneration(payload.generation);
  const local = db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  if (!target || generation === null) return "stop";
  if (target !== local.device_id || generation !== local.generation) {
    db.transaction(() => remember(db, command, lane)).immediate();
    return "applied";
  }
  db.transaction(() => {
    db.prepare("update device_state set revoked = 1, sync_phase = 'revoked', fence_status = 'hold' where id = 1").run();
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function adjustmentRequestId(command: Command): { id: string } | { held: "contradictory" | "missing" } {
  const payload = command.payload ?? {};
  const requestId = text(payload.request_id);
  const historicalId = text(payload.id);
  if (requestId && historicalId && requestId !== historicalId) return { held: "contradictory" };
  if (requestId) return { id: requestId };
  if (historicalId) return { id: historicalId };
  return { held: "missing" };
}

function applyAdjustment(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const identity = adjustmentRequestId(command);
  if ("held" in identity) {
    openConflict(db, command, identity.held === "contradictory" ? "adjustment_identity_conflict" : "adjustment_identity_missing", payload);
    return "conflict";
  }
  const stored = db.prepare("select product_id, quantity_delta, note from adjustment_requests where id = ?").get(identity.id) as { product_id: string; quantity_delta: number; note: string } | undefined;
  if (stored && (
    stored.product_id !== text(payload.product_id)
    || Number(stored.quantity_delta) !== Number(payload.quantity_delta ?? 0)
    || stored.note !== text(payload.note)
  )) {
    openConflict(db, command, "adjustment_fields_conflict", stored);
    return "conflict";
  }
  db.transaction(() => {
    db.prepare("insert into adjustment_requests (id, product_id, quantity_delta, note, status) values (?, ?, ?, ?, 'waiting') on conflict (id) do nothing").run(
      identity.id, payload.product_id, Number(payload.quantity_delta ?? 0), text(payload.note),
    );
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function noteSyncedClosing(db: KioskSqlite, payload: string): void {
  const envelope = JSON.parse(payload) as Row;
  if (envelope.type !== "closing_saved") return;
  const day = text((envelope.payload as Row | undefined)?.business_date);
  if (!day) return;
  const waiting = db.prepare("select count(*) as n from outbox where event_type = 'closing_saved' and generation = (select generation from device_state where id = 1) and status in ('pending', 'rejected', 'conflict') and json_extract(payload, '$.payload.business_date') = ?").get(day) as { n: number };
  db.prepare("update closing_days set sync_status = ? where business_date = ?").run(waiting.n === 0 ? "synced" : "unsynced", day);
}

function applyRestock(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const id = text(payload.product_id || payload.id);
  if (!id) return "stop";
  const current = db.prepare("select checked, target_quantity, record_version from restock_items where id = ?").get(id) as { checked: number; target_quantity: number | null; record_version: number } | undefined;
  const base = payload.base_version === undefined || payload.base_version === null ? command.base_version : Number(payload.base_version);
  if (current && (base === null || Number(base) !== current.record_version)) {
    openConflict(db, command, "restock", current);
    return "conflict";
  }
  const checked = payload.checked === true || payload.purchased === true ? 1 : payload.checked === false || payload.purchased === false ? 0 : current?.checked ?? 0;
  const target = payload.target_quantity === undefined ? current?.target_quantity ?? null : payload.target_quantity === null ? null : Number(payload.target_quantity);
  const version = (current?.record_version ?? 0) + 1;
  const before = db.prepare("select quantity from stock_balances where product_id = ?").get(id) as { quantity: number | null } | undefined;
  db.transaction(() => {
    db.prepare("insert into restock_items (id, label, checked, target_quantity, record_version) values (?, ?, ?, ?, ?) on conflict (id) do update set checked = excluded.checked, target_quantity = excluded.target_quantity, label = excluded.label, record_version = excluded.record_version").run(
      id, text(payload.label) || "Restock", checked, target, version,
    );
    remember(db, command, lane);
  }).immediate();
  const after = db.prepare("select quantity from stock_balances where product_id = ?").get(id) as { quantity: number | null } | undefined;
  if ((before?.quantity ?? null) !== (after?.quantity ?? null)) throw new Error("A restock checkoff changed stock.");
  return "applied";
}

function applyAttendance(db: KioskSqlite, command: Command, lane: "main" | "security"): Outcome {
  const payload = command.payload;
  const shift = db.prepare("select record_version, clock_in, clock_out from attendance_shifts where id = ?").get(payload.shift_id) as { record_version: number; clock_in: string; clock_out: string | null } | undefined;
  const base = payload.base_version === undefined ? command.base_version : Number(payload.base_version);
  if (!shift || (base !== null && shift.record_version !== Number(base))) {
    openConflict(db, command, "attendance", shift ?? null);
    return "conflict";
  }
  try {
    assertRecoveryMutation(db, { type: "attendance_correction", payload, shiftId: text(payload.shift_id) });
  } catch {
    openConflict(db, command, "attendance", shift);
    return "conflict";
  }
  const version = payload.record_version === undefined ? shift.record_version + 1 : Number(payload.record_version);
  const breaks = Array.isArray(payload.breaks) ? payload.breaks as Row[] : [];
  db.transaction(() => {
    db.prepare("update attendance_shifts set clock_in = ?, clock_out = ?, record_version = ? where id = ?").run(text(payload.clock_in), text(payload.clock_out) || null, version, payload.shift_id);
    for (const item of breaks) {
      db.prepare("update attendance_breaks set started_at = ?, ended_at = ? where id = ? and shift_id = ?").run(text(item.started_at), text(item.ended_at) || null, item.id, payload.shift_id);
    }
    if (payload.break_end) {
      db.prepare("update attendance_breaks set ended_at = ? where shift_id = ? and ended_at is null").run(text(payload.break_end), payload.shift_id);
    }
    db.prepare("insert into attendance_corrections (id, shift_id, reason, previous_clock_in, previous_clock_out, created_at) values (?, ?, ?, ?, ?, ?)").run(
      command.id, payload.shift_id, text(payload.reason), shift.clock_in, shift.clock_out, text(command.created_at),
    );
    remember(db, command, lane);
  }).immediate();
  return "applied";
}

function whole(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 1_000_000_000 ? value : null;
}

function writeAudit(db: KioskSqlite, event: { event_id: string; device_seq: number; payload: string } | undefined, rejected: string, replacement: unknown, reason: string, reviewerId: string, localState: unknown, cloudState: string | null): void {
  db.prepare("insert into reconciliation_audit (id, event_id, sequence, rejected_payload, replacement_payload, reason, created_at, reviewer_id, local_state, cloud_state) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    crypto.randomUUID(), event?.event_id ?? null, event?.device_seq ?? null, rejected, JSON.stringify(replacement), reason, new Date().toISOString(), reviewerId, JSON.stringify(localState), cloudState,
  );
}

function finishConflict(db: KioskSqlite, conflictId: string): void {
  db.prepare("update sync_conflicts set status = 'reconciled' where id = ?").run(conflictId);
  db.prepare("update device_state set sync_phase = 'idle', sync_error = null where id = 1 and sync_phase in ('conflict', 'rejected')").run();
}

function moneyAmount(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= 10_000_000_000) return undefined;
  return value;
}

function applyCorrectedPrice(payload: Row, centavos: number, confirmZero: unknown): void {
  if (centavos === 0 && confirmZero !== true) throw new Error("held");
  payload.centavos = centavos;
  payload.confirm_zero = centavos === 0;
}

function suppliedReplacementPrice(replacement: Row): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(replacement, "centavos")) return undefined;
  const amount = moneyAmount(replacement.centavos);
  if (typeof amount !== "number") throw new Error("held");
  if (amount === 0 && replacement.confirm_zero !== true) throw new Error("held");
  return amount;
}

function requiredMoney(payload: Row, field: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(payload, field)) throw new Error("held");
  const amount = moneyAmount(payload[field]);
  if (amount === undefined) throw new Error("held");
  if (amount === 0 && payload.confirm_zero !== true) throw new Error("held");
  return amount;
}

function adoptedVersion(payload: Row, current: number): number {
  if (payload.record_version === undefined) return current + 1;
  const version = Number(payload.record_version);
  if (!Number.isInteger(version) || version < 0) throw new Error("held");
  return version;
}

function asCommand(remoteValue: string | null): Command | null {
  const remote = parsedRecord(remoteValue);
  if (!remote || typeof remote.command_type !== "string" || typeof remote.id !== "string") return null;
  const cursor = Number(remote.cursor);
  if (!Number.isInteger(cursor)) return null;
  return {
    id: remote.id,
    cursor,
    command_type: remote.command_type,
    payload: recordPayload(remote),
    base_version: remote.base_version === null || remote.base_version === undefined ? null : Number(remote.base_version),
    created_at: typeof remote.created_at === "string" ? remote.created_at : undefined,
  };
}

function authoritativeVersion(remoteValue: string | null): number | null {
  const remote = parsedRecord(remoteValue);
  if (!remote) return null;
  const version = Number(recordPayload(remote).record_version);
  return Number.isInteger(version) && version >= 0 ? version : null;
}

function acceptPrice(db: KioskSqlite, command: Command, reviewerId: string): void {
  const payload = command.payload;
  const productId = text(payload.product_id);
  const current = db.prepare("select record_version, selling_price_centavos from products where id = ?").get(productId) as { record_version: number; selling_price_centavos: number | null } | undefined;
  if (!current) throw new Error("held");
  const amount = requiredMoney(payload, "new_centavos");
  const version = adoptedVersion(payload, current.record_version);
  const taskId = text(payload.pos_task_id || payload.event_id || command.id);
  db.prepare("update products set selling_price_centavos = ?, record_version = ? where id = ?").run(amount, version, productId);
  db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
    taskId, productId, payload.old_centavos ?? current.selling_price_centavos, amount, text(payload.actor_profile_id) || reviewerId, text(command.created_at) || new Date().toISOString(),
  );
  db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, 'open') on conflict (id) do nothing").run(taskId, productId);
}

function acceptCost(db: KioskSqlite, command: Command, reviewerId: string): void {
  const payload = command.payload;
  const productId = text(payload.product_id);
  const current = db.prepare("select record_version, selling_price_centavos from products where id = ?").get(productId) as { record_version: number; selling_price_centavos: number | null } | undefined;
  if (!current) throw new Error("held");
  const amount = requiredMoney(payload, "new_centavos");
  const priceBefore = current.selling_price_centavos;
  const previous = db.prepare("select cost_centavos from product_costs where product_id = ?").get(productId) as { cost_centavos: number | null } | undefined;
  db.prepare("insert into cost_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(
    command.id, productId, previous?.cost_centavos ?? (payload.old_centavos === undefined ? null : payload.old_centavos), amount, text(payload.actor_profile_id) || reviewerId, text(command.created_at) || new Date().toISOString(),
  );
  db.prepare("insert into product_costs (product_id, cost_centavos) values (?, ?) on conflict (product_id) do update set cost_centavos = excluded.cost_centavos").run(productId, amount);
  if (payload.record_version !== undefined) db.prepare("update products set record_version = ? where id = ?").run(adoptedVersion(payload, current.record_version), productId);
  const priceAfter = (db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null }).selling_price_centavos;
  if (priceAfter !== priceBefore) throw new Error("held");
  if (db.prepare("select 1 from pos_tasks where id = ?").get(command.id)) throw new Error("held");
}

function acceptProduct(db: KioskSqlite, command: Command): void {
  const payload = command.payload;
  const productId = text(payload.product_id || payload.id);
  if (!productId) throw new Error("held");
  const current = db.prepare("select record_version from products where id = ?").get(productId) as { record_version: number } | undefined;
  const version = adoptedVersion(payload, current?.record_version ?? 0);
  const draft = command.command_type === "draft_upsert";
  if (!current) {
    if (typeof payload.name !== "string" || !payload.name.trim()) throw new Error("held");
    db.prepare("insert into products (id, name, status, base_unit, sku, barcode, source_label, category, track_stock, review_note, record_version, selling_price_centavos) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)")
      .run(productId, payload.name, draft ? "draft" : payload.status ?? "active", payload.base_unit ?? "piece", payload.sku ?? null, draft ? null : payload.barcode ?? null, payload.source_label ?? payload.name, payload.category ?? null, payload.track_stock === false ? 0 : 1, payload.review_note ?? null, version);
    db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(productId);
    return;
  }
  if (payload.name !== undefined) db.prepare("update products set name = ? where id = ?").run(payload.name, productId);
  if (payload.category !== undefined) db.prepare("update products set category = ? where id = ?").run(payload.category, productId);
  if (payload.barcode !== undefined) db.prepare("update products set barcode = ? where id = ?").run(draft ? null : payload.barcode, productId);
  if (payload.review_note !== undefined) db.prepare("update products set review_note = ? where id = ?").run(payload.review_note, productId);
  if (payload.source_label !== undefined) db.prepare("update products set source_label = ? where id = ?").run(payload.source_label, productId);
  if (payload.base_unit !== undefined) db.prepare("update products set base_unit = ? where id = ?").run(payload.base_unit, productId);
  if (payload.track_stock !== undefined) db.prepare("update products set track_stock = ? where id = ?").run(payload.track_stock ? 1 : 0, productId);
  if (payload.status !== undefined) db.prepare("update products set status = ? where id = ?").run(draft ? "draft" : payload.status, productId);
  if (payload.sku !== undefined) db.prepare("update products set sku = ? where id = ?").run(payload.sku, productId);
  db.prepare("update products set record_version = ? where id = ?").run(version, productId);
}

function applyAcceptedEffect(db: KioskSqlite, command: Command, reviewerId: string): void {
  if (!acceptableCommands.has(command.command_type) || !Number.isInteger(command.cursor)) throw new Error("held");
  if (db.prepare("select 1 from inbox where id = ?").get(command.id)) throw new Error("held");
  if (command.command_type === "price_change") acceptPrice(db, command, reviewerId);
  else if (command.command_type === "cost_change") acceptCost(db, command, reviewerId);
  else acceptProduct(db, command);
  remember(db, command, "main");
}

function absorbRemote(db: KioskSqlite, remoteValue: string | null, reviewerId: string): number | null {
  const version = authoritativeVersion(remoteValue);
  const command = asCommand(remoteValue);
  if (!command || version === null || !acceptableCommands.has(command.command_type)) return version;
  const remote = parsedRecord(remoteValue);
  const prior = Array.isArray(remote?.superseded) ? remote.superseded as Row[] : [];
  for (const item of prior) {
    const priorCommand = asCommand(JSON.stringify(item));
    if (!priorCommand || !acceptableCommands.has(priorCommand.command_type)) throw new Error("held");
    if (!db.prepare("select 1 from inbox where id = ?").get(priorCommand.id)) applyAcceptedEffect(db, priorCommand, reviewerId);
    db.prepare("update sync_conflicts set status = 'reconciled' where command_id = ? and status = 'open'").run(priorCommand.id);
  }
  if (!db.prepare("select 1 from inbox where id = ?").get(command.id)) applyAcceptedEffect(db, command, reviewerId);
  db.prepare("update sync_conflicts set status = 'reconciled' where command_id = ? and status = 'open'").run(command.id);
  return version;
}

function stockAgrees(db: KioskSqlite, productId: string): void {
  const balance = db.prepare("select quantity, has_baseline from stock_balances where product_id = ?").get(productId) as { quantity: number | null; has_baseline: number } | undefined;
  if (!balance) throw new Error("held");
  if (balance.has_baseline !== 1 || balance.quantity === null) return;
  const batches = db.prepare("select coalesce(sum(quantity), 0) as quantity from stock_batches where product_id = ?").get(productId) as { quantity: number };
  if (Number(batches.quantity) !== Number(balance.quantity)) throw new Error("held");
}

function adjustStock(db: KioskSqlite, movement: { product_id: string; batch_id: string | null; affects_balance: number }, delta: number): void {
  if (!movement.affects_balance || delta === 0) return;
  db.prepare("insert into stock_reconcile (product_id) values (?) on conflict (product_id) do nothing").run(movement.product_id);
  if (movement.batch_id) {
    const batch = db.prepare("update stock_batches set quantity = quantity + ? where id = ? and product_id = ? and quantity + ? >= 0").run(delta, movement.batch_id, movement.product_id, delta) as { changes: number };
    if (batch.changes !== 1) throw new Error("batch");
  }
  const balance = db.prepare("update stock_balances set quantity = quantity + ? where product_id = ? and quantity + ? >= 0").run(delta, movement.product_id, delta) as { changes: number };
  if (balance.changes !== 1) throw new Error("balance");
  db.prepare("delete from stock_reconcile where product_id = ?").run(movement.product_id);
}

function accountForReleasedRevision(db: KioskSqlite, productId: string, before: number, voidSeq: number): void {
  const balance = db.prepare("select quantity from stock_balances where product_id = ?").get(productId) as { quantity: number | null } | undefined;
  const restored = Number(balance?.quantity);
  const kept = new Set<string>();
  const later = db.prepare("select event_id, payload, status from outbox where generation = (select generation from device_state where id = 1) and device_seq > ? and status in ('pending', 'rejected', 'conflict')").all(voidSeq) as Array<{ event_id: string; payload: string; status: string }>;
  for (const row of later) {
    let envelope: Row;
    try { envelope = JSON.parse(row.payload) as Row; } catch { continue; }
    const payload = (envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {}) as Row;
    if (envelope.type !== "stock_count_adjustment" || text(payload.product_id) !== productId) continue;
    const cited = whole(payload.inventory_revision);
    const counted = whole(payload.counted);
    if (counted === restored && cited === before) {
      payload.inventory_revision = before - 1;
      envelope.payload = payload;
      db.prepare("update outbox set payload = ?, payload_hash = ? where event_id = ?").run(JSON.stringify(envelope), eventHash(envelope), row.event_id);
      const submission = text(payload.submission_id);
      if (submission) {
        kept.add(submission);
        db.prepare("update count_submissions set inventory_revision = ? where id = ? and product_id = ? and inventory_revision = ?").run(before - 1, submission, productId, before);
      }
      continue;
    }
    if (counted !== restored && row.status === "pending") {
      db.prepare("update outbox set status = 'conflict', rejection_reason = 'stale_count' where event_id = ? and status = 'pending'").run(row.event_id);
      const submission = text(payload.submission_id);
      if (submission) db.prepare("update count_submissions set status = 'stale' where id = ? and status = 'pending'").run(submission);
      if (!db.prepare("select 1 from sync_conflicts where event_id = ? and status = 'open'").get(row.event_id)) {
        db.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, remote_value, status, created_at) values (?, ?, ?, 'count', ?, null, 'open', ?)").run(
          crypto.randomUUID(), row.event_id, productId, row.payload, new Date().toISOString(),
        );
      }
    }
  }
  const pending = db.prepare("select id from count_submissions where product_id = ? and status = 'pending'").all(productId) as Array<{ id: string }>;
  for (const submission of pending) {
    if (!kept.has(submission.id)) db.prepare("update count_submissions set status = 'stale' where id = ? and status = 'pending'").run(submission.id);
  }
}

export async function releaseUnversionedImportReview(db: KioskSqlite, cloud: CloudApi, reviewerId: string, input: { conflictId: string; reason: string }): Promise<{ ok: true; held: boolean }> {
  if (!input.reason.trim()) return { ok: true, held: true };
  const conflict = db.prepare("select id, event_id from sync_conflicts where id = ? and status = 'open'").get(input.conflictId) as { id: string; event_id: string | null } | undefined;
  if (!conflict?.event_id) return { ok: true, held: true };
  const event = db.prepare("select event_id, device_seq, payload, status, payload_hash from outbox where event_id = ?").get(conflict.event_id) as { event_id: string; device_seq: number; payload: string; status: string; payload_hash: string | null } | undefined;
  if (!event || !["pending", "rejected", "conflict", "void_confirmed"].includes(event.status)) return { ok: true, held: true };
  if (event.device_seq !== acknowledged(db) + 1) return { ok: true, held: true };
  let envelope: Row;
  try {
    envelope = JSON.parse(event.payload) as Row;
  } catch {
    return { ok: true, held: true };
  }
  if (text(envelope.type) !== "import_row_reviewed" || envelope.base_version !== null) return { ok: true, held: true };
  const hash = eventHash(envelope);
  if (event.payload_hash && event.payload_hash !== hash) return { ok: true, held: true };
  const device = db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  if (text(envelope.event_id) !== event.event_id || text(envelope.device_id) !== device.device_id) return { ok: true, held: true };
  if (Number(envelope.generation) !== device.generation || Number(envelope.device_seq) !== event.device_seq) return { ok: true, held: true };
  let report: Record<string, unknown>;
  try {
    report = await cloud.report({
      generation: device.generation,
      last_applied_seq: event.device_seq - 1,
      schema_version: 1,
      pending: [{ device_seq: event.device_seq, event_id: event.event_id, payload_hash: hash }],
    });
  } catch {
    return { ok: true, held: true };
  }
  const voided = Array.isArray(report.voided) ? report.voided.map((item) => String(item)) : [];
  if (text(report.status) !== "healthy" || !voided.includes(event.event_id)) return { ok: true, held: true };
  try {
    db.transaction(() => {
      const current = db.prepare("select payload, status, device_seq from outbox where event_id = ?").get(event.event_id) as { payload: string; status: string; device_seq: number };
      if (current.payload !== event.payload || current.device_seq !== event.device_seq) throw new Error("held");
      if (eventHash(JSON.parse(current.payload) as Row) !== hash) throw new Error("held");
      const review = db.prepare("select review_status, record_version, draft_id from import_rows").all();
      const mappings = db.prepare("select source_name, external_kind, external_value, product_id from source_mappings").all();
      db.prepare("update outbox set status = 'voided', cloud_void_confirmed = 1, rejection_reason = ?, payload_hash = ? where event_id = ?").run(input.reason.trim(), hash, event.event_id);
      advanceAcknowledged(db, event.device_seq);
      writeAudit(db, event, event.payload, { released: true, hash }, input.reason.trim(), reviewerId, { review, mappings }, JSON.stringify({ voided: event.event_id, hash }));
      finishConflict(db, input.conflictId);
    }).immediate();
  } catch {
    return { ok: true, held: true };
  }
  const after = db.prepare("select payload, status from outbox where event_id = ?").get(event.event_id) as { payload: string; status: string };
  if (after.payload !== event.payload || after.status !== "voided") return { ok: true, held: true };
  return { ok: true, held: false };
}

export async function refuseUnversionedImportCommand(db: KioskSqlite, cloud: CloudApi, reviewerId: string, input: { conflictId: string; reason: string }): Promise<{ ok: true; held: boolean }> {
  if (!input.reason.trim() || !cloud.reviewState) return { ok: true, held: true };
  const conflict = db.prepare("select id, command_id, remote_value from sync_conflicts where id = ? and status = 'open'").get(input.conflictId) as { id: string; command_id: string | null; remote_value: string | null } | undefined;
  const command = asCommand(conflict?.remote_value ?? null);
  if (!conflict?.command_id || !command || command.id !== conflict.command_id || command.command_type !== "import_row_reviewed") return { ok: true, held: true };
  if (reviewExpected(command) !== null) return { ok: true, held: true };
  const device = db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
  const mainCursor = Number((db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string } | undefined)?.cursor ?? 0);
  if (!Number.isInteger(command.cursor) || command.cursor <= mainCursor) return { ok: true, held: true };
  const earlier = db.prepare("select remote_value from sync_conflicts where status = 'open' and command_id is not null and command_id <> ?").all(command.id) as Array<{ remote_value: string | null }>;
  for (const row of earlier) {
    const other = asCommand(row.remote_value);
    if (other && other.cursor < command.cursor) return { ok: true, held: true };
  }
  const rowId = text(command.payload.row_id);
  if (!rowId) return { ok: true, held: true };
  const before = db.prepare("select id, job_id, review_status, record_version, draft_id, source_key from import_rows where id = ?").get(rowId) as { job_id: string; review_status: string; record_version: number; draft_id: string | null; source_key: string | null } | undefined;
  if (!before) return { ok: true, held: true };
  const commandJob = text(command.payload.job_id);
  if (commandJob && commandJob !== before.job_id) return { ok: true, held: true };
  const jobId = before.job_id;
  let evidence: Record<string, unknown>;
  try {
    evidence = await cloud.reviewState(rowId);
  } catch {
    return { ok: true, held: true };
  }
  if (!evidence || typeof evidence !== "object") return { ok: true, held: true };
  const cloudVersion = Number(evidence.record_version);
  const cloudStatus = text(evidence.review_status);
  const cloudDecision = cloudStatus === "pending" ? "pending" : canonicalReview(cloudStatus);
  const localDecision = before.review_status === "pending" ? "pending" : canonicalReview(before.review_status);
  const cloudTarget = text(evidence.decision_product_id) || text(evidence.mapping_product_id) || text(evidence.draft_id) || null;
  const commandTarget = text(command.payload.product_id) || null;
  const action = canonicalReview(text(command.payload.action));
  const commandVersion = command.payload.record_version === undefined || command.payload.record_version === null ? null : Number(command.payload.record_version);
  const job = db.prepare("select source_name from import_jobs where id = ?").get(jobId) as { source_name: string } | undefined;
  const localMapping = job && before.source_key ? db.prepare("select product_id from source_mappings where source_name = ? and external_kind = ? and external_value = ?").get(
    job.source_name,
    before.source_key.split(":")[0] ?? "",
    before.source_key.slice((before.source_key.split(":")[0] ?? "").length + 1),
  ) as { product_id: string } | undefined : undefined;
  if (!action || !cloudDecision || !localDecision) return { ok: true, held: true };
  if (text(evidence.device_id) !== device.device_id || Number(evidence.generation) !== device.generation) return { ok: true, held: true };
  if (text(evidence.row_id) !== rowId || text(evidence.job_id) !== jobId) return { ok: true, held: true };
  if (!Number.isInteger(cloudVersion) || cloudVersion < 1) return { ok: true, held: true };
  if (commandVersion !== null && (!Number.isInteger(commandVersion) || commandVersion !== cloudVersion)) return { ok: true, held: true };
  if (commandTarget && cloudTarget && commandTarget !== cloudTarget) return { ok: true, held: true };
  if (commandTarget && text(evidence.mapping_product_id) && commandTarget !== text(evidence.mapping_product_id)) return { ok: true, held: true };
  if (localMapping && text(evidence.mapping_product_id) && localMapping.product_id !== text(evidence.mapping_product_id)) return { ok: true, held: true };
  if (localMapping && commandTarget && localMapping.product_id !== commandTarget) return { ok: true, held: true };
  if (cloudDecision === "pending") {
    if (localDecision !== "pending") return { ok: true, held: true };
  } else {
    if (action !== cloudDecision || localDecision !== cloudDecision) return { ok: true, held: true };
    if (cloudDecision === "linked" && (!text(evidence.mapping_product_id) || (commandTarget && text(evidence.mapping_product_id) !== commandTarget) || (localMapping && localMapping.product_id !== text(evidence.mapping_product_id)))) return { ok: true, held: true };
    if (cloudDecision === "approved" && !cloudTarget) return { ok: true, held: true };
    if (cloudDecision === "approved" && commandTarget && commandTarget !== cloudTarget) return { ok: true, held: true };
    if (cloudDecision === "approved" && before.draft_id && cloudTarget && before.draft_id !== cloudTarget) return { ok: true, held: true };
    if (cloudDecision === "rejected" && commandTarget && before.draft_id && commandTarget !== before.draft_id) return { ok: true, held: true };
  }
  if (action === "linked" && cloudDecision === "linked" && (!text(evidence.mapping_product_id) || (commandTarget && text(evidence.mapping_product_id) !== commandTarget))) return { ok: true, held: true };
  if (action === "approved" && cloudDecision === "approved" && !cloudTarget) return { ok: true, held: true };
  if (action === "approved" && cloudDecision === "approved" && commandTarget && commandTarget !== cloudTarget) return { ok: true, held: true };
  const verified = {
    device_id: device.device_id,
    generation: device.generation,
    command_id: command.id,
    cursor: command.cursor,
    row_id: rowId,
    job_id: jobId,
    review_status: cloudDecision,
    record_version: cloudVersion,
    target: cloudTarget,
    mapping_product_id: text(evidence.mapping_product_id) || null,
  };
  try {
    db.transaction(() => {
      const currentCursor = Number((db.prepare("select cursor from command_cursors where name = 'main'").get() as { cursor: string } | undefined)?.cursor ?? 0);
      if (command.cursor <= currentCursor) throw new Error("held");
      db.prepare("insert into command_refusals (command_id, reason, reviewer_id, cloud_status, cloud_version, cloud_target, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(
        command.id, input.reason.trim(), reviewerId, cloudDecision, cloudVersion, cloudTarget, new Date().toISOString(),
      );
      advanceMainCursor(db, command.cursor);
      writeAudit(db, undefined, JSON.stringify(command), { refused: command.id }, input.reason.trim(), reviewerId, before, JSON.stringify(verified));
      finishConflict(db, input.conflictId);
    }).immediate();
  } catch {
    return { ok: true, held: true };
  }
  const after = db.prepare("select review_status, record_version, draft_id from import_rows where id = ?").get(rowId) as { review_status: string; record_version: number; draft_id: string | null };
  if (after.review_status !== before.review_status || after.record_version !== before.record_version || after.draft_id !== before.draft_id) return { ok: true, held: true };
  if (db.prepare("select 1 from inbox where id = ?").get(command.id) || db.prepare("select 1 from pending_acks where command_id = ?").get(command.id)) return { ok: true, held: true };
  return { ok: true, held: false };
}

export function reconcileConflict(db: KioskSqlite, reviewerId: string, input: { conflictId: string; reason: string; action: "correct" | "void" | "accept-remote"; replacement?: Row }): { ok: true; held: boolean } {
  if (!input.reason.trim()) throw new LedgerError("Record why this conflict is being reconciled.");
  const conflict = db.prepare("select * from sync_conflicts where id = ? and status = 'open'").get(input.conflictId) as { event_id: string | null; command_id: string | null; remote_value: string | null; local_value: string | null; record_id: string | null } | undefined;
  if (!conflict) {
    const prior = db.prepare("select status from sync_conflicts where id = ?").get(input.conflictId) as { status: string } | undefined;
    if (prior?.status === "reconciled") return { ok: true, held: true };
    throw new LedgerError("That conflict is not open.");
  }
  try {
    db.transaction(() => {
      const event = conflict.event_id ? db.prepare("select event_id, device_seq, payload, status, cloud_void_confirmed, payload_hash from outbox where event_id = ?").get(conflict.event_id) as { event_id: string; device_seq: number; payload: string; status: string; cloud_void_confirmed: number; payload_hash: string | null } | undefined : undefined;
      const confirmedVoid = Boolean(event && (event.cloud_void_confirmed === 1 || event.status === "void_confirmed"));
      if (confirmedVoid && input.action !== "void") throw new Error("held");
      if (event && (event.status === "synced" || event.status === "voided")) throw new Error("held");
      if (input.action === "correct" && (!event || event.cloud_void_confirmed === 1 || (event.status !== "rejected" && event.status !== "conflict"))) throw new Error("held");
      if (input.action === "void") {
        if (!event || event.cloud_void_confirmed !== 1 || event.device_seq !== acknowledged(db) + 1) throw new Error("held");
        const envelope = JSON.parse(event.payload) as Row;
        const device = db.prepare("select device_id, generation from device_state where id = 1").get() as { device_id: string; generation: number };
        if (text(envelope.event_id) !== event.event_id || text(envelope.device_id) !== device.device_id) throw new Error("held");
        if (Number(envelope.generation) !== device.generation || Number(envelope.device_seq) !== event.device_seq) throw new Error("held");
        if (!event.payload_hash || event.payload_hash !== eventHash(envelope)) throw new Error("held");
        if (!voidableEvents.has(String(envelope.type))) throw new Error("held");
        assertRecoveryMutation(db, { type: String(envelope.type), payload: envelope.payload && typeof envelope.payload === "object" && !Array.isArray(envelope.payload) ? envelope.payload as Row : envelope });
        const movements = db.prepare("select id, product_id, quantity, direction, batch_id, affects_balance from stock_movements where event_id = ?").all(event.event_id) as Array<{ id: string; product_id: string; quantity: number; direction: string; batch_id: string | null; affects_balance: number }>;
        if (movements.length === 0) throw new Error("held");
        const revisions = new Map<string, number>();
        for (const movement of movements) {
          if (!movement.affects_balance || revisions.has(movement.product_id)) continue;
          const balance = db.prepare("select inventory_revision from stock_balances where product_id = ?").get(movement.product_id) as { inventory_revision: number } | undefined;
          if (!balance) throw new Error("held");
          revisions.set(movement.product_id, balance.inventory_revision);
        }
        for (const movement of movements) {
          if (db.prepare("select 1 from stock_reversals where original_movement_id = ?").get(movement.id)) continue;
          const delta = movement.direction === "in" ? -movement.quantity : movement.quantity;
          adjustStock(db, movement, delta);
          const reversalId = crypto.randomUUID();
          db.prepare("insert into stock_movements (id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, ?, 'reversal', ?, ?, 'Sequence void', ?, ?, ?)").run(
            reversalId, event.event_id, movement.product_id, movement.quantity, delta >= 0 ? "in" : "out", movement.batch_id, movement.affects_balance, new Date().toISOString(),
          );
          db.prepare("insert into stock_reversals (original_movement_id, reversal_movement_id, reversal_event_id) values (?, ?, ?)").run(movement.id, reversalId, event.event_id);
        }
        for (const [productId, before] of revisions) {
          if (before < 1) throw new Error("held");
          const released = db.prepare("update stock_balances set inventory_revision = inventory_revision - 1 where product_id = ? and inventory_revision = ?").run(productId, before) as { changes: number };
          if (released.changes !== 1) throw new Error("held");
          const after = db.prepare("select inventory_revision from stock_balances where product_id = ?").get(productId) as { inventory_revision: number };
          if (after.inventory_revision !== before - 1) throw new Error("held");
          stockAgrees(db, productId);
          accountForReleasedRevision(db, productId, before, event.device_seq);
        }
        for (const productId of new Set(movements.map((movement) => movement.product_id))) stockAgrees(db, productId);
        db.prepare("update outbox set status = 'voided', rejection_reason = ? where event_id = ?").run(input.reason.trim(), event.event_id);
        advanceAcknowledged(db, event.device_seq);
        writeAudit(db, event, event.payload, { reversed: true }, input.reason.trim(), reviewerId, movements, conflict.remote_value);
        finishConflict(db, input.conflictId);
        return;
      }
      if (input.action === "accept-remote") {
        const command = asCommand(conflict.remote_value);
        if (!command) throw new Error("held");
        const productId = text(command.payload.product_id || command.payload.id || conflict.record_id);
        if (productId && db.prepare("select 1 from outbox where generation = (select generation from device_state where id = 1) and status in ('pending', 'rejected', 'conflict', 'void_confirmed') and payload like ?").get(`%${productId}%`)) {
          throw new LedgerError("A local edit is still waiting.");
        }
        applyAcceptedEffect(db, command, reviewerId);
        writeAudit(db, event, conflict.local_value ?? "", command.payload, input.reason.trim(), reviewerId, command.payload, conflict.remote_value);
        finishConflict(db, input.conflictId);
        return;
      }
      if (!event) throw new Error("held");
      const envelope = JSON.parse(event.payload) as Row;
      const payload = (envelope.payload && typeof envelope.payload === "object" ? envelope.payload : {}) as Row;
      assertRecoveryMutation(db, { type: String(envelope.type), payload });
      const replacement = input.replacement ?? {};
      const suppliedPrice = envelope.type === "product_upsert" || envelope.type === "price_change" ? suppliedReplacementPrice(replacement) : undefined;
      const remoteVersion = absorbRemote(db, conflict.remote_value, reviewerId);
      const correctedCents = suppliedPrice;
      if (envelope.type === "price_change" && typeof correctedCents === "number") {
        applyCorrectedPrice(payload, correctedCents, replacement.confirm_zero);
        const productId = text(payload.product_id);
        const product = db.prepare("select selling_price_centavos from products where id = ?").get(productId) as { selling_price_centavos: number | null } | undefined;
        if (!product) throw new Error("held");
        db.prepare("update products set selling_price_centavos = ? where id = ?").run(correctedCents, productId);
        const history = db.prepare("select id from price_history where id = ?").get(event.event_id);
        if (history) db.prepare("update price_history set new_centavos = ? where id = ?").run(correctedCents, event.event_id);
        else db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(event.event_id, productId, product.selling_price_centavos, correctedCents, reviewerId, new Date().toISOString());
      } else if (envelope.type === "product_upsert" && text(replacement.name)) {
        const productId = text(payload.product_id);
        if (!db.prepare("select 1 from products where id = ?").get(productId)) throw new Error("held");
        db.prepare("update products set name = ? where id = ?").run(text(replacement.name), productId);
        payload.name = text(replacement.name);
      } else if (voidableEvents.has(String(envelope.type)) && whole(replacement.quantity) !== null && Number(replacement.quantity) > 0) {
        const movements = db.prepare("select id, product_id, quantity, direction, batch_id, affects_balance from stock_movements where event_id = ?").all(event.event_id) as Array<{ id: string; product_id: string; quantity: number; direction: string; batch_id: string | null; affects_balance: number }>;
        if (movements.length !== 1) throw new Error("held");
        const movement = movements[0];
        if (!movement) throw new Error("held");
        const next = Number(replacement.quantity);
        const delta = movement.direction === "in" ? next - movement.quantity : movement.quantity - next;
        adjustStock(db, movement, delta);
        db.prepare("update stock_movements set quantity = ? where id = ?").run(next, movement.id);
        if (Array.isArray(payload.lines) && payload.lines.length === 1) (payload.lines[0] as Row).quantity = next;
        else payload.quantity = next;
      } else throw new Error("held");
      let localVersion: number | null = null;
      if (remoteVersion !== null && (envelope.type === "product_upsert" || envelope.type === "price_change")) {
        envelope.base_version = remoteVersion;
        localVersion = remoteVersion + 1;
      }
      if (remoteVersion !== null && envelope.type === "product_upsert") {
        const productId = text(payload.product_id);
        const dependent = db.prepare("select event_id, device_seq, payload from outbox where generation = (select generation from device_state where id = 1) and status = 'pending' and device_seq > ? order by device_seq limit 1").get(event.device_seq) as { event_id: string; device_seq: number; payload: string } | undefined;
        if (dependent) {
          const dependentEnvelope = JSON.parse(dependent.payload) as Row;
          const dependentPayload = (dependentEnvelope.payload && typeof dependentEnvelope.payload === "object" ? dependentEnvelope.payload : {}) as Row;
          if (dependentEnvelope.type === "price_change" && text(dependentPayload.product_id) === productId && localVersion !== null) {
            dependentEnvelope.base_version = localVersion;
            if (typeof correctedCents === "number") {
              applyCorrectedPrice(dependentPayload, correctedCents, replacement.confirm_zero);
              const history = db.prepare("select id from price_history where id = ?").get(dependent.event_id);
              if (history) db.prepare("update price_history set new_centavos = ? where id = ?").run(correctedCents, dependent.event_id);
            }
            const kept = moneyAmount(dependentPayload.centavos);
            if (typeof kept === "number") db.prepare("update products set selling_price_centavos = ? where id = ?").run(kept, productId);
            dependentEnvelope.payload = dependentPayload;
            db.prepare("update outbox set payload = ?, payload_hash = ?, base_version = ? where event_id = ?").run(JSON.stringify(dependentEnvelope), eventHash(dependentEnvelope), dependentEnvelope.base_version, dependent.event_id);
            writeAudit(db, dependent, dependent.payload, dependentEnvelope, input.reason.trim(), reviewerId, dependentPayload, conflict.remote_value);
            localVersion += 1;
          }
        }
      }
      if (localVersion !== null) {
        const productId = text(payload.product_id);
        if (productId) db.prepare("update products set record_version = ? where id = ?").run(localVersion, productId);
      }
      envelope.payload = payload;
      db.prepare("update outbox set payload = ?, payload_hash = ?, base_version = ?, status = 'pending', rejection_reason = null, next_retry_at = null where event_id = ?").run(JSON.stringify(envelope), eventHash(envelope), envelope.base_version ?? null, event.event_id);
      writeAudit(db, event, event.payload, envelope, input.reason.trim(), reviewerId, payload, conflict.remote_value);
      finishConflict(db, input.conflictId);
    }).immediate();
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    return { ok: true, held: true };
  }
  return { ok: true, held: false };
}

export function startSyncSchedule(db: KioskSqlite, cloud: CloudApi | null): { run: (force?: boolean) => Promise<SyncOutcome>; stop: () => void; drain: () => Promise<void> } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let wait = 1000;
  let delay = 1000;
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (force: boolean) => {
    if (stopped) return Promise.resolve("ok" as SyncOutcome);
    const run = chain.then(async () => {
      if (stopped) return "ok" as SyncOutcome;
      const outcome = await runSync(db, cloud, { force });
      if (outcome === "network" || outcome === "unauthorized") {
        delay = wait;
        wait = Math.min(wait * 2, 300_000);
      } else if (outcome !== "busy") {
        wait = 1000;
        delay = 30_000;
      }
      return outcome;
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const arm = () => {
    if (stopped) return;
    timer = setTimeout(() => { void enqueue(false).finally(arm); }, delay);
  };
  void enqueue(true).finally(arm);
  return {
    run: (force = true) => enqueue(force),
    stop() { stopped = true; if (timer) clearTimeout(timer); },
    drain: () => chain,
  };
}
