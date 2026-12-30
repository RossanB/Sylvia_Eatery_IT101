import { createHash } from "node:crypto";
import fs from "node:fs";
import { allowlistedSync, cell, fileHash, headerIndex, normalizeName, parseCsv, privateHeader, quoteExport, type ImportType } from "./import-csv.js";
import { finishRename, ownerFile, partialFile, readJobFile, removeJobFiles, writeOwner, writePartial } from "./import-files.js";
import { decideMatch, emptyDraftEvidence, emptyMatchContext, formatName, identifierText, linkIdentity, namesCompatible, packToken, rememberDraft, salesFingerprint, sameMultiset, sizeToken, variantKey, type CatalogProduct, type MatchContext, type RowIdentity, type SourceMapping } from "./import-match.js";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { verifierOpen, type SessionRow } from "./auth.js";
import { assertRecoveryMutation } from "./recovery-holds.js";
import { outbox } from "./schema.js";

export class LedgerError extends Error {}

type Actor = { id: string; role: "admin" | "staff"; employeeId: string };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    entries.sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function hashBody(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function state(db: KioskSqlite) {
  return db.prepare("select * from device_state where id = 1").get() as {
    device_id: string;
    generation: number;
    high_water: string | null;
    clock_hold: number;
    last_successful_sync_at: string | null;
    fence_status: string;
  };
}

export function observeClock(db: KioskSqlite, now = new Date()): void {
  const current = state(db);
  const iso = now.toISOString();
  if (current.clock_hold || (current.high_water && iso < current.high_water)) {
    db.prepare("update device_state set clock_hold = 1 where id = 1").run();
    throw new LedgerError("The kiosk clock is behind the last observed time.");
  }
  if (!current.high_water || iso > current.high_water) {
    db.prepare("update device_state set high_water = ? where id = 1").run(iso);
  }
}

export function verifierExpired(db: KioskSqlite, now = new Date()): boolean {
  const current = state(db);
  if (!current.last_successful_sync_at) return false;
  const expiry = new Date(current.last_successful_sync_at).getTime() + 7 * 24 * 60 * 60 * 1000;
  return now.getTime() > expiry;
}

function assertOpen(db: KioskSqlite, session: SessionRow, now: Date): void {
  if (session.locked) throw new LedgerError("This session is locked.");
  if (!verifierOpen(db, session.identity_id, now) || verifierExpired(db, now)) throw new LedgerError("The offline verifier has expired.");
  const current = state(db);
  if (!current.generation) throw new LedgerError("This kiosk has no generation.");
}

export function guardClock(db: KioskSqlite, now = new Date()): void {
  observeClock(db, now);
}

function nextSeq(db: KioskSqlite): number {
  const row = db.prepare("select last_allocated_seq + 1 as seq from device_state where id = 1").get() as { seq: number };
  db.prepare("update device_state set last_allocated_seq = ? where id = 1").run(row.seq);
  return row.seq;
}

function finiteInstant(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function assertForward(db: KioskSqlite, employeeId: string, at: string): void {
  if (!finiteInstant(at)) throw new LedgerError("That time is not valid.");
  const later = db.prepare("select 1 from attendance_events where employee_id = ? and occurred_at > ?").get(employeeId, at);
  if (later) throw new LedgerError("That time is behind an event already recorded.");
}

function assertQuantity(value: number, allowZero = false): void {
  if (!Number.isInteger(value) || value < 0 || value >= 1_000_000_000 || (!allowZero && value <= 0)) {
    throw new LedgerError("Check the quantity.");
  }
}

export function manilaDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(now);
}

function assertRecoveryOpen(db: KioskSqlite, mutation: { type: string; payload?: Record<string, unknown>; movementId?: string; submissionId?: string; shiftId?: string }): void {
  try {
    assertRecoveryMutation(db, mutation);
  } catch (error) {
    throw new LedgerError(error instanceof Error ? error.message : "This record is waiting for generation recovery reconciliation.");
  }
}

function push(db: KioskSqlite, actor: Actor, operationId: string, type: string, payload: Record<string, unknown>, baseVersion: number | null, eventId: string = crypto.randomUUID()): string {
  const current = state(db);
  if (current.fence_status === "hold") throw new LedgerError("This kiosk is in a fencing hold.");
  assertRecoveryOpen(db, { type, payload });
  const created = new Date().toISOString();
  const seq = nextSeq(db);
  const envelope = {
    event_id: eventId,
    type,
    actor_profile_id: actor.id,
    device_id: current.device_id,
    generation: current.generation,
    device_seq: seq,
    payload_version: 2,
    schema_version: 1,
    base_version: baseVersion,
    payload,
    created_at: created,
  };
  db.prepare(`insert into outbox (event_id, operation_id, device_seq, generation, event_type, payload_version, base_version, payload, created_at, status)
    values (?, ?, ?, ?, ?, 2, ?, ?, ?, 'pending')`).run(eventId, operationId, seq, current.generation, type, baseVersion, JSON.stringify(envelope), created);
  return eventId;
}

function runOperation<T>(db: KioskSqlite, session: SessionRow, operationId: string, operationType: string, body: unknown, work: (actor: Actor) => T, now = new Date()): T {
  guardClock(db, now);
  return db.transaction(() => {
    assertOpen(db, session, now);
    const hash = hashBody({ operationType, body });
    const existing = db.prepare("select actor_id, payload_hash, result_json from operation_results where operation_id = ?").get(operationId) as
      | { actor_id: string; payload_hash: string; result_json: string }
      | undefined;
    if (existing) {
      if (existing.actor_id !== session.identity_id || existing.payload_hash !== hash) throw new LedgerError("This operation does not match the stored result.");
      return JSON.parse(existing.result_json) as T;
    }
    const actor: Actor = { id: session.identity_id, role: session.role, employeeId: session.employee_id };
    const result = work(actor);
    db.prepare("insert into operation_results (operation_id, actor_id, payload_hash, result_json, operation_type) values (?, ?, ?, ?, ?)").run(
      operationId, actor.id, hash, JSON.stringify(result), operationType,
    );
    return result;
  }).immediate();
}

function openReconcile(db: KioskSqlite, productId: string): void {
  db.prepare("insert into stock_reconcile (product_id) values (?) on conflict (product_id) do nothing").run(productId);
}

function closeReconcile(db: KioskSqlite, productId: string): void {
  const row = db.prepare("select quantity, has_baseline from stock_balances where product_id = ?").get(productId) as { quantity: number | null; has_baseline: number } | undefined;
  if (row?.has_baseline) {
    const sum = (db.prepare("select coalesce(sum(quantity), 0) as n from stock_batches where product_id = ?").get(productId) as { n: number }).n;
    if (row.quantity !== sum) throw new LedgerError("The stock balance does not match its batches.");
  }
  db.prepare("delete from stock_reconcile where product_id = ?").run(productId);
}

function balance(db: KioskSqlite, productId: string) {
  return db.prepare("select * from stock_balances where product_id = ?").get(productId) as {
    quantity: number | null;
    has_baseline: number;
    inventory_revision: number;
  };
}

function product(db: KioskSqlite, productId: string) {
  const row = db.prepare("select * from products where id = ?").get(productId) as { id: string; track_stock: number; status: string; record_version: number; name: string } | undefined;
  if (!row || row.status === "archived") throw new LedgerError("That product is not available.");
  return row;
}

export function saveDraft(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; name: string; sourceLabel: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "draft_upsert", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can save a product.");
    db.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode) values (?, ?, 'draft', 'piece', ?, null, null)")
      .run(input.productId, input.name, input.sourceLabel);
    db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(input.productId);
    push(db, actor, input.operationId, "draft_upsert", {
      product_id: input.productId, name: input.name, source_label: input.sourceLabel, base_unit: "piece",
    }, null, input.productId);
    return { ok: true as const, id: input.productId };
  }, now);
}

export function saveActiveProduct(db: KioskSqlite, session: SessionRow, input: {
  operationId: string; productId: string; name: string; priceCentavos: number | null; confirmZero?: boolean; category: string;
}, now?: Date) {
  return runOperation(db, session, input.operationId, "product_upsert", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can save a product.");
    const existing = db.prepare("select id, sku, record_version, status, source_label from products where id = ?").get(input.productId) as { sku: string | null; record_version: number; status: string; source_label: string | null } | undefined;
    const currentDevice = state(db);
    const lease = db.prepare(`select * from sku_lease
      where next_value <= range_end and (device_id is null or (device_id = ? and generation = ?))
      order by range_start limit 1`).get(currentDevice.device_id, currentDevice.generation) as { range_start: number; range_end: number; next_value: number; device_id: string | null; generation: number | null } | undefined;
    if (!existing?.sku && (!lease || lease.next_value > lease.range_end)) throw new LedgerError("No authorized SKU is available.");
    if (!existing?.sku && currentDevice.fence_status !== "healthy") throw new LedgerError("A SKU waits until this kiosk has checked in.");
    if (!existing?.sku && lease?.device_id && (lease.device_id !== currentDevice.device_id || lease.generation !== currentDevice.generation)) {
      throw new LedgerError("This SKU lease does not belong to this kiosk.");
    }
    let sku = existing?.sku ?? "";
    if (!existing?.sku) {
      if (!lease) throw new LedgerError("No authorized SKU is available.");
      while (lease.next_value <= lease.range_end && db.prepare("select 1 from sku_consumed where sku = ?").get(`SYL-${String(lease.next_value).padStart(5, "0")}`)) {
        db.prepare("update sku_lease set next_value = next_value + 1 where range_start = ? and range_end = ?").run(lease.range_start, lease.range_end);
        lease.next_value += 1;
      }
      if (lease.next_value > lease.range_end) throw new LedgerError("No authorized SKU is available.");
      sku = `SYL-${String(lease.next_value).padStart(5, "0")}`;
      db.prepare("update sku_lease set next_value = next_value + 1, device_id = ?, generation = ?").run(currentDevice.device_id, currentDevice.generation);
      db.prepare("insert into sku_consumed (sku, product_id, consumed_at) values (?, ?, ?)").run(sku, input.productId, new Date().toISOString());
    }
    if (!existing) {
      db.prepare("insert into products (id, sku, name, status, base_unit, source_label, selling_price_centavos, category) values (?, ?, ?, 'active', 'piece', ?, null, ?)")
        .run(input.productId, sku, input.name, input.name, input.category);
      db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(input.productId);
      push(db, actor, input.operationId, "product_upsert", {
        product_id: input.productId, sku, name: input.name, status: "active", base_unit: "piece", category: input.category,
        source_label: input.name, track_stock: true,
      }, null);
    } else {
      db.prepare("update products set sku = ?, name = ?, status = 'active', category = ?, record_version = record_version + 1 where id = ?")
        .run(sku, input.name, input.category, input.productId);
      push(db, actor, input.operationId, "product_upsert", {
        product_id: input.productId, sku, name: input.name, status: "active", base_unit: "piece", category: input.category,
        source_label: existing.source_label ?? input.name, track_stock: true,
      }, existing.record_version);
    }
    if (input.priceCentavos !== null) {
      if (input.priceCentavos === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero price.");
      const previous = (db.prepare("select selling_price_centavos from products where id = ?").get(input.productId) as { selling_price_centavos: number | null }).selling_price_centavos;
      const priceEvent = crypto.randomUUID();
      db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(priceEvent, input.productId, previous, input.priceCentavos, actor.id, new Date().toISOString());
      db.prepare("update products set selling_price_centavos = ?, record_version = record_version + 1 where id = ?").run(input.priceCentavos, input.productId);
      const version = (db.prepare("select record_version from products where id = ?").get(input.productId) as { record_version: number }).record_version;
      push(db, actor, input.operationId, "price_change", {
        product_id: input.productId, centavos: input.priceCentavos,
      }, version - 1, priceEvent);
      db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, 'open')").run(priceEvent, input.productId);
    }
    return { ok: true as const, id: input.productId };
  }, now);
}

type StockLine = { productId: string; quantity: number; note: string; expiresOn?: string };

function receiptLines(input: { lines?: StockLine[]; productId?: string; quantity?: number; note?: string; expiresOn?: string }): StockLine[] {
  if (input.lines) return input.lines;
  if (input.productId !== undefined && input.quantity !== undefined) {
    return [{ productId: input.productId, quantity: input.quantity, note: input.note ?? "", expiresOn: input.expiresOn }];
  }
  return [];
}

export function postReceipt(db: KioskSqlite, session: SessionRow, input: {
  operationId: string; lines?: StockLine[]; productId?: string; quantity?: number; note?: string; expiresOn?: string;
}, now?: Date) {
  const lines = receiptLines(input);
  return runOperation(db, session, input.operationId, "stock_receipt", { operationId: input.operationId, lines }, (actor) => {
    assertRecoveryOpen(db, { type: "stock_receipt", payload: { lines: lines.map((line) => ({ product_id: line.productId })) } });
    if (lines.length === 0) throw new LedgerError("A receipt needs at least one line.");
    const prepared = lines.map((line) => {
      const item = product(db, line.productId);
      if (!item.track_stock) throw new LedgerError("This product is not tracked.");
      assertQuantity(line.quantity);
      if (line.expiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(line.expiresOn)) throw new LedgerError("Check the expiry date.");
      return { line, current: balance(db, line.productId) };
    });
    const additions = new Map<string, number>();
    for (const row of prepared) {
      if (!row.current.has_baseline) continue;
      additions.set(row.line.productId, (additions.get(row.line.productId) ?? 0) + row.line.quantity);
    }
    for (const [productId, added] of additions) {
      const current = balance(db, productId);
      if ((current.quantity ?? 0) + added >= 1_000_000_000) throw new LedgerError("That receipt exceeds the stock limit.");
    }
    const payloadLines: Array<Record<string, unknown>> = [];
    const movementIds: string[] = [];
    const touched = new Set<string>();
    for (const productId of additions.keys()) openReconcile(db, productId);
    for (const row of prepared) {
      const lineId = crypto.randomUUID();
      const batchId = row.current.has_baseline ? crypto.randomUUID() : null;
      if (row.current.has_baseline && batchId) {
        db.prepare("insert into stock_batches (id, product_id, quantity, expires_on, created_at) values (?, ?, ?, ?, ?)").run(batchId, row.line.productId, row.line.quantity, row.line.expiresOn ?? null, new Date().toISOString());
        touched.add(row.line.productId);
      }
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_receipt', ?, 'in', ?, ?, ?, ?)")
        .run(lineId, row.line.productId, row.line.quantity, row.line.note, batchId, row.current.has_baseline ? 1 : 0, new Date().toISOString());
      movementIds.push(lineId);
      payloadLines.push({
        product_id: row.line.productId, quantity: row.line.quantity, note: row.line.note, expires_on: row.line.expiresOn ?? null,
        line_id: lineId, batch_id: batchId,
      });
    }
    for (const [productId, added] of additions) {
      db.prepare("update stock_balances set quantity = quantity + ?, inventory_revision = inventory_revision + 1 where product_id = ?").run(added, productId);
      db.prepare("update count_submissions set status = 'stale' where product_id = ? and status = 'pending'").run(productId);
    }
    for (const productId of touched) closeReconcile(db, productId);
    const eventId = push(db, actor, input.operationId, "stock_receipt", { lines: payloadLines }, null);
    for (const movementId of movementIds) db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const, duplicate: false };
  }, now);
}

function pickBatch(db: KioskSqlite, productId: string, quantity: number, spoilage: boolean): string {
  const today = manilaDay();
  const rows = db.prepare("select id, quantity, expires_on, blocked, created_at from stock_batches where product_id = ? and quantity > 0").all(productId) as Array<{
    id: string; quantity: number; expires_on: string | null; blocked: number; created_at: string;
  }>;
  const eligible = rows.filter((row) => spoilage || (row.blocked === 0 && (row.expires_on === null || row.expires_on >= today)));
  eligible.sort((left, right) => {
    if ((left.expires_on === null) !== (right.expires_on === null)) return left.expires_on === null ? 1 : -1;
    if (left.expires_on !== right.expires_on) return String(left.expires_on).localeCompare(String(right.expires_on));
    if (left.created_at !== right.created_at) return left.created_at.localeCompare(right.created_at);
    return left.id.localeCompare(right.id);
  });
  const needed = Math.max(quantity, 1);
  const cover = eligible.find((row) => row.quantity >= needed);
  if (cover) return cover.id;
  if (eligible.reduce((sum, row) => sum + row.quantity, 0) >= needed) throw new LedgerError("needs_multiple_batches");
  throw new LedgerError("There is not enough stock in one batch.");
}

function absorbCountDelta(db: KioskSqlite, productId: string, delta: number): string {
  if (delta > 0) {
    const batch = db.prepare("select id from stock_batches where product_id = ? order by created_at, id limit 1").get(productId) as { id: string } | undefined;
    if (!batch) throw new LedgerError("That batch cannot absorb the change.");
    const updated = db.prepare("update stock_batches set quantity = quantity + ? where id = ? and quantity + ? >= 0 and quantity + ? < 1000000000").run(delta, batch.id, delta, delta) as { changes: number };
    if (updated.changes !== 1) throw new LedgerError("That batch cannot absorb the change.");
    return batch.id;
  }
  return applyBatchDelta(db, productId, delta, true);
}

function applyBatchDelta(db: KioskSqlite, productId: string, delta: number, spoilage: boolean): string {
  const batchId = delta < 0 ? pickBatch(db, productId, -delta, spoilage) : pickBatch(db, productId, 1, spoilage);
  const updated = db.prepare("update stock_batches set quantity = quantity + ? where id = ? and quantity + ? >= 0 and quantity + ? < 1000000000").run(delta, batchId, delta, delta) as { changes: number };
  if (updated.changes !== 1) throw new LedgerError("That batch cannot absorb the change.");
  return batchId;
}

export function postRemoval(db: KioskSqlite, session: SessionRow, input: {
  operationId: string; productId: string; quantity: number; note: string; type: "damage" | "spoilage" | "supplier_return" | "manual_removal";
}, now?: Date) {
  return runOperation(db, session, input.operationId, "stock_removal", input, (actor) => {
    assertRecoveryOpen(db, { type: `stock_${input.type}`, payload: { product_id: input.productId } });
    const item = product(db, input.productId);
    if (!item.track_stock) throw new LedgerError("This product is not tracked.");
    if (session.role !== "admin" && (input.type === "supplier_return" || input.type === "manual_removal")) throw new LedgerError("Only an admin can post that removal.");
    assertQuantity(input.quantity);
    const current = balance(db, input.productId);
    const movementId = crypto.randomUUID();
    let batchId: string | null = null;
    if (current.has_baseline) {
      openReconcile(db, input.productId);
      batchId = applyBatchDelta(db, input.productId, -input.quantity, input.type === "spoilage");
      db.prepare("update stock_balances set quantity = quantity - ?, inventory_revision = inventory_revision + 1 where product_id = ?").run(input.quantity, input.productId);
      closeReconcile(db, input.productId);
      db.prepare("update count_submissions set status = 'stale' where product_id = ? and status = 'pending'").run(input.productId);
    }
    db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, ?, ?, 'out', ?, ?, ?, ?)")
      .run(movementId, input.productId, `stock_${input.type}`, input.quantity, input.note, batchId, current.has_baseline ? 1 : 0, new Date().toISOString());
    const eventId = push(db, actor, input.operationId, `stock_${input.type}`, {
      product_id: input.productId, quantity: input.quantity, note: input.note, movement_id: movementId, batch_id: batchId,
    }, null);
    db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const, duplicate: false };
  }, now);
}

export function postOpening(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; counted: number; confirmZero?: boolean }, now?: Date) {
  return runOperation(db, session, input.operationId, "stock_opening", input, (actor) => {
    assertRecoveryOpen(db, { type: "stock_opening", payload: { product_id: input.productId } });
    const item = product(db, input.productId);
    if (!item.track_stock) throw new LedgerError("This product is not tracked.");
    assertQuantity(input.counted, true);
    if (input.counted === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero count.");
    const current = balance(db, input.productId);
    if (current.has_baseline) throw new LedgerError("An opening count is already saved.");
    const batchId = crypto.randomUUID();
    const movementId = crypto.randomUUID();
    openReconcile(db, input.productId);
    db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, ?, ?)").run(batchId, input.productId, input.counted, new Date().toISOString());
    db.prepare("update stock_balances set quantity = ?, has_baseline = 1, inventory_revision = inventory_revision + 1 where product_id = ?").run(input.counted, input.productId);
    closeReconcile(db, input.productId);
    db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_opening', ?, 'set', 'Opening count', ?, 1, ?)")
      .run(movementId, input.productId, input.counted, batchId, new Date().toISOString());
    const eventId = push(db, actor, input.operationId, "stock_opening", {
      product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero), batch_id: batchId, movement_id: movementId,
    }, null);
    db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const, pending: false };
  }, now);
}

export function postCount(db: KioskSqlite, session: SessionRow, input: { operationId: string; submissionId: string; productId: string; counted: number; confirmZero?: boolean }, now?: Date) {
  return runOperation(db, session, input.operationId, "stock_count", input, (actor) => {
    assertRecoveryOpen(db, { type: "stock_count_adjustment", payload: { product_id: input.productId, submission_id: input.submissionId } });
    const item = product(db, input.productId);
    if (!item.track_stock) throw new LedgerError("This product is not tracked.");
    const current = balance(db, input.productId);
    if (!current.has_baseline) {
      assertQuantity(input.counted, true);
      if (input.counted === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero count.");
      const batchId = crypto.randomUUID();
      const movementId = crypto.randomUUID();
      openReconcile(db, input.productId);
      db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, ?, ?)").run(batchId, input.productId, input.counted, new Date().toISOString());
      db.prepare("update stock_balances set quantity = ?, has_baseline = 1, inventory_revision = inventory_revision + 1 where product_id = ?").run(input.counted, input.productId);
      closeReconcile(db, input.productId);
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_opening', ?, 'set', 'Opening count', ?, 1, ?)").run(movementId, input.productId, input.counted, batchId, new Date().toISOString());
      const eventId = push(db, actor, input.operationId, "stock_opening", {
        product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero), batch_id: batchId, movement_id: movementId,
      }, null);
      db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
      return { ok: true as const, pending: false };
    }
    assertQuantity(input.counted, true);
    if (input.counted === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero count.");
    const pending = input.counted !== current.quantity && session.role !== "admin";
    const movementId = pending ? null : crypto.randomUUID();
    let batchId: string | null = null;
    if (!pending && input.counted !== current.quantity) {
      const delta = input.counted - (current.quantity ?? 0);
      openReconcile(db, input.productId);
      batchId = absorbCountDelta(db, input.productId, delta);
      db.prepare("update stock_balances set quantity = ?, inventory_revision = inventory_revision + 1 where product_id = ?").run(input.counted, input.productId);
      closeReconcile(db, input.productId);
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_count_adjustment', ?, ?, 'Count adjustment', ?, 1, ?)")
        .run(movementId, input.productId, Math.abs(delta), delta > 0 ? "in" : "out", batchId, new Date().toISOString());
    } else if (!pending && movementId) {
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, affects_balance, created_at) values (?, ?, 'stock_count_adjustment', 0, 'note', 'Count matches', 0, ?)")
        .run(movementId, input.productId, new Date().toISOString());
    }
    db.prepare("insert into count_submissions (id, product_id, counted, recorded_quantity, inventory_revision, status, movement_id, submitter_id, created_at, confirm_zero) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(input.submissionId, input.productId, input.counted, current.quantity, current.inventory_revision, pending ? "pending" : "approved", movementId, actor.id, new Date().toISOString(), input.confirmZero ? 1 : 0);
    const eventId = push(db, actor, input.operationId, "stock_count_adjustment", {
      product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero),
      inventory_revision: current.inventory_revision, submission_id: input.submissionId, verification_id: input.counted === current.quantity ? input.submissionId : null,
      movement_id: movementId, batch_id: batchId, decision: pending ? null : "approved",
    }, null);
    if (movementId) db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const, pending };
  }, now);
}

export function decideCount(db: KioskSqlite, session: SessionRow, input: { operationId: string; submissionId: string; decision: "approved" | "rejected"; reason?: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "stock_count_adjustment", input, (actor) => {
    assertRecoveryOpen(db, { type: "stock_count_adjustment", submissionId: input.submissionId });
    if (session.role !== "admin") throw new LedgerError("Only an admin can decide a count.");
    const submission = db.prepare("select * from count_submissions where id = ?").get(input.submissionId) as {
      product_id: string; counted: number; status: string; inventory_revision: number; confirm_zero: number; submitter_id: string;
    } | undefined;
    if (!submission) throw new LedgerError("That count was not found.");
    if (submission.status !== "pending") throw new LedgerError("That count is already resolved.");
    const item = product(db, submission.product_id);
    if (!item.track_stock) throw new LedgerError("This product is not tracked.");
    const current = balance(db, submission.product_id);
    if (submission.inventory_revision !== current.inventory_revision) throw new LedgerError("That count is stale.");
    let movementId: string | null = null;
    let batchId: string | null = null;
    if (input.decision === "approved" && submission.counted !== current.quantity) {
      movementId = crypto.randomUUID();
      const delta = submission.counted - (current.quantity ?? 0);
      openReconcile(db, submission.product_id);
      batchId = absorbCountDelta(db, submission.product_id, delta);
      const balanceUpdate = db.prepare("update stock_balances set quantity = ?, inventory_revision = inventory_revision + 1 where product_id = ?").run(submission.counted, submission.product_id) as { changes: number };
      if (balanceUpdate.changes !== 1) throw new LedgerError("The balance cannot absorb the change.");
      closeReconcile(db, submission.product_id);
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_count_adjustment', ?, ?, 'Count adjustment', ?, 1, ?)")
        .run(movementId, submission.product_id, Math.abs(delta), delta > 0 ? "in" : "out", batchId, new Date().toISOString());
    }
    db.prepare("update count_submissions set status = ?, movement_id = ?, reviewer_id = ?, decided_at = ?, reason = ? where id = ?").run(
      input.decision, movementId, actor.id, new Date().toISOString(), input.reason ?? null, input.submissionId,
    );
    const eventId = push(db, actor, input.operationId, "stock_count_adjustment", {
      product_id: submission.product_id, counted: submission.counted, confirm_zero: submission.confirm_zero === 1,
      inventory_revision: submission.inventory_revision, submission_id: input.submissionId, decision: input.decision,
      movement_id: movementId, batch_id: batchId, reason: input.reason ?? null,
    }, null);
    if (movementId) db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const };
  }, now);
}

export function reverseMovement(db: KioskSqlite, session: SessionRow, input: { operationId: string; movementId: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "stock_reversal", input, (actor) => {
    assertRecoveryOpen(db, { type: "stock_reversal", movementId: input.movementId });
    if (session.role !== "admin") throw new LedgerError("Only an admin can reverse a movement.");
    const movement = db.prepare("select * from stock_movements where id = ?").get(input.movementId) as {
      id: string; event_id: string | null; product_id: string; movement_type: string; quantity: number; direction: string; batch_id: string | null; affects_balance: number;
    };
    if (!movement || movement.movement_type === "stock_opening" || movement.direction === "set") throw new LedgerError("That movement cannot be reversed.");
    if (db.prepare("select 1 from stock_reversals where original_movement_id = ?").get(movement.id)) throw new LedgerError("That movement is already reversed.");
    const reversalId = crypto.randomUUID();
    if (movement.affects_balance && movement.batch_id && (movement.direction === "in" || movement.direction === "out")) {
      const delta = movement.direction === "in" ? -movement.quantity : movement.quantity;
      openReconcile(db, movement.product_id);
      const batchUpdate = db.prepare("update stock_batches set quantity = quantity + ? where id = ? and quantity + ? >= 0 and quantity + ? < 1000000000").run(delta, movement.batch_id, delta, delta) as { changes: number };
      if (batchUpdate.changes !== 1) throw new LedgerError("That batch cannot absorb the reversal.");
      const balanceUpdate = db.prepare("update stock_balances set quantity = quantity + ?, inventory_revision = inventory_revision + 1 where product_id = ? and quantity + ? >= 0").run(delta, movement.product_id, delta) as { changes: number };
      if (balanceUpdate.changes !== 1) throw new LedgerError("The balance cannot absorb the reversal.");
      closeReconcile(db, movement.product_id);
    }
    db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_reversal', ?, ?, 'Reversal', ?, ?, ?)")
      .run(reversalId, movement.product_id, movement.quantity, movement.direction === "in" ? "out" : movement.direction === "out" ? "in" : "note", movement.batch_id, movement.affects_balance, new Date().toISOString());
    const eventId = push(db, actor, input.operationId, "stock_reversal", {
      original_event_id: movement.event_id, lines: [{ original_movement_id: movement.id, reversal_movement_id: reversalId }],
    }, null);
    db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, reversalId);
    db.prepare("insert into stock_reversals (original_movement_id, reversal_movement_id, reversal_event_id) values (?, ?, ?)").run(movement.id, reversalId, eventId);
    return { ok: true as const };
  }, now);
}

export function clock(db: KioskSqlite, session: SessionRow, input: { operationId: string; kind: "in" | "out"; at?: string }, now = new Date()) {
  return runOperation(db, session, input.operationId, "attendance_clock", input, (actor) => {
    assertRecoveryOpen(db, { type: input.kind === "in" ? "attendance_clock_in" : "attendance_clock_out", payload: { employee_id: actor.employeeId } });
    const open = db.prepare("select * from attendance_shifts where employee_id = ? and clock_out is null").get(actor.employeeId) as { id: string; clock_in: string } | undefined;
    const at = input.at ?? now.toISOString();
    if (input.kind === "in") {
      if (open) throw new LedgerError("Already clocked in.");
      assertForward(db, actor.employeeId, at);
      const shiftId = crypto.randomUUID();
      db.prepare("insert into attendance_shifts (id, employee_id, clock_in) values (?, ?, ?)").run(shiftId, actor.employeeId, at);
      const eventId = push(db, actor, input.operationId, "attendance_clock_in", { employee_id: actor.employeeId, shift_id: shiftId, occurred_at: at }, null, crypto.randomUUID());
      db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values (?, ?, ?, 'attendance_clock_in', ?)").run(eventId, shiftId, actor.employeeId, at);
      return { ok: true as const };
    }
    if (!open) throw new LedgerError("Clock in first.");
    const openBreak = db.prepare("select id from attendance_breaks where shift_id = ? and ended_at is null").get(open.id);
    if (openBreak) throw new LedgerError("End the open break first.");
    assertForward(db, actor.employeeId, at);
    if (at < open.clock_in) throw new LedgerError("A clock-out cannot precede the clock-in.");
    db.prepare("update attendance_shifts set clock_out = ? where id = ?").run(at, open.id);
    const eventId = push(db, actor, input.operationId, "attendance_clock_out", { employee_id: actor.employeeId, shift_id: open.id, occurred_at: at }, null);
    db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values (?, ?, ?, 'attendance_clock_out', ?)").run(eventId, open.id, actor.employeeId, at);
    return { ok: true as const };
  }, now);
}

export function toggleBreak(db: KioskSqlite, session: SessionRow, input: { operationId: string; at?: string }, now = new Date()) {
  return runOperation(db, session, input.operationId, "attendance_break", input, (actor) => {
    assertRecoveryOpen(db, { type: "attendance_break_start", payload: { employee_id: actor.employeeId } });
    const open = db.prepare("select id, clock_in from attendance_shifts where employee_id = ? and clock_out is null").get(actor.employeeId) as { id: string; clock_in: string } | undefined;
    if (!open) throw new LedgerError("Clock in first.");
    const current = db.prepare("select id, started_at from attendance_breaks where shift_id = ? and ended_at is null").get(open.id) as { id: string; started_at: string } | undefined;
    const at = input.at ?? now.toISOString();
    assertForward(db, actor.employeeId, at);
    if (!current) {
      const breakId = crypto.randomUUID();
      db.prepare("insert into attendance_breaks (id, shift_id, started_at) values (?, ?, ?)").run(breakId, open.id, at);
      const eventId = push(db, actor, input.operationId, "attendance_break_start", { employee_id: actor.employeeId, shift_id: open.id, break_id: breakId, occurred_at: at }, null);
      db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values (?, ?, ?, 'attendance_break_start', ?)").run(eventId, open.id, actor.employeeId, at);
    } else {
      db.prepare("update attendance_breaks set ended_at = ? where id = ?").run(at, current.id);
      const eventId = push(db, actor, input.operationId, "attendance_break_end", { employee_id: actor.employeeId, shift_id: open.id, break_id: current.id, occurred_at: at }, null);
      db.prepare("insert into attendance_events (id, shift_id, employee_id, event_type, occurred_at) values (?, ?, ?, 'attendance_break_end', ?)").run(eventId, open.id, actor.employeeId, at);
    }
    return { ok: true as const };
  }, now);
}

export function correctShift(db: KioskSqlite, session: SessionRow, input: { operationId: string; shiftId: string; reason: string; clockIn: string; clockOut: string | null; breakEnd?: string | null }, now?: Date) {
  return runOperation(db, session, input.operationId, "attendance_correction", input, (actor) => {
    assertRecoveryOpen(db, { type: "attendance_correction", shiftId: input.shiftId });
    if (session.role !== "admin") throw new LedgerError("Only an admin can correct attendance.");
    if (!input.reason.trim()) throw new LedgerError("Record why the attendance is being corrected.");
    if (!input.clockIn || !finiteInstant(input.clockIn)) throw new LedgerError("A correction needs a clock-in time.");
    if (input.clockOut && !finiteInstant(input.clockOut)) throw new LedgerError("That time is not valid.");
    if (input.breakEnd && !finiteInstant(input.breakEnd)) throw new LedgerError("That time is not valid.");
    if (input.clockOut && input.clockOut < input.clockIn) throw new LedgerError("A clock-out cannot precede the clock-in.");
    const shift = db.prepare("select * from attendance_shifts where id = ?").get(input.shiftId) as { clock_in: string; clock_out: string | null; record_version: number; employee_id: string } | undefined;
    if (!shift) throw new LedgerError("That shift was not found.");
    const openBreak = db.prepare("select id, started_at from attendance_breaks where shift_id = ? and ended_at is null").get(input.shiftId) as { id: string; started_at: string } | undefined;
    if (openBreak && !input.breakEnd) throw new LedgerError("End the open break as part of the correction.");
    if (input.breakEnd && (input.breakEnd < input.clockIn || (input.clockOut && input.breakEnd > input.clockOut))) throw new LedgerError("That break is outside the shift.");
    const end = input.clockOut ?? "9999-12-31T00:00:00.000Z";
    const overlap = db.prepare("select 1 from attendance_shifts where employee_id = ? and id != ? and clock_in < ? and coalesce(clock_out, '9999-12-31T00:00:00.000Z') > ?").get(shift.employee_id, input.shiftId, end, input.clockIn);
    if (overlap) throw new LedgerError("That correction overlaps another shift.");
    const breaks = db.prepare("select id, started_at, ended_at from attendance_breaks where shift_id = ?").all(input.shiftId) as Array<{ id: string; started_at: string; ended_at: string | null }>;
    for (const item of breaks) {
      const end = item.id === openBreak?.id ? input.breakEnd ?? null : item.ended_at;
      if (item.started_at < input.clockIn) throw new LedgerError("That break is outside the shift.");
      if (input.clockOut && !end) throw new LedgerError("End the open break as part of the correction.");
      if (end && (end < item.started_at || end < input.clockIn || (input.clockOut && end > input.clockOut))) throw new LedgerError("That break is outside the shift.");
    }
    if (openBreak && input.breakEnd) db.prepare("update attendance_breaks set ended_at = ? where id = ?").run(input.breakEnd, openBreak.id);
    const correctionId = crypto.randomUUID();
    db.prepare("insert into attendance_corrections (id, shift_id, reason, previous_clock_in, previous_clock_out, created_at) values (?, ?, ?, ?, ?, ?)").run(
      correctionId, input.shiftId, input.reason.trim(), shift.clock_in, shift.clock_out, new Date().toISOString(),
    );
    db.prepare("update attendance_shifts set clock_in = ?, clock_out = ?, record_version = record_version + 1 where id = ?").run(input.clockIn, input.clockOut, input.shiftId);
    push(db, actor, input.operationId, "attendance_correction", {
      correction_id: correctionId, shift_id: input.shiftId, employee_id: shift.employee_id,
      clock_in: input.clockIn, clock_out: input.clockOut, previous_clock_in: shift.clock_in, previous_clock_out: shift.clock_out,
      reason: input.reason.trim(), break_end: input.breakEnd ?? null,
    }, shift.record_version);
    return { ok: true as const };
  }, now);
}

const closingKeys = ["posImported", "importSkipped", "skipReason", "pendingProductsNoted", "spoilageNoted", "shiftsChecked", "backupNoted", "shiftExceptionReason"] as const;

export function closingViolation(checklist: Record<string, unknown>, closed: boolean, openShift: boolean): string | null {
  if (!closed) return null;
  const imported = checklist.posImported === true;
  const skipped = checklist.importSkipped === true;
  if (imported === skipped) return "Finish the required reviews before closing the day.";
  if (skipped && (typeof checklist.skipReason !== "string" || checklist.skipReason.trim() === "")) return "Finish the required reviews before closing the day.";
  for (const key of ["pendingProductsNoted", "spoilageNoted", "shiftsChecked", "backupNoted"] as const) {
    if (checklist[key] !== true) return "Finish the required reviews before closing the day.";
  }
  if (openShift && (typeof checklist.shiftExceptionReason !== "string" || checklist.shiftExceptionReason.trim() === "")) return "Finish the required reviews before closing the day.";
  return null;
}

export function saveClosing(db: KioskSqlite, session: SessionRow, input: { operationId: string; businessDate?: string; dayStatus: "open" | "closed"; checklist: Record<string, unknown>; reason?: string }, now = new Date()) {
  return runOperation(db, session, input.operationId, "closing_saved", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can close the day.");
    const businessDate = manilaDay(now);
    const openShift = Boolean(db.prepare("select 1 from attendance_shifts where clock_out is null").get());
    const existing = db.prepare("select day_status, checklist, record_version from closing_days where business_date = ?").get(businessDate) as { day_status: string; checklist: string; record_version: number } | undefined;
    const merged = { ...(existing ? JSON.parse(existing.checklist) as Record<string, unknown> : {}), ...input.checklist };
    if (existing?.day_status === "closed" && input.dayStatus === "closed") throw new LedgerError("That day is already closed.");
    if (existing?.day_status === "closed" && input.dayStatus === "open" && !input.reason?.trim()) throw new LedgerError("Record why the day is being reopened.");
    const problem = closingViolation(merged, input.dayStatus === "closed", openShift);
    if (problem) throw new LedgerError(problem);
    const nextVersion = (existing?.record_version ?? 0) + 1;
    db.prepare(`insert into closing_days (business_date, day_status, sync_status, checklist, record_version) values (?, ?, 'unsynced', ?, ?)
      on conflict (business_date) do update set day_status = excluded.day_status, checklist = excluded.checklist, sync_status = 'unsynced', record_version = excluded.record_version`).run(
      businessDate, input.dayStatus, JSON.stringify(merged), nextVersion,
    );
    push(db, actor, input.operationId, "closing_saved", {
      business_date: businessDate, day_status: input.dayStatus, checklist: merged, reopen_reason: input.reason ?? null,
    }, existing?.record_version ?? null);
    return { ok: true as const };
  }, now);
}

export function recordTrustedSync(db: KioskSqlite, at: string): void {
  const parsed = Date.parse(at);
  if (!Number.isFinite(parsed)) return;
  const device = db.prepare("select high_water from device_state where id = 1").get() as { high_water: string | null };
  if (device.high_water && Date.parse(device.high_water) > parsed) return;
  db.prepare("update device_state set high_water = ?, last_successful_sync_at = ? where id = 1").run(at, at);
  const expires = new Date(parsed + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`update offline_verifiers set verifier_expires_at = ?, fixture_at = null
    where synthetic = 0 and verifier_expires_at is not null and verifier_expires_at > ?
      and exists (
        select 1 from identities
        where identities.id = offline_verifiers.identity_id and identities.active = 1
          and identities.credential_epoch = offline_verifiers.credential_epoch
      )`).run(expires, at);
}

export function setTracking(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; enabled: boolean }, now?: Date) {
  return runOperation(db, session, input.operationId, "product_upsert", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can change tracking.");
    const item = product(db, input.productId);
    db.prepare("update products set track_stock = ?, record_version = record_version + 1 where id = ?").run(input.enabled ? 1 : 0, input.productId);
    push(db, actor, input.operationId, "product_upsert", {
      product_id: input.productId, name: item.name, track_stock: input.enabled, status: item.status,
    }, item.record_version);
    return { ok: true as const };
  }, now);
}

export function toggleRestock(db: KioskSqlite, session: SessionRow, input: { operationId: string; id: string; label?: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "restock_checkoff", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can check off a purchase.");
    const current = db.prepare("select checked, target_quantity, record_version from restock_items where id = ?").get(input.id) as { checked: number; target_quantity: number | null; record_version: number } | undefined;
    const next = current?.checked === 1 ? 0 : 1;
    const version = current?.record_version ?? 0;
    db.prepare("insert into restock_items (id, label, checked, target_quantity, record_version) values (?, ?, ?, ?, ?) on conflict (id) do update set checked = excluded.checked, record_version = restock_items.record_version + 1").run(
      input.id, input.label ?? input.id, next, current?.target_quantity ?? null, version + 1,
    );
    push(db, actor, input.operationId, "restock_checkoff", {
      product_id: input.id, purchased: next === 1, target_quantity: current?.target_quantity ?? null, base_version: version, record_version: version + 1,
    }, version);
    return { ok: true as const };
  }, now);
}

export function setRestockTarget(db: KioskSqlite, session: SessionRow, input: { operationId: string; id: string; target: number | null; label?: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "restock_target", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can set a reorder target.");
    if (input.target !== null && (!Number.isInteger(input.target) || input.target <= 0 || input.target >= 1_000_000_000)) throw new LedgerError("Check the reorder target.");
    const current = db.prepare("select checked, record_version from restock_items where id = ?").get(input.id) as { checked: number; record_version: number } | undefined;
    const version = current?.record_version ?? 0;
    db.prepare("insert into restock_items (id, label, checked, target_quantity, record_version) values (?, ?, ?, ?, ?) on conflict (id) do update set target_quantity = excluded.target_quantity, record_version = restock_items.record_version + 1").run(
      input.id, input.label ?? input.id, current?.checked ?? 0, input.target, version + 1,
    );
    push(db, actor, input.operationId, "restock_checkoff", {
      product_id: input.id, purchased: (current?.checked ?? 0) === 1, target_quantity: input.target, base_version: version, record_version: version + 1,
    }, version);
    return { ok: true as const };
  }, now);
}

export function completePosTask(db: KioskSqlite, session: SessionRow, input: { operationId: string; id: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "pos_task_done", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can finish a POS task.");
    const updated = db.prepare("update pos_tasks set status = 'done' where id = ? and status = 'open'").run(input.id) as { changes: number };
    if (updated.changes !== 1) throw new LedgerError("That POS task is not open.");
    push(db, actor, input.operationId, "pos_task_done", { task_id: input.id }, null);
    return { ok: true as const };
  }, now);
}

export function editProduct(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; name: string; category?: string; barcode?: string | null; priceCentavos?: number | null; confirmZero?: boolean; reviewNote?: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "product_edit", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can save a product.");
    const item = product(db, input.productId) as ReturnType<typeof product> & { source_label: string | null; base_unit: string; track_stock: number; category: string | null; barcode: string | null; review_note: string | null };
    db.prepare("update products set name = ?, category = coalesce(?, category), review_note = coalesce(?, review_note), barcode = coalesce(?, barcode), record_version = record_version + 1 where id = ?")
      .run(input.name, input.category ?? null, input.reviewNote ?? null, input.barcode ?? null, input.productId);
    const saved = db.prepare("select source_label, base_unit, track_stock, category, barcode, review_note, status from products where id = ?").get(input.productId) as {
      source_label: string | null; base_unit: string; track_stock: number; category: string | null; barcode: string | null; review_note: string | null; status: string;
    };
    push(db, actor, input.operationId, item.status === "draft" ? "draft_upsert" : "product_upsert", {
      product_id: input.productId, name: input.name, category: saved.category, status: saved.status,
      review_note: saved.review_note, barcode: saved.status === "draft" ? null : saved.barcode,
      source_label: saved.source_label, base_unit: saved.base_unit, track_stock: saved.track_stock === 1,
    }, item.record_version);
    if (input.priceCentavos !== undefined && input.priceCentavos !== null) {
      if (input.priceCentavos === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero price.");
      const previous = (db.prepare("select selling_price_centavos from products where id = ?").get(input.productId) as { selling_price_centavos: number | null }).selling_price_centavos;
      const priceEvent = crypto.randomUUID();
      db.prepare("insert into price_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(priceEvent, input.productId, previous, input.priceCentavos, actor.id, new Date().toISOString());
      db.prepare("update products set selling_price_centavos = ?, record_version = record_version + 1 where id = ?").run(input.priceCentavos, input.productId);
      const version = (db.prepare("select record_version from products where id = ?").get(input.productId) as { record_version: number }).record_version;
      push(db, actor, input.operationId, "price_change", { product_id: input.productId, centavos: input.priceCentavos, confirm_zero: Boolean(input.confirmZero) }, version - 1, priceEvent);
      db.prepare("insert into pos_tasks (id, product_id, status) values (?, ?, 'open')").run(priceEvent, input.productId);
    }
    return { ok: true as const, id: input.productId };
  }, now);
}

export function postProduction(db: KioskSqlite, session: SessionRow, input: {
  operationId: string; lines?: StockLine[]; productId?: string; quantity?: number; note?: string;
}, now?: Date) {
  const lines = receiptLines(input);
  return runOperation(db, session, input.operationId, "stock_production", { operationId: input.operationId, lines }, (actor) => {
    assertRecoveryOpen(db, { type: "stock_production", payload: { lines: lines.map((line) => ({ product_id: line.productId })) } });
    if (session.role !== "admin") throw new LedgerError("Only an admin can record production.");
    if (lines.length === 0) throw new LedgerError("Production needs at least one line.");
    const prepared = lines.map((line) => {
      const item = product(db, line.productId);
      if (!item.track_stock) throw new LedgerError("This product is not tracked.");
      assertQuantity(line.quantity);
      const current = balance(db, line.productId);
      if (!current.has_baseline) throw new LedgerError("Count this product before recording production.");
      return line;
    });
    const additions = new Map<string, number>();
    for (const line of prepared) additions.set(line.productId, (additions.get(line.productId) ?? 0) + line.quantity);
    for (const [productId, added] of additions) {
      const current = balance(db, productId);
      if ((current.quantity ?? 0) + added >= 1_000_000_000) throw new LedgerError("That receipt exceeds the stock limit.");
      openReconcile(db, productId);
    }
    const payloadLines: Array<Record<string, unknown>> = [];
    const movementIds: string[] = [];
    for (const line of prepared) {
      const batchId = crypto.randomUUID();
      const lineId = crypto.randomUUID();
      db.prepare("insert into stock_batches (id, product_id, quantity, created_at) values (?, ?, ?, ?)").run(batchId, line.productId, line.quantity, new Date().toISOString());
      db.prepare("insert into stock_movements (id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) values (?, ?, 'stock_production', ?, 'in', ?, ?, 1, ?)").run(lineId, line.productId, line.quantity, line.note, batchId, new Date().toISOString());
      movementIds.push(lineId);
      payloadLines.push({ product_id: line.productId, quantity: line.quantity, note: line.note, line_id: lineId, batch_id: batchId });
    }
    for (const [productId, added] of additions) {
      db.prepare("update stock_balances set quantity = quantity + ?, inventory_revision = inventory_revision + 1 where product_id = ?").run(added, productId);
      closeReconcile(db, productId);
    }
    const eventId = push(db, actor, input.operationId, "stock_production", { lines: payloadLines }, null);
    for (const movementId of movementIds) db.prepare("update stock_movements set event_id = ? where id = ?").run(eventId, movementId);
    return { ok: true as const };
  }, now);
}

export function setCost(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; costCentavos: number | null; confirmZero?: boolean }, now?: Date) {
  return runOperation(db, session, input.operationId, "cost_change", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can record a cost.");
    product(db, input.productId);
    if (input.costCentavos === 0 && !input.confirmZero) throw new LedgerError("Confirm a zero cost.");
    const previous = db.prepare("select cost_centavos from product_costs where product_id = ?").get(input.productId) as { cost_centavos: number | null } | undefined;
    db.prepare("insert into cost_history (id, product_id, old_centavos, new_centavos, actor_id, created_at) values (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), input.productId, previous?.cost_centavos ?? null, input.costCentavos, actor.id, new Date().toISOString());
    db.prepare("insert into product_costs (product_id, cost_centavos) values (?, ?) on conflict (product_id) do update set cost_centavos = excluded.cost_centavos").run(input.productId, input.costCentavos);
    push(db, actor, input.operationId, "cost_change", { product_id: input.productId, centavos: input.costCentavos, confirm_zero: Boolean(input.confirmZero) }, null);
    return { ok: true as const };
  }, now);
}

export function addAlias(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; alias: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "product_alias", input, () => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can save an alias.");
    product(db, input.productId);
    if (!input.alias.trim()) throw new LedgerError("An alias needs a name.");
    db.prepare("insert into product_aliases (id, product_id, alias) values (?, ?, ?)").run(crypto.randomUUID(), input.productId, input.alias.trim());
    return { ok: true as const, localOnly: true as const };
  }, now);
}

export function setUnit(db: KioskSqlite, session: SessionRow, input: { operationId: string; productId: string; packFactor: number }, now?: Date) {
  return runOperation(db, session, input.operationId, "product_unit", input, () => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can confirm a unit.");
    product(db, input.productId);
    if (!Number.isInteger(input.packFactor) || input.packFactor <= 0) throw new LedgerError("A pack factor must be a positive whole number.");
    db.prepare("insert into product_units (product_id, base_unit, pack_factor) values (?, 'piece', ?) on conflict (product_id) do update set pack_factor = excluded.pack_factor").run(input.productId, input.packFactor);
    return { ok: true as const, localOnly: true as const };
  }, now);
}

export function findByBarcode(db: KioskSqlite, barcode: string): { id: string; name: string } | undefined {
  return db.prepare("select id, name from products where barcode = ? and status = 'active'").get(barcode) as { id: string; name: string } | undefined;
}

export function manilaWorkedMinutes(db: KioskSqlite, employeeId: string, day: string): number {
  const shifts = db.prepare("select id, clock_in, clock_out from attendance_shifts where employee_id = ?").all(employeeId) as Array<{ id: string; clock_in: string; clock_out: string | null }>;
  let minutes = 0;
  for (const shift of shifts) {
    const startDay = manilaDay(new Date(shift.clock_in));
    if (startDay !== day) continue;
    const end = shift.clock_out ? new Date(shift.clock_out).getTime() : Date.now();
    let span = Math.max(0, Math.round((end - new Date(shift.clock_in).getTime()) / 60000));
    const breaks = db.prepare("select started_at, ended_at from attendance_breaks where shift_id = ?").all(shift.id) as Array<{ started_at: string; ended_at: string | null }>;
    for (const item of breaks) {
      const breakEnd = item.ended_at ? new Date(item.ended_at).getTime() : Date.now();
      span -= Math.max(0, Math.round((breakEnd - new Date(item.started_at).getTime()) / 60000));
    }
    minutes += Math.max(0, span);
  }
  return minutes;
}

export function recoverClock(db: KioskSqlite, actorId: string, reason: string, now = new Date()): void {
  if (!reason.trim()) throw new LedgerError("Record why the clock is being recovered.");
  const observedAt = now.toISOString();
  const current = state(db);
  if (current.high_water && observedAt < current.high_water) throw new LedgerError("The clock is still behind the last observed time.");
  db.prepare("update device_state set high_water = ?, clock_hold = 0 where id = 1").run(observedAt);
  db.prepare("insert into clock_recoveries (id, actor_id, reason, observed_at) values (?, ?, ?, ?)").run(crypto.randomUUID(), actorId, reason.trim(), observedAt);
}

export function pendingOutbox(db: KioskSqlite): number {
  const orm = drizzle(db);
  return orm.select().from(outbox).where(eq(outbox.status, "pending")).all().length;
}

type ImportMapping = { name?: string; barcode?: string; code?: string; category?: string; quantity?: string; amount?: string; transactionId?: string; lineId?: string };

let stageFault: string | null = null;

export function setStageFault(point: string | null): void {
  stageFault = point;
}

function hitStageFault(point: string): void {
  if (stageFault !== point && process.env.SYLVIA_STAGE_FAULT !== point) return;
  if (stageFault !== point && process.env.SYLVIA_KIOSK_RUNTIME !== "test") return;
  stageFault = null;
  if (process.env.SYLVIA_STAGE_EXIT === "1") process.exit(87);
  throw new LedgerError(`stage-fault:${point}`);
}

function mappedValue(headers: string[], row: string[], mapping: ImportMapping, key: keyof ImportMapping): string | null {
  const header = mapping[key];
  if (header && privateHeader(header)) return null;
  return identifierText(cell(row, headerIndex(headers, header)));
}

type EvidenceRow = {
  draftId: string;
  jobId: string | null;
  rowId: string | null;
  sourceName: string;
  kind: string;
  value: string;
  status: string;
};

function identityComplete(db: KioskSqlite): boolean {
  const row = db.prepare("select import_identity_complete, bootstrap_completed, database_id from device_state where id = 1").get() as
    | { import_identity_complete: number | null; bootstrap_completed: number | null; database_id: string | null }
    | undefined;
  if (!row || row.import_identity_complete !== 1) return false;
  if (row.bootstrap_completed === 1 || row.database_id) {
    db.prepare("update device_state set import_identity_complete = 0 where id = 1").run();
    return false;
  }
  if (row.bootstrap_completed !== 0) return false;
  return true;
}

export function repairIdentityCompleteness(db: KioskSqlite): void {
  identityComplete(db);
}

function pushIndex(map: Map<string, string[]>, key: string, draftId: string): void {
  map.set(key, [...new Set([...(map.get(key) ?? []), draftId])]);
}

function evidenceItems(identity: RowIdentity, unit: string | null): Array<{ kind: string; value: string }> {
  const items: Array<{ kind: string; value: string }> = [];
  if (identity.code) items.push({ kind: "code", value: identity.code });
  if (identity.barcode) items.push({ kind: "barcode", value: identity.barcode });
  if (identity.originalName) items.push({ kind: "name", value: identity.originalName });
  const size = sizeToken(identity.originalName);
  const pack = packToken(identity.originalName);
  const variant = variantKey(identity.originalName);
  if (size) items.push({ kind: "size", value: size });
  if (pack) items.push({ kind: "pack", value: pack });
  if (variant) items.push({ kind: "variant", value: variant });
  if (unit) items.push({ kind: "unit", value: unit });
  return items;
}

function insertEvidence(db: KioskSqlite, draftId: string, jobId: string | null, rowId: string | null, sourceName: string, identity: RowIdentity, unit: string | null, status: string): void {
  const insert = db.prepare("insert into draft_identity_evidence (id, draft_id, job_id, row_id, source_name, kind, value, status) values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const item of evidenceItems(identity, unit)) {
    const existing = db.prepare("select id from draft_identity_evidence where draft_id = ? and ifnull(row_id, '') = ifnull(?, '') and kind = ? and value = ? and status = ?").get(draftId, rowId, item.kind, item.value, status) as { id: string } | undefined;
    if (existing) continue;
    insert.run(crypto.randomUUID(), draftId, jobId, rowId, sourceName, item.kind, item.value, status);
  }
}

function indexEvidence(kind: string, value: string, sourceName: string, draftId: string, barcodes: Map<string, string[]>, codes: Map<string, string[]>, names: Map<string, string[]>): void {
  if (kind === "barcode") pushIndex(barcodes, value, draftId);
  else if (kind === "code") pushIndex(codes, `${sourceName}\n${value}`, draftId);
  else if (kind === "name") pushIndex(names, formatName(value), draftId);
}

function loadMatchContext(db: KioskSqlite, sourceName: string, importType: string, recoverJobId: string | null = null): MatchContext {
  const products = db.prepare("select id, name, status, barcode, sku from products").all() as Array<{ id: string; name: string; status: string; barcode: string | null; sku: string | null }>;
  const aliases = db.prepare("select product_id, alias from product_aliases").all() as Array<{ product_id: string; alias: string }>;
  const units = db.prepare("select product_id, pack_factor from product_units").all() as Array<{ product_id: string; pack_factor: number }>;
  const catalog: CatalogProduct[] = products.map((product) => ({
    id: product.id,
    name: product.name,
    status: product.status,
    barcode: product.barcode,
    sku: product.sku,
    aliases: aliases.filter((alias) => alias.product_id === product.id).map((alias) => alias.alias),
    packFactor: units.find((unit) => unit.product_id === product.id)?.pack_factor ?? null,
  }));
  const mappings = db.prepare("select source_name as sourceName, external_kind as kind, external_value as value, product_id as productId from source_mappings").all() as SourceMapping[];
  const drafts = db.prepare("select id, name, source_label from products where status = 'draft'").all() as Array<{ id: string; name: string; source_label: string | null }>;
  const draftIds = new Set(drafts.map((draft) => draft.id));
  const ctx = emptyMatchContext(sourceName, importType);
  ctx.identityComplete = identityComplete(db);
  ctx.mappings = mappings;
  ctx.products = catalog;
  const evidence = db.prepare(`select draft_identity_evidence.draft_id as draftId, draft_identity_evidence.job_id as jobId, draft_identity_evidence.row_id as rowId,
      draft_identity_evidence.source_name as sourceName, draft_identity_evidence.kind as kind, draft_identity_evidence.value as value, draft_identity_evidence.status as status
    from draft_identity_evidence
    left join import_jobs on import_jobs.id = draft_identity_evidence.job_id
    where import_jobs.id is null or import_jobs.status <> 'cancelled' or import_jobs.id = ?`).all(recoverJobId) as EvidenceRow[];
  const withdrawn = db.prepare(`select draft_identity_evidence.draft_id as draftId, draft_identity_evidence.job_id as jobId, draft_identity_evidence.row_id as rowId,
      draft_identity_evidence.source_name as sourceName, draft_identity_evidence.kind as kind, draft_identity_evidence.value as value, draft_identity_evidence.status as status
    from draft_identity_evidence
    join import_jobs on import_jobs.id = draft_identity_evidence.job_id
    where import_jobs.status = 'cancelled' and draft_identity_evidence.status = 'withdrawn'`).all() as EvidenceRow[];
  const openDrafts = new Set<string>();
  const rejectedOnly = new Set<string>();
  const evidenced = new Set<string>();
  for (const row of evidence) {
    if (!draftIds.has(row.draftId)) continue;
    evidenced.add(row.draftId);
    const recovered = Boolean(recoverJobId && row.jobId === recoverJobId && row.status === "withdrawn");
    if (row.status === "conflicted") {
      ctx.conflictedDrafts.add(row.draftId);
      indexEvidence(row.kind, row.value, row.sourceName, row.draftId, ctx.conflictedByBarcode, ctx.conflictedBySourceCode, ctx.conflictedNames);
    }
    if (row.status === "rejected") rejectedOnly.add(row.draftId);
    if (row.status !== "active" && !recovered) continue;
    openDrafts.add(row.draftId);
    const current = ctx.draftEvidence.get(row.draftId) ?? emptyDraftEvidence();
    if (row.kind === "barcode") {
      current.barcodes.push(row.value);
      pushIndex(ctx.draftByBarcode, row.value, row.draftId);
    } else if (row.kind === "code") {
      current.codes.push({ sourceName: row.sourceName, value: row.value });
      pushIndex(ctx.draftBySourceCode, `${row.sourceName}\n${row.value}`, row.draftId);
    } else if (row.kind === "name") current.names.push(row.value);
    else if (row.kind === "size") current.sizes.push(row.value);
    else if (row.kind === "pack") current.packs.push(row.value);
    else if (row.kind === "variant") current.variants.push(row.value);
    else if (row.kind === "unit") current.units.push(row.value);
    ctx.draftEvidence.set(row.draftId, current);
  }
  const prior = db.prepare(`select import_rows.draft_id as draftId, import_rows.review_status as reviewStatus
    from import_rows join import_jobs on import_jobs.id = import_rows.job_id
    where import_rows.draft_id is not null and (import_jobs.status <> 'cancelled' or import_jobs.id = ?)`).all(recoverJobId) as Array<{ draftId: string; reviewStatus: string }>;
  for (const row of prior) {
    if (!draftIds.has(row.draftId)) continue;
    evidenced.add(row.draftId);
    if (row.reviewStatus === "rejected") rejectedOnly.add(row.draftId);
    else openDrafts.add(row.draftId);
  }
  for (const draftId of rejectedOnly) if (!openDrafts.has(draftId)) ctx.rejectedDrafts.add(draftId);
  const cancelledEvidence = new Map<string, EvidenceRow[]>();
  for (const row of withdrawn) {
    if (!draftIds.has(row.draftId) || openDrafts.has(row.draftId) || ctx.conflictedDrafts.has(row.draftId) || ctx.rejectedDrafts.has(row.draftId)) continue;
    evidenced.add(row.draftId);
    cancelledEvidence.set(row.draftId, [...(cancelledEvidence.get(row.draftId) ?? []), row]);
  }
  for (const draft of drafts) {
    if (ctx.conflictedDrafts.has(draft.id)) {
      if (draft.source_label) pushIndex(ctx.conflictedByLabel, draft.source_label, draft.id);
      pushIndex(ctx.conflictedNames, formatName(draft.name), draft.id);
      continue;
    }
    if (openDrafts.has(draft.id) || (!evidenced.has(draft.id) && !ctx.rejectedDrafts.has(draft.id))) {
      if (draft.source_label) ctx.draftByLabel.set(draft.source_label, draft.id);
      continue;
    }
    if (ctx.rejectedDrafts.has(draft.id)) {
      if (draft.source_label) ctx.draftByLabel.set(draft.source_label, draft.id);
      continue;
    }
    ctx.cancelledDrafts.add(draft.id);
    if (draft.source_label) pushIndex(ctx.cancelledByLabel, draft.source_label, draft.id);
    pushIndex(ctx.cancelledNames, formatName(draft.name), draft.id);
    for (const row of cancelledEvidence.get(draft.id) ?? []) {
      indexEvidence(row.kind, row.value, row.sourceName, draft.id, ctx.cancelledByBarcode, ctx.cancelledBySourceCode, ctx.cancelledNames);
    }
  }
  return ctx;
}

function withdrawJobEvidence(db: KioskSqlite, jobId: string): void {
  db.prepare("update draft_identity_evidence set status = 'withdrawn' where job_id = ? and status = 'active'").run(jobId);
}

export function backfillDraftEvidence(db: KioskSqlite): void {
  const table = db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'draft_identity_evidence'").get() as { present: number } | undefined;
  if (!table) return;
  const existing = db.prepare("select count(*) as n from draft_identity_evidence").get() as { n: number };
  if (existing.n > 0) return;
  const drafts = db.prepare("select id, name from products where status = 'draft'").all() as Array<{ id: string; name: string }>;
  if (drafts.length === 0) return;
  const draftIds = new Set(drafts.map((draft) => draft.id));
  const rows = db.prepare(`select import_rows.id as rowId, import_rows.job_id as jobId, import_rows.draft_id as draftId, import_rows.normalized as normalized,
      import_rows.match_status as matchStatus, import_rows.review_status as reviewStatus, import_jobs.source_name as sourceName, import_jobs.status as jobStatus
    from import_rows join import_jobs on import_jobs.id = import_rows.job_id
    where import_rows.draft_id is not null`).all() as Array<{
      rowId: string; jobId: string; draftId: string; normalized: string; matchStatus: string; reviewStatus: string; sourceName: string; jobStatus: string;
    }>;
  const units = db.prepare("select product_id, pack_factor from product_units").all() as Array<{ product_id: string; pack_factor: number }>;
  const unitFor = (draftId: string) => {
    const unit = units.find((item) => item.product_id === draftId);
    return unit ? String(unit.pack_factor) : null;
  };
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!draftIds.has(row.draftId)) continue;
    grouped.set(row.draftId, [...(grouped.get(row.draftId) ?? []), row]);
  }
  const identifierOwners = new Map<string, Set<string>>();
  const run = db.transaction(() => {
    for (const draft of drafts) {
      const related = grouped.get(draft.id) ?? [];
      const usable = related.filter((row) => row.jobStatus !== "cancelled" && row.reviewStatus !== "rejected" && row.matchStatus === "draft");
      const rejected = related.filter((row) => row.reviewStatus === "rejected");
      for (const row of rejected) {
        const normalized = JSON.parse(row.normalized) as { name?: string | null; barcode?: string | null; code?: string | null };
        insertEvidence(db, draft.id, row.jobId, row.rowId, row.sourceName, {
          sourceName: row.sourceName, originalName: normalized.name ?? null, barcode: normalized.barcode ?? null, code: normalized.code ?? null, transactionId: null, lineId: null,
        }, unitFor(draft.id), "rejected");
      }
      if (usable.length === 0) continue;
      const identities = usable.map((row) => {
        const normalized = JSON.parse(row.normalized) as { name?: string | null; barcode?: string | null; code?: string | null };
        return {
          row,
          identity: {
            sourceName: row.sourceName,
            originalName: normalized.name ?? null,
            barcode: normalized.barcode ?? null,
            code: normalized.code ?? null,
            transactionId: null,
            lineId: null,
          } satisfies RowIdentity,
        };
      });
      const barcodes = [...new Set(identities.map((item) => item.identity.barcode).filter((value): value is string => Boolean(value)))];
      const sizes = [...new Set(identities.map((item) => sizeToken(item.identity.originalName)).filter((value): value is string => Boolean(value)))];
      const packs = [...new Set(identities.map((item) => packToken(item.identity.originalName)).filter((value): value is string => Boolean(value)))];
      const variants = [...new Set(identities.map((item) => variantKey(item.identity.originalName)).filter((value): value is string => Boolean(value)))];
      const codesBySource = new Map<string, Set<string>>();
      for (const item of identities) {
        if (!item.identity.code) continue;
        const set = codesBySource.get(item.row.sourceName) ?? new Set<string>();
        set.add(item.identity.code);
        codesBySource.set(item.row.sourceName, set);
      }
      const namesConflict = identities.some((left, index) => identities.slice(index + 1).some((right) => left.identity.originalName && right.identity.originalName && !namesCompatible(left.identity.originalName, right.identity.originalName)));
      const codeConflict = [...codesBySource.values()].some((set) => set.size > 1);
      const conflicted = barcodes.length > 1 || sizes.length > 1 || packs.length > 1 || variants.length > 1 || namesConflict || codeConflict;
      const status = conflicted ? "conflicted" : "active";
      for (const item of identities) {
        insertEvidence(db, draft.id, item.row.jobId, item.row.rowId, item.row.sourceName, item.identity, unitFor(draft.id), status);
        if (item.identity.barcode) {
          const key = `barcode:${item.identity.barcode}`;
          identifierOwners.set(key, new Set([...(identifierOwners.get(key) ?? []), draft.id]));
        }
        if (item.identity.code) {
          const key = `code:${item.row.sourceName}\n${item.identity.code}`;
          identifierOwners.set(key, new Set([...(identifierOwners.get(key) ?? []), draft.id]));
        }
      }
    }
    for (const [key, owners] of identifierOwners) {
      if (owners.size < 2) continue;
      const kind = key.startsWith("barcode:") ? "barcode" : "code";
      const value = kind === "barcode" ? key.slice("barcode:".length) : key.slice(key.indexOf("\n") + 1);
      for (const draftId of owners) {
        db.prepare("update draft_identity_evidence set status = 'conflicted' where draft_id = ? and kind = ? and value = ? and status = 'active'").run(draftId, kind, value);
      }
    }
  });
  run();
}

export function recomputeDerivedEvidence(db: KioskSqlite): void {
  const table = db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'draft_identity_evidence'").get() as { present: number } | undefined;
  if (!table) return;
  const names = db.prepare("select draft_id as draftId, job_id as jobId, row_id as rowId, source_name as sourceName, value, status from draft_identity_evidence where kind = 'name'").all() as Array<{
    draftId: string; jobId: string | null; rowId: string | null; sourceName: string; value: string; status: string;
  }>;
  const run = db.transaction(() => {
    for (const row of names) {
      db.prepare("delete from draft_identity_evidence where draft_id = ? and ifnull(row_id, '') = ifnull(?, '') and kind in ('size', 'pack', 'variant')").run(row.draftId, row.rowId);
      const derived = [
        { kind: "size", value: sizeToken(row.value) },
        { kind: "pack", value: packToken(row.value) },
        { kind: "variant", value: variantKey(row.value) },
      ];
      for (const item of derived) {
        if (!item.value) continue;
        db.prepare("insert into draft_identity_evidence (id, draft_id, job_id, row_id, source_name, kind, value, status) values (?, ?, ?, ?, ?, ?, ?, ?)").run(
          crypto.randomUUID(), row.draftId, row.jobId, row.rowId, row.sourceName, item.kind, item.value, row.status,
        );
      }
    }
    const drafts = db.prepare("select distinct draft_id as draftId from draft_identity_evidence where status = 'active'").all() as Array<{ draftId: string }>;
    for (const draft of drafts) {
      const active = db.prepare("select source_name as sourceName, kind, value from draft_identity_evidence where draft_id = ? and status = 'active'").all(draft.draftId) as Array<{ sourceName: string; kind: string; value: string }>;
      const barcodes = [...new Set(active.filter((row) => row.kind === "barcode").map((row) => row.value))];
      const sizes = [...new Set(active.filter((row) => row.kind === "size").map((row) => row.value))];
      const packs = [...new Set(active.filter((row) => row.kind === "pack").map((row) => row.value))];
      const variants = [...new Set(active.filter((row) => row.kind === "variant").map((row) => row.value))];
      const namesForDraft = active.filter((row) => row.kind === "name").map((row) => row.value);
      const codesBySource = new Map<string, Set<string>>();
      for (const row of active.filter((item) => item.kind === "code")) {
        const set = codesBySource.get(row.sourceName) ?? new Set<string>();
        set.add(row.value);
        codesBySource.set(row.sourceName, set);
      }
      const namesConflict = namesForDraft.some((left, index) => namesForDraft.slice(index + 1).some((right) => !namesCompatible(left, right)));
      const codeConflict = [...codesBySource.values()].some((set) => set.size > 1);
      if (barcodes.length > 1 || sizes.length > 1 || packs.length > 1 || variants.length > 1 || namesConflict || codeConflict) {
        db.prepare("update draft_identity_evidence set status = 'conflicted' where draft_id = ? and status = 'active'").run(draft.draftId);
      }
    }
    const owners = new Map<string, Set<string>>();
    const shared = db.prepare("select draft_id as draftId, source_name as sourceName, kind, value from draft_identity_evidence where status = 'active' and kind in ('barcode', 'code')").all() as Array<{ draftId: string; sourceName: string; kind: string; value: string }>;
    for (const row of shared) {
      const key = row.kind === "barcode" ? `barcode:${row.value}` : `code:${row.sourceName}\n${row.value}`;
      owners.set(key, new Set([...(owners.get(key) ?? []), row.draftId]));
    }
    for (const [key, draftIds] of owners) {
      if (draftIds.size < 2) continue;
      const kind = key.startsWith("barcode:") ? "barcode" : "code";
      const value = kind === "barcode" ? key.slice("barcode:".length) : key.slice(key.indexOf("\n") + 1);
      for (const draftId of draftIds) {
        db.prepare("update draft_identity_evidence set status = 'conflicted' where draft_id = ? and kind = ? and value = ? and status = 'active'").run(draftId, kind, value);
      }
    }
  });
  run();
}

function storedOperation(db: KioskSqlite, session: SessionRow, operationId: string, operationType: string, body: unknown): unknown {
  const hash = hashBody({ operationType, body });
  const existing = db.prepare("select actor_id, payload_hash, result_json from operation_results where operation_id = ?").get(operationId) as
    | { actor_id: string; payload_hash: string; result_json: string }
    | undefined;
  if (!existing) return undefined;
  if (existing.actor_id !== session.identity_id || existing.payload_hash !== hash) throw new LedgerError("This operation does not match the stored result.");
  return JSON.parse(existing.result_json);
}

export function stageImport(db: KioskSqlite, session: SessionRow, input: {
  operationId: string; importType: ImportType; sourceName: string; fileName: string; delimiter: "," | ";" | "\t"; text: string; mapping: ImportMapping; sourceDir: string;
}, now?: Date) {
  const replay = storedOperation(db, session, input.operationId, "import_stage", input);
  if (replay) return replay as { ok: true; id: string };
  if (session.role !== "admin") throw new LedgerError("Only an admin can import.");
  if (input.importType === "unsupported") throw new LedgerError("Choose what this file means before it is processed.");
  if (!input.sourceName.trim()) throw new LedgerError("Name the source of this file.");
  let parsed: ReturnType<typeof parseCsv>;
  try {
    parsed = parseCsv(input.text, input.delimiter);
  } catch (error) {
    throw new LedgerError(error instanceof Error ? error.message : "That file could not be read.");
  }
  const hash = fileHash(input.text);
  const prior = db.prepare("select id, status from import_jobs where file_hash = ?").get(hash) as { id: string; status: string } | undefined;
  if (prior && (prior.status === "ready" || prior.status === "staging")) throw new LedgerError("This file was already imported.");
  if (prior?.status === "cancelled") {
    const decided = db.prepare("select count(*) as n from import_rows where job_id = ? and review_status <> 'pending'").get(prior.id) as { n: number };
    if (decided.n > 0) throw new LedgerError("This cancelled import already has review decisions.");
    const pending = db.prepare("select count(*) as n from outbox where generation = (select generation from device_state where id = 1) and status in ('pending', 'rejected', 'conflict') and payload like ?").get(`%${prior.id}%`) as { n: number };
    if (pending.n > 0) throw new LedgerError("This import is still synchronizing.");
  }
  const identities = parsed.rows.map((row) => ({
    sourceName: input.sourceName.trim(),
    originalName: mappedValue(parsed.headers, row, input.mapping, "name"),
    barcode: mappedValue(parsed.headers, row, input.mapping, "barcode"),
    code: mappedValue(parsed.headers, row, input.mapping, "code"),
    transactionId: mappedValue(parsed.headers, row, input.mapping, "transactionId"),
    lineId: mappedValue(parsed.headers, row, input.mapping, "lineId"),
    quantity: mappedValue(parsed.headers, row, input.mapping, "quantity"),
    amount: mappedValue(parsed.headers, row, input.mapping, "amount"),
  }));
  const fingerprint = salesFingerprint(identities.map((row) => ({
    transactionKey: row.transactionId ? `${row.sourceName}\n${row.transactionId}\n${row.lineId ?? ""}` : null,
    productKey: row.code ? `code:${row.code}` : row.barcode ? `barcode:${row.barcode}` : row.originalName ? `name:${normalizeName(row.originalName)}` : null,
    name: row.originalName,
    quantity: row.quantity,
    amount: row.amount,
  })));
  if (fingerprint) {
    const jobs = db.prepare("select id from import_jobs where status = 'ready' and file_hash <> ?").all(hash) as Array<{ id: string }>;
    for (const job of jobs) {
      const stored = db.prepare("select transaction_key, source_key, normalized, original_cells from import_rows where job_id = ?").all(job.id) as Array<{ transaction_key: string | null; source_key: string | null; normalized: string; original_cells: string }>;
      const other = salesFingerprint(stored.map((row) => {
        const normalized = JSON.parse(row.normalized) as { name?: string | null; quantity?: string | null; amount?: string | null };
        return { transactionKey: row.transaction_key, productKey: row.source_key, name: normalized.name ?? null, quantity: normalized.quantity ?? null, amount: normalized.amount ?? null };
      }));
      if (other && sameMultiset(fingerprint, other)) throw new LedgerError("This file repeats a previous export, including its repeated lines.");
    }
  }
  const jobId = prior?.id ?? crypto.randomUUID();
  try {
    writeOwner(input.sourceDir, jobId, input.operationId, hash);
    writePartial(input.sourceDir, jobId, input.text);
  } catch (error) {
    throw new LedgerError(error instanceof Error ? error.message : "The import file could not be saved.");
  }
  hitStageFault("during-copy");
  let committed = false;
  try {
    const result = runOperation(db, session, input.operationId, "import_stage", input, (actor) => {
      if (prior) {
        db.prepare("delete from import_rows where job_id = ? and review_status = 'pending'").run(jobId);
      }
      db.prepare(`insert into import_jobs (id, import_type, source_name, file_name, file_hash, delimiter, status, byte_size, row_count, committed_rows, created_at, source_state)
        values (?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, 'present')
        on conflict (id) do update set status = 'ready', file_name = excluded.file_name, delimiter = excluded.delimiter, byte_size = excluded.byte_size, row_count = excluded.row_count, committed_rows = excluded.committed_rows, source_state = 'present'`).run(
        jobId, input.importType, input.sourceName.trim(), input.fileName, hash, input.delimiter, Buffer.byteLength(input.text, "utf8"), parsed.rows.length, parsed.rows.length, new Date().toISOString(),
      );
      push(db, actor, input.operationId, "import_job_staged", {
        job_id: jobId, source_name: input.sourceName.trim(), file_hash: hash, import_type: input.importType, restage: Boolean(prior),
      }, null);
      const ctx = loadMatchContext(db, input.sourceName.trim(), input.importType, prior ? jobId : null);
      const stagedRowIds = new Set<string>();
      const seenTransactions = new Set(
        (db.prepare("select transaction_key from import_rows where transaction_key is not null and review_status <> 'rejected'").all() as Array<{ transaction_key: string }>).map((row) => row.transaction_key),
      );
      parsed.rows.forEach((row, index) => {
        const identity = identities[index]!;
        const category = mappedValue(parsed.headers, row, input.mapping, "category");
        const decision = decideMatch(ctx, identity);
        let draftId = decision.productId;
        if (decision.createDraft && decision.displayName && decision.productKey) {
          hitStageFault("before-draft");
          draftId = crypto.randomUUID();
          const label = `${input.sourceName.trim()}:${decision.productKey}`;
          db.prepare("insert into products (id, name, status, base_unit, source_label, selling_price_centavos, barcode, review_note) values (?, ?, 'draft', 'piece', ?, null, null, ?)").run(
            draftId, decision.displayName, label, decision.incomplete ? "incomplete_identifier" : null,
          );
          db.prepare("insert into stock_balances (product_id, quantity, has_baseline) values (?, null, 0)").run(draftId);
          push(db, actor, input.operationId, "draft_upsert", {
            product_id: draftId, name: decision.displayName, source_label: label, base_unit: "piece", review_note: decision.incomplete ? "incomplete_identifier" : null,
          }, null, draftId);
          rememberDraft(ctx, identity, draftId, label, null, decision.displayName);
        } else if (decision.matchStatus === "draft" && draftId && decision.productKey) {
          const unit = (db.prepare("select pack_factor from product_units where product_id = ?").get(draftId) as { pack_factor: number } | undefined)?.pack_factor;
          rememberDraft(ctx, identity, draftId, `${input.sourceName.trim()}:${decision.productKey}`, unit !== undefined ? String(unit) : null);
        }
        let note = decision.note;
        if (input.importType === "sales" && identity.transactionId && decision.transactionKey && seenTransactions.has(decision.transactionKey)) {
          note = "overlapping_transaction";
        }
        if (input.importType === "inventory_balance") note = note ?? "stock_not_applied";
        const rowId = crypto.randomUUID();
        stagedRowIds.add(rowId);
        if (decision.matchStatus === "draft" && draftId) {
          const unit = (db.prepare("select pack_factor from product_units where product_id = ?").get(draftId) as { pack_factor: number } | undefined)?.pack_factor;
          insertEvidence(db, draftId, jobId, rowId, input.sourceName.trim(), identity, unit !== undefined ? String(unit) : null, "active");
        }
        const original = Object.fromEntries(parsed.headers.map((header, column) => [header, row[column] ?? ""]));
        if (input.importType === "sales" && !identity.transactionId) {
          const marker = `possible:${identity.originalName ?? ""}:${identity.quantity ?? ""}:${identity.amount ?? ""}`;
          const earlier = db.prepare("select id from import_rows where job_id = ? and duplicate_note = ?").get(jobId, marker) as { id: string } | undefined;
          if (earlier) {
            note = "possible_duplicate";
            db.prepare("update import_rows set duplicate_note = 'possible_duplicate' where id = ?").run(earlier.id);
          } else note = marker;
        }
        hitStageFault("before-row");
        db.prepare("insert into import_rows (id, job_id, row_number, original_cells, normalized, match_status, draft_id, source_key, review_status, duplicate_note, transaction_key) values (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)").run(
          rowId, jobId, index + 1, JSON.stringify(original), JSON.stringify({ name: identity.originalName, barcode: identity.barcode, code: identity.code, category, quantity: identity.quantity, amount: identity.amount }),
          decision.matchStatus, draftId, decision.sourceKey, note, decision.transactionKey,
        );
        const listed = allowlistedSync({
          importType: input.importType, sourceName: input.sourceName.trim(), rowNumber: index + 1, matchStatus: decision.matchStatus, draftId, sourceKey: decision.sourceKey,
          originalName: identity.originalName, barcode: identity.barcode, code: identity.code, suggestedCategory: category,
        });
        hitStageFault("before-outbox");
        push(db, actor, input.operationId, "import_row_staged", {
          row_id: rowId, job_id: jobId, row_number: index + 1, raw: listed, ...listed,
        }, null, rowId);
        if (decision.transactionKey) seenTransactions.add(decision.transactionKey);
      });
      db.prepare("update import_rows set duplicate_note = null where job_id = ? and duplicate_note like 'possible:%'").run(jobId);
      if (prior) {
        const leftover = db.prepare("select id, row_id as rowId from draft_identity_evidence where job_id = ?").all(jobId) as Array<{ id: string; rowId: string | null }>;
        for (const row of leftover) {
          if (!row.rowId || !stagedRowIds.has(row.rowId)) db.prepare("delete from draft_identity_evidence where id = ?").run(row.id);
        }
      }
      hitStageFault("before-commit");
      return { ok: true as const, id: jobId };
    }, now);
    committed = true;
    hitStageFault("after-commit");
    hitStageFault("before-rename");
    try {
      finishRename(input.sourceDir, jobId);
    } catch {
      db.prepare("update import_jobs set source_state = 'reselect' where id = ?").run(jobId);
    }
    return result;
  } catch (error) {
    if (!committed) {
      const ready = db.prepare("select status from import_jobs where id = ?").get(jobId) as { status: string } | undefined;
      if (!ready || ready.status !== "ready") {
        fs.rmSync(partialFile(input.sourceDir, jobId), { force: true });
        fs.rmSync(ownerFile(input.sourceDir, jobId), { force: true });
      }
    }
    throw error;
  }
}

export function cancelImport(db: KioskSqlite, session: SessionRow, input: { operationId: string; jobId: string; sourceDir: string }, now?: Date) {
  const result = runOperation(db, session, input.operationId, "import_cancel", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can import.");
    const job = db.prepare("select status, source_name, file_hash from import_jobs where id = ?").get(input.jobId) as { status: string; source_name: string; file_hash: string } | undefined;
    if (!job) throw new LedgerError("That import was not found.");
    if (job.status === "cancelled") return { ok: true as const, pendingSync: false };
    db.prepare("update import_jobs set status = 'cancelled', source_state = 'removed' where id = ?").run(input.jobId);
    withdrawJobEvidence(db, input.jobId);
    const already = db.prepare("select 1 from outbox where event_type = 'import_job_cancelled' and payload like ?").get(`%${input.jobId}%`);
    if (!already) {
      push(db, actor, input.operationId, "import_job_cancelled", {
        job_id: input.jobId, source_name: job.source_name, file_hash: job.file_hash,
      }, null);
    }
    const pending = db.prepare("select count(*) as n from outbox where status = 'pending' and generation = (select generation from device_state where id = 1) and payload like ?").get(`%${input.jobId}%`) as { n: number };
    return { ok: true as const, pendingSync: pending.n > 0 };
  }, now);
  removeJobFiles(input.sourceDir, input.jobId);
  return result;
}

export function resumeImport(db: KioskSqlite, session: SessionRow, input: { operationId: string; jobId: string; sourceDir: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "import_resume", input, () => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can import.");
    const job = db.prepare("select file_hash, status from import_jobs where id = ?").get(input.jobId) as { file_hash: string; status: string } | undefined;
    if (!job) throw new LedgerError("That import was not found.");
    const text = readJobFile(input.sourceDir, input.jobId);
    if (!text) throw new LedgerError("Select the same file again. The browser file is no longer available.");
    if (fileHash(text) !== job.file_hash) throw new LedgerError("Select the same file again. The saved copy does not match.");
    return { ok: true as const, status: job.status, rows: (db.prepare("select count(*) as n from import_rows where job_id = ?").get(input.jobId) as { n: number }).n };
  }, now);
}

export function reselectImport(db: KioskSqlite, session: SessionRow, input: { operationId: string; jobId: string; text: string; sourceDir: string }, now?: Date) {
  return runOperation(db, session, input.operationId, "import_reselect", input, () => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can import.");
    const job = db.prepare("select file_hash, status from import_jobs where id = ?").get(input.jobId) as { file_hash: string; status: string } | undefined;
    if (!job) throw new LedgerError("That import was not found.");
    if (job.status === "cancelled") throw new LedgerError("That import was cancelled.");
    if (fileHash(input.text) !== job.file_hash) throw new LedgerError("That file is not the import that was interrupted.");
    writePartial(input.sourceDir, input.jobId, input.text);
    finishRename(input.sourceDir, input.jobId);
    db.prepare("update import_jobs set source_state = 'present' where id = ?").run(input.jobId);
    return { ok: true as const };
  }, now);
}

export function reviewImport(db: KioskSqlite, session: SessionRow, input: { operationId: string; rowId: string; action: "approve" | "link" | "reject"; productId?: string; expectedVersion: number }, now?: Date) {
  return runOperation(db, session, input.operationId, "import_review", input, (actor) => {
    if (session.role !== "admin") throw new LedgerError("Only an admin can review an import.");
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) throw new LedgerError("The review version is missing.");
    const row = db.prepare("select * from import_rows where id = ?").get(input.rowId) as { id: string; job_id: string; draft_id: string | null; source_key: string | null; normalized: string; review_status: string; record_version: number } | undefined;
    if (!row) throw new LedgerError("That import row was not found.");
    if (row.record_version !== input.expectedVersion) throw new LedgerError("That review is no longer the version you saw.");
    if (row.review_status !== "pending") throw new LedgerError("That import row is already reviewed.");
    const job = db.prepare("select source_name, import_type, status from import_jobs where id = ?").get(row.job_id) as { source_name: string; import_type: string; status: string };
    if (job.status === "cancelled") throw new LedgerError("That import was cancelled.");
    const seen = input.expectedVersion;
    const canonical = input.action === "link" ? "linked" : input.action === "reject" ? "rejected" : "approved";
    let target = input.productId ?? null;
    let sourceKind: string | null = null;
    let sourceValue: string | null = null;
    if (input.action === "reject") {
      if (input.productId && input.productId !== row.draft_id) throw new LedgerError("That review names a different product.");
      const changed = db.prepare("update import_rows set review_status = 'rejected', record_version = record_version + 1 where id = ? and review_status = 'pending' and record_version = ?").run(row.id, seen) as { changes: number };
      if (changed.changes !== 1) throw new LedgerError("That review is no longer the version you saw.");
      if (row.draft_id) db.prepare("update draft_identity_evidence set status = 'rejected' where draft_id = ? and row_id = ? and status = 'active'").run(row.draft_id, row.id);
    } else if (input.action === "link") {
      if (!input.productId) throw new LedgerError("Choose the existing product.");
      product(db, input.productId);
      const normalized = JSON.parse(row.normalized) as { name?: string | null; barcode?: string | null; code?: string | null };
      const linked = linkIdentity({ code: normalized.code ?? null, barcode: normalized.barcode ?? null, name: normalized.name ?? null }, row.source_key);
      if (!linked) throw new LedgerError("This row has no source that can be linked.");
      sourceKind = linked.kind;
      sourceValue = linked.value;
      const existing = db.prepare("select product_id from source_mappings where source_name = ? and external_kind = ? and external_value = ?").get(job.source_name, sourceKind, sourceValue) as { product_id: string } | undefined;
      if (existing && existing.product_id !== input.productId) throw new LedgerError("That source is already linked to a different product.");
      if (!existing) db.prepare("insert into source_mappings (id, source_name, external_kind, external_value, product_id) values (?, ?, ?, ?, ?)").run(crypto.randomUUID(), job.source_name, sourceKind, sourceValue, input.productId);
      const changed = db.prepare("update import_rows set review_status = 'linked', draft_id = ?, record_version = record_version + 1 where id = ? and review_status = 'pending' and record_version = ?").run(input.productId, row.id, seen) as { changes: number };
      if (changed.changes !== 1) throw new LedgerError("That review is no longer the version you saw.");
      target = input.productId;
    } else {
      if (!row.draft_id) throw new LedgerError("This row has no draft to approve.");
      if (input.productId && input.productId !== row.draft_id) throw new LedgerError("That review names a different product.");
      const draft = db.prepare("select selling_price_centavos, barcode, status from products where id = ?").get(row.draft_id) as { selling_price_centavos: number | null; barcode: string | null; status: string } | undefined;
      if (!draft || draft.status !== "draft") throw new LedgerError("That draft is no longer waiting.");
      if (draft.selling_price_centavos !== null || draft.barcode !== null) throw new LedgerError("A draft keeps its price and barcode unset.");
      const changed = db.prepare("update import_rows set review_status = 'approved', record_version = record_version + 1 where id = ? and review_status = 'pending' and record_version = ?").run(row.id, seen) as { changes: number };
      if (changed.changes !== 1) throw new LedgerError("That review is no longer the version you saw.");
      target = row.draft_id;
    }
    push(db, actor, input.operationId, "import_row_reviewed", {
      row_id: row.id, job_id: row.job_id, action: canonical, product_id: target, import_type: job.import_type,
      expected_version: seen, record_version: seen + 1, source_name: job.source_name, source_kind: sourceKind, source_value: sourceValue,
    }, seen);
    return { ok: true as const };
  }, now);
}

export function exportImportReview(db: KioskSqlite, session: SessionRow, jobId: string): string {
  if (session.role !== "admin") throw new LedgerError("Only an admin can review an import.");
  const rows = db.prepare("select row_number, normalized, match_status, review_status from import_rows where job_id = ? order by row_number").all(jobId) as Array<{ row_number: number; normalized: string; match_status: string; review_status: string }>;
  const lines = [["row", "name", "match", "review"].map(quoteExport).join(",")];
  for (const row of rows) {
    const normalized = JSON.parse(row.normalized) as { name?: string | null };
    lines.push([String(row.row_number), normalized.name ?? "", row.match_status, row.review_status].map(quoteExport).join(","));
  }
  return lines.join("\n");
}

export { closingKeys };
