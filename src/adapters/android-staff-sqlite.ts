import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from "@capacitor-community/sqlite";
import type { AttendanceEvent, Product, StocktakeSubmission } from "@/domain/types";

const DB_NAME = "sylvias_eatery_staff";
let sqlite: SQLiteConnection | null = null;
let connection: SQLiteDBConnection | null = null;
let writesEnabled = true;
let openTransaction = false;
let queue: Promise<unknown> = Promise.resolve();

export type StaffDeviceState = {
  deviceId: string;
  generation: number;
  lastAppliedSeq: number;
  lastSuccessfulSyncAt: string | null;
  originEnabled: boolean;
  boundProfileId: string | null;
};

export type StaffOutboxRow = {
  eventId: string;
  operationId: string;
  deviceSeq: number;
  generation: number;
  eventType: string;
  payload: string;
  status: string;
  createdAt: string;
};

export type StaffLedgerSnapshot = {
  schemaVersion: number;
  writesEnabled: boolean;
  device: StaffDeviceState | null;
  employeeId: string | null;
  products: Product[];
  stocktakes: StocktakeSubmission[];
  attendance: AttendanceEvent[];
  shifts: Array<{ id: string; employeeId: string; clockIn: string | null; clockOut: string | null; recordVersion?: number; confirmed?: boolean; confirmedAt?: string | null }>;
  pending: StaffOutboxRow[];
  openShiftId: string | null;
};

type StaffDataset = {
  device_id?: string;
  generation?: number;
  last_applied_seq?: number;
  origin_enabled?: boolean;
  bound_profile_id?: string;
  products?: Array<Record<string, unknown>>;
  employee?: { employee_id?: string; profile_id?: string; display_name?: string };
  attendance?: {
    shifts?: Array<{ id?: string; clock_in?: string; clock_out?: string | null; record_version?: number; confirmed?: boolean; confirmed_at?: string | null }>;
    events?: Array<{ id?: string; shift_id?: string | null; event_type?: string; occurred_at?: string }>;
  };
  counts?: Array<{ id?: string; product_id?: string; counted?: number; status?: string; created_at?: string }>;
};

function sqliteConnection(): SQLiteConnection {
  if (!sqlite) sqlite = new SQLiteConnection(CapacitorSQLite);
  return sqlite;
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function asRows(result: { values?: unknown[] } | undefined): Array<Record<string, unknown>> {
  return (result?.values ?? []).filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}

function textValue(row: Record<string, unknown> | undefined, key: string): string {
  const value = row?.[key] ?? row?.[key.toLowerCase()];
  return value == null ? "" : String(value);
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function requireDb(): SQLiteDBConnection {
  if (!connection) throw new Error("The employee database is not open.");
  if (!writesEnabled) throw new Error("This phone refused writes after a failed database migration.");
  return connection;
}

async function query(sql: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  if (!connection) throw new Error("The employee database is not open.");
  return asRows(await connection.query(sql, values));
}

async function run(sql: string, values: unknown[] = []): Promise<void> {
  await requireDb().run(sql, values, !openTransaction);
}

async function currentSchemaVersion(): Promise<number> {
  const tables = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta';");
  if (tables.length === 0) return 0;
  const rows = await query("SELECT value FROM schema_meta WHERE key = 'schema_version';");
  const parsed = Number(textValue(rows[0], "value"));
  return Number.isInteger(parsed) ? parsed : 0;
}

async function applySchema1(): Promise<void> {
  await connection?.execute(
    `
    CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS device_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      device_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      last_applied_seq INTEGER NOT NULL DEFAULT 0,
      last_successful_sync_at TEXT,
      origin_enabled INTEGER NOT NULL DEFAULT 0,
      bound_profile_id TEXT,
      employee_id TEXT
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY NOT NULL,
      sku TEXT,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      base_unit TEXT NOT NULL,
      track_stock INTEGER NOT NULL DEFAULT 1,
      selling_price_centavos INTEGER,
      barcode TEXT
    );
    CREATE TABLE IF NOT EXISTS stock_balances (
      product_id TEXT PRIMARY KEY NOT NULL,
      quantity INTEGER,
      has_baseline INTEGER NOT NULL DEFAULT 0,
      inventory_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS count_submissions (
      id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      counted INTEGER NOT NULL,
      inventory_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attendance_shifts (
      id TEXT PRIMARY KEY NOT NULL,
      employee_id TEXT NOT NULL,
      clock_in TEXT NOT NULL,
      clock_out TEXT
    );
    CREATE TABLE IF NOT EXISTS attendance_events (
      id TEXT PRIMARY KEY NOT NULL,
      shift_id TEXT,
      employee_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      pending INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS outbox (
      event_id TEXT PRIMARY KEY NOT NULL,
      operation_id TEXT NOT NULL UNIQUE,
      device_seq INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_version INTEGER NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS operation_results (
      operation_id TEXT PRIMARY KEY NOT NULL,
      payload_hash TEXT NOT NULL,
      result_json TEXT NOT NULL
    );
    `,
    false,
  );
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '1');");
}

async function applySchema2(): Promise<void> {
  const productCols = await query("PRAGMA table_info(products);");
  if (!productCols.some((row) => textValue(row, "name") === "category")) {
    await run("ALTER TABLE products ADD COLUMN category TEXT;");
  }
  const shiftCols = await query("PRAGMA table_info(attendance_shifts);");
  if (!shiftCols.some((row) => textValue(row, "name") === "record_version")) {
    await run("ALTER TABLE attendance_shifts ADD COLUMN record_version INTEGER NOT NULL DEFAULT 1;");
  }
  if (!shiftCols.some((row) => textValue(row, "name") === "confirmed")) {
    await run("ALTER TABLE attendance_shifts ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0;");
  }
  if (!shiftCols.some((row) => textValue(row, "name") === "confirmed_at")) {
    await run("ALTER TABLE attendance_shifts ADD COLUMN confirmed_at TEXT;");
  }
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '2');");
}

async function migrate(): Promise<void> {
  let version = await currentSchemaVersion();
  if (version === 0) {
    await applySchema1();
    version = 1;
  }
  if (version === 1) await applySchema2();
  else if (version !== 2) throw new Error("This phone cannot open a newer employee database.");
}

async function connectStaffDatabase(): Promise<SQLiteDBConnection> {
  const plugin = sqliteConnection();
  const existing = await plugin.isConnection(DB_NAME, false);
  if (existing.result) return plugin.retrieveConnection(DB_NAME, false);
  try {
    return await plugin.createConnection(DB_NAME, false, "no-encryption", 1, false);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already exists/i.test(message)) throw error;
    await plugin.closeConnection(DB_NAME, false);
    return plugin.createConnection(DB_NAME, false, "no-encryption", 1, false);
  }
}

export async function openStaffDatabase(): Promise<void> {
  return enqueue(async () => {
    writesEnabled = true;
    connection = await connectStaffDatabase();
    try {
      await connection.open();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/already open/i.test(message)) throw error;
    }
    await connection.execute("PRAGMA foreign_keys = ON;", false);
    try {
      await migrate();
    } catch (error) {
      writesEnabled = false;
      throw error;
    }
  });
}

export function staffWritesEnabled(): boolean {
  return writesEnabled;
}

function attendanceKind(type: string): AttendanceEvent["kind"] | null {
  if (type === "attendance_clock_in") return "in";
  if (type === "attendance_clock_out") return "out";
  if (type === "attendance_break_start") return "break-start";
  if (type === "attendance_break_end") return "break-end";
  return null;
}

export async function readStaffSnapshot(): Promise<StaffLedgerSnapshot> {
  return enqueue(async () => {
    const products = await query("SELECT * FROM products ORDER BY name, id;");
    const balances = await query("SELECT * FROM stock_balances;");
    const counts = await query("SELECT * FROM count_submissions ORDER BY created_at DESC;");
    const events = await query("SELECT * FROM attendance_events ORDER BY occurred_at DESC, id DESC;");
    const shifts = await query("SELECT * FROM attendance_shifts ORDER BY clock_in DESC;");
    const pending = await query("SELECT * FROM outbox WHERE status IN ('pending', 'rejected', 'conflict') ORDER BY device_seq;");
    const deviceRows = await query("SELECT * FROM device_state WHERE id = 1;");
    const balanceByProduct = new Map(balances.map((row) => [textValue(row, "product_id"), row]));
    const mapped: Product[] = products.map((row) => {
      const id = textValue(row, "id");
      const balance = balanceByProduct.get(id);
      const hasBaseline = Number(balance?.has_baseline ?? 0) === 1;
      return {
        id,
        sourceLabel: textValue(row, "name"),
        name: textValue(row, "name"),
        category: textValue(row, "category") || null,
        status: textValue(row, "status") === "archived" ? "archived" : "active",
        reviewStatus: null,
        reviewNote: null,
        reviewHistory: [],
        sku: textValue(row, "sku") || null,
        barcode: textValue(row, "barcode") || null,
        sellingPriceCentavos: numberOrNull(row.selling_price_centavos),
        onHand: hasBaseline ? numberOrNull(balance?.quantity) : null,
        trackingEnabled: Number(row.track_stock ?? 1) === 1,
        restockTarget: null,
        batches: [],
        baseUnit: (textValue(row, "base_unit") as Product["baseUnit"]) || "piece",
        origin: "database",
      };
    });
    const names = new Map(mapped.map((product) => [product.id, product.name]));
    const employeeId = textValue(deviceRows[0], "employee_id") || null;
    const open = shifts.find((row) => !textValue(row, "clock_out"));
    return {
      schemaVersion: await currentSchemaVersion(),
      writesEnabled,
      device: deviceRows[0]
        ? {
            deviceId: textValue(deviceRows[0], "device_id"),
            generation: Number(deviceRows[0].generation ?? 1),
            lastAppliedSeq: Number(deviceRows[0].last_applied_seq ?? 0),
            lastSuccessfulSyncAt: textValue(deviceRows[0], "last_successful_sync_at") || null,
            originEnabled: Number(deviceRows[0].origin_enabled ?? 0) === 1,
            boundProfileId: textValue(deviceRows[0], "bound_profile_id") || null,
          }
        : null,
      employeeId,
      products: mapped,
      stocktakes: counts.map((row) => ({
        id: textValue(row, "id"),
        productId: textValue(row, "product_id"),
        productName: names.get(textValue(row, "product_id")) ?? "Product",
        recordedQuantity: null,
        submittedQuantity: Number(row.counted ?? 0),
        difference: null,
        revision: Number(row.inventory_revision ?? 0),
        at: textValue(row, "created_at") || new Date().toISOString(),
        status: (textValue(row, "status") as StocktakeSubmission["status"]) || "pending",
      })),
      attendance: events.flatMap((row) => {
        const kind = attendanceKind(textValue(row, "event_type"));
        const shift = shifts.find((item) => textValue(item, "id") === textValue(row, "shift_id"));
        const confirmed = Number(shift?.confirmed ?? 0) === 1;
        return kind ? [{
          id: textValue(row, "id"),
          kind,
          at: textValue(row, "occurred_at"),
          shiftId: textValue(row, "shift_id") || null,
          reason: Number(row.pending ?? 0) === 1 ? "Waiting to sync" : confirmed ? "Confirmed" : "Awaiting confirmation",
        }] : [];
      }),
      shifts: shifts.map((row) => ({
        id: textValue(row, "id"),
        employeeId: textValue(row, "employee_id"),
        clockIn: textValue(row, "clock_in") || null,
        clockOut: textValue(row, "clock_out") || null,
        recordVersion: Number(row.record_version ?? 1),
        confirmed: Number(row.confirmed ?? 0) === 1,
        confirmedAt: textValue(row, "confirmed_at") || null,
      })),
      pending: pending.map((row) => ({
        eventId: textValue(row, "event_id"),
        operationId: textValue(row, "operation_id"),
        deviceSeq: Number(row.device_seq ?? 0),
        generation: Number(row.generation ?? 1),
        eventType: textValue(row, "event_type"),
        payload: textValue(row, "payload"),
        status: textValue(row, "status"),
        createdAt: textValue(row, "created_at"),
      })),
      openShiftId: open ? textValue(open, "id") : null,
    };
  });
}

async function nextSeq(): Promise<number> {
  const rows = await query(
    `SELECT MAX(
       COALESCE((SELECT last_applied_seq FROM device_state WHERE id = 1), 0),
       COALESCE((SELECT MAX(device_seq) FROM outbox WHERE generation = (SELECT generation FROM device_state WHERE id = 1)), 0)
     ) AS seq;`,
  );
  return Number(rows[0]?.seq ?? 0) + 1;
}

async function rememberOperation(operationId: string, fingerprint: string, result: unknown): Promise<{ duplicate: boolean }> {
  const existing = await query("SELECT payload_hash, result_json FROM operation_results WHERE operation_id = ?;", [operationId]);
  if (existing[0]) {
    if (textValue(existing[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
    return { duplicate: true };
  }
  await run("INSERT INTO operation_results(operation_id, payload_hash, result_json) VALUES (?, ?, ?);", [operationId, fingerprint, JSON.stringify(result)]);
  return { duplicate: false };
}

async function enqueueEvent(operationId: string, eventType: string, payload: Record<string, unknown>, actorProfileId: string): Promise<string> {
  // Called from already-queued writers. Do not re-enter the SQLite queue.
  const device = (await query("SELECT * FROM device_state WHERE id = 1;"))[0];
  if (!device) throw new Error("This phone is not enrolled yet.");
  if (Number(device.origin_enabled ?? 0) !== 1) throw new Error("This phone cannot record shop work until origin is authorized.");
  const eventId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const envelope = {
    event_id: eventId,
    type: eventType,
    actor_profile_id: actorProfileId,
    device_id: textValue(device, "device_id"),
    generation: Number(device.generation ?? 1),
    device_seq: await nextSeq(),
    payload_version: 2,
    schema_version: 1,
    created_at: createdAt,
    payload,
  };
  await run(
    `INSERT INTO outbox(event_id, operation_id, device_seq, generation, event_type, payload_version, payload, created_at, status)
     VALUES (?, ?, ?, ?, ?, 2, ?, ?, 'pending');`,
    [eventId, operationId, envelope.device_seq, envelope.generation, eventType, JSON.stringify(envelope), createdAt],
  );
  return eventId;
}

export async function bootstrapStaffDataset(dataset: StaffDataset, preservePending: boolean): Promise<void> {
  return enqueue(async () => {
    const pending = preservePending ? await query("SELECT COUNT(*) AS total FROM outbox WHERE status IN ('pending', 'rejected', 'conflict');") : [{ total: 0 }];
    const syncedAt = new Date().toISOString();
    await run(
      `INSERT OR REPLACE INTO device_state(id, device_id, generation, last_applied_seq, last_successful_sync_at, origin_enabled, bound_profile_id, employee_id)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?);`,
      [
        dataset.device_id ?? "",
        dataset.generation ?? 1,
        dataset.last_applied_seq ?? 0,
        preservePending && Number(pending[0]?.total ?? 0) > 0
          ? ((await query("SELECT last_successful_sync_at FROM device_state WHERE id = 1;"))[0]?.last_successful_sync_at ?? null)
          : syncedAt,
        dataset.origin_enabled ? 1 : 0,
        dataset.bound_profile_id ?? null,
        dataset.employee?.employee_id ?? null,
      ],
    );
    if (preservePending && Number(pending[0]?.total ?? 0) > 0) return;
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      for (const table of ["count_submissions", "stock_balances", "products", "attendance_events", "attendance_shifts"]) {
        await run(`DELETE FROM ${table};`);
      }
      for (const product of dataset.products ?? []) {
        const id = String(product.id ?? "");
        await run(
          `INSERT INTO products(id, sku, name, status, base_unit, track_stock, selling_price_centavos, barcode, category)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [id, product.sku ?? null, product.name ?? "Product", product.status ?? "active", product.base_unit ?? "piece", product.track_stock === false ? 0 : 1, product.selling_price_centavos ?? null, product.barcode ?? null, product.category ?? null],
        );
        const quantity = product.quantity == null ? null : Number(product.quantity);
        const hasBaseline = product.has_baseline === true || quantity !== null;
        await run(
          "INSERT INTO stock_balances(product_id, quantity, has_baseline, inventory_revision) VALUES (?, ?, ?, ?);",
          [id, quantity, hasBaseline ? 1 : 0, Number(product.inventory_revision ?? 0)],
        );
      }
      const employeeId = dataset.employee?.employee_id ?? "";
      for (const shift of dataset.attendance?.shifts ?? []) {
        await run(
          "INSERT INTO attendance_shifts(id, employee_id, clock_in, clock_out, record_version, confirmed, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?);",
          [shift.id, employeeId, shift.clock_in, shift.clock_out ?? null, shift.record_version ?? 1, shift.confirmed ? 1 : 0, shift.confirmed_at ?? null],
        );
      }
      for (const event of dataset.attendance?.events ?? []) {
        await run(
          "INSERT INTO attendance_events(id, shift_id, employee_id, event_type, occurred_at, pending) VALUES (?, ?, ?, ?, ?, 0);",
          [event.id, event.shift_id ?? null, employeeId, event.event_type, event.occurred_at],
        );
      }
      for (const count of dataset.counts ?? []) {
        await run(
          "INSERT INTO count_submissions(id, product_id, counted, inventory_revision, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
          [count.id, count.product_id, count.counted ?? 0, 0, count.status ?? "pending", count.created_at ?? new Date().toISOString()],
        );
      }
      await db.commitTransaction();
      openTransaction = false;
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}

export async function pendingStaffEvents(): Promise<StaffOutboxRow[]> {
  return enqueue(async () => {
    const rows = await query("SELECT * FROM outbox WHERE status IN ('pending', 'rejected') ORDER BY device_seq;");
    return rows.map((row) => ({
      eventId: textValue(row, "event_id"),
      operationId: textValue(row, "operation_id"),
      deviceSeq: Number(row.device_seq ?? 0),
      generation: Number(row.generation ?? 1),
      eventType: textValue(row, "event_type"),
      payload: textValue(row, "payload"),
      status: textValue(row, "status"),
      createdAt: textValue(row, "created_at"),
    }));
  });
}

export async function markStaffEvent(eventId: string, status: string): Promise<void> {
  return enqueue(async () => {
    await run("UPDATE outbox SET status = ? WHERE event_id = ?;", [status, eventId]);
    if (status === "synced") await run("UPDATE attendance_events SET pending = 0 WHERE id = ?;", [eventId]);
  });
}

export async function markStaffSynced(lastAppliedSeq: number): Promise<void> {
  return enqueue(async () => {
    await run("UPDATE device_state SET last_applied_seq = ?, last_successful_sync_at = ? WHERE id = 1;", [lastAppliedSeq, new Date().toISOString()]);
  });
}

async function currentEmployee(): Promise<{ employeeId: string; profileId: string }> {
  const device = (await query("SELECT employee_id, bound_profile_id FROM device_state WHERE id = 1;"))[0];
  const employeeId = textValue(device, "employee_id");
  const profileId = textValue(device, "bound_profile_id");
  if (!employeeId || !profileId) throw new Error("This phone is not bound to an employee.");
  return { employeeId, profileId };
}

async function openBreakStart(employeeId: string, shiftId: string, clockIn: string): Promise<Record<string, unknown> | undefined> {
  const lastBreakStart = (await query(
    `SELECT id, occurred_at FROM attendance_events
     WHERE employee_id = ? AND event_type = 'attendance_break_start'
       AND (shift_id = ? OR shift_id IS NULL) AND occurred_at >= ?
     ORDER BY occurred_at DESC LIMIT 1;`,
    [employeeId, shiftId, clockIn],
  ))[0];
  const lastBreakEnd = (await query(
    `SELECT occurred_at FROM attendance_events
     WHERE employee_id = ? AND event_type = 'attendance_break_end'
       AND (shift_id = ? OR shift_id IS NULL) AND occurred_at >= ?
     ORDER BY occurred_at DESC LIMIT 1;`,
    [employeeId, shiftId, clockIn],
  ))[0];
  if (lastBreakStart && (!lastBreakEnd || textValue(lastBreakEnd, "occurred_at") < textValue(lastBreakStart, "occurred_at"))) {
    return lastBreakStart;
  }
  return undefined;
}

export async function postStaffClock(input: { operationId: string; kind: "in" | "out"; at?: string; actorProfileId: string }): Promise<{ duplicate: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true };
    }
    const actor = await currentEmployee();
    if (actor.profileId !== input.actorProfileId) throw new Error("This phone can only record the signed-in employee.");
    const at = input.at ?? new Date().toISOString();
    const open = (await query("SELECT * FROM attendance_shifts WHERE employee_id = ? AND clock_out IS NULL;", [actor.employeeId]))[0];
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      if (input.kind === "in") {
        if (open) throw new Error("Already clocked in.");
        const shiftId = crypto.randomUUID();
        await run("INSERT INTO attendance_shifts(id, employee_id, clock_in) VALUES (?, ?, ?);", [shiftId, actor.employeeId, at]);
        const eventId = await enqueueEvent(input.operationId, "attendance_clock_in", { employee_id: actor.employeeId, shift_id: shiftId, occurred_at: at }, input.actorProfileId);
        await run("INSERT INTO attendance_events(id, shift_id, employee_id, event_type, occurred_at, pending) VALUES (?, ?, ?, 'attendance_clock_in', ?, 1);", [eventId, shiftId, actor.employeeId, at]);
      } else {
        if (!open) throw new Error("Clock in first.");
        if (await openBreakStart(actor.employeeId, textValue(open, "id"), textValue(open, "clock_in"))) {
          throw new Error("End the open break first.");
        }
        if (at < textValue(open, "clock_in")) throw new Error("A clock-out cannot precede the clock-in.");
        await run("UPDATE attendance_shifts SET clock_out = ? WHERE id = ?;", [at, textValue(open, "id")]);
        const eventId = await enqueueEvent(input.operationId, "attendance_clock_out", { employee_id: actor.employeeId, shift_id: textValue(open, "id"), occurred_at: at }, input.actorProfileId);
        await run("INSERT INTO attendance_events(id, shift_id, employee_id, event_type, occurred_at, pending) VALUES (?, ?, ?, 'attendance_clock_out', ?, 1);", [eventId, textValue(open, "id"), actor.employeeId, at]);
      }
      await rememberOperation(input.operationId, fingerprint, { duplicate: false });
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}

export async function postStaffBreak(input: { operationId: string; at?: string; actorProfileId: string }): Promise<{ duplicate: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true };
    }
    const actor = await currentEmployee();
    if (actor.profileId !== input.actorProfileId) throw new Error("This phone can only record the signed-in employee.");
    const open = (await query("SELECT * FROM attendance_shifts WHERE employee_id = ? AND clock_out IS NULL;", [actor.employeeId]))[0];
    if (!open) throw new Error("Clock in first.");
    const at = input.at ?? new Date().toISOString();
    const lastBreakStart = await openBreakStart(actor.employeeId, textValue(open, "id"), textValue(open, "clock_in"));
    const onBreak = Boolean(lastBreakStart);
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      if (!onBreak) {
        const breakId = crypto.randomUUID();
        const eventId = await enqueueEvent(input.operationId, "attendance_break_start", { employee_id: actor.employeeId, shift_id: textValue(open, "id"), break_id: breakId, occurred_at: at }, input.actorProfileId);
        await run("INSERT INTO attendance_events(id, shift_id, employee_id, event_type, occurred_at, pending) VALUES (?, ?, ?, 'attendance_break_start', ?, 1);", [eventId, textValue(open, "id"), actor.employeeId, at]);
      } else {
        const eventId = await enqueueEvent(input.operationId, "attendance_break_end", { employee_id: actor.employeeId, shift_id: textValue(open, "id"), break_id: textValue(lastBreakStart, "id"), occurred_at: at }, input.actorProfileId);
        await run("INSERT INTO attendance_events(id, shift_id, employee_id, event_type, occurred_at, pending) VALUES (?, ?, ?, 'attendance_break_end', ?, 1);", [eventId, textValue(open, "id"), actor.employeeId, at]);
      }
      await rememberOperation(input.operationId, fingerprint, { duplicate: false });
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}

export async function postStaffCount(input: { operationId: string; productId: string; counted: number; confirmZero?: boolean; actorProfileId: string }): Promise<{ duplicate: boolean; pending: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash, result_json FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      const saved = JSON.parse(textValue(prior[0], "result_json") || "{}") as { pending?: boolean };
      return { duplicate: true, pending: Boolean(saved.pending) };
    }
    if (!Number.isInteger(input.counted) || input.counted < 0) throw new Error("Enter a whole count of zero or more.");
    if (input.counted === 0 && !input.confirmZero) throw new Error("Confirm a zero count.");
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const balance = (await query("SELECT quantity, has_baseline, inventory_revision FROM stock_balances WHERE product_id = ?;", [input.productId]))[0];
      if (!balance) throw new Error("That product is not on this phone.");
      const hasBaseline = Number(balance.has_baseline ?? 0) === 1;
      if (!hasBaseline) {
        await run("UPDATE stock_balances SET quantity = ?, has_baseline = 1, inventory_revision = inventory_revision + 1 WHERE product_id = ?;", [input.counted, input.productId]);
        const batchId = crypto.randomUUID();
        const movementId = crypto.randomUUID();
        await enqueueEvent(input.operationId, "stock_opening", {
          product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero), batch_id: batchId, movement_id: movementId,
        }, input.actorProfileId);
        await rememberOperation(input.operationId, fingerprint, { pending: false });
        await db.commitTransaction();
        openTransaction = false;
        return { duplicate: false, pending: false };
      }
      const currentQty = Number(balance.quantity ?? 0);
      const revision = Number(balance.inventory_revision ?? 0);
      const submissionId = crypto.randomUUID();
      const pending = input.counted !== currentQty;
      await run(
        "INSERT INTO count_submissions(id, product_id, counted, inventory_revision, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
        [submissionId, input.productId, input.counted, revision, pending ? "pending" : "approved", new Date().toISOString()],
      );
      await enqueueEvent(input.operationId, "stock_count_adjustment", {
        product_id: input.productId,
        counted: input.counted,
        confirm_zero: Boolean(input.confirmZero),
        inventory_revision: revision,
        submission_id: submissionId,
        verification_id: pending ? null : submissionId,
        movement_id: pending ? null : crypto.randomUUID(),
        batch_id: null,
        decision: null,
      }, input.actorProfileId);
      await rememberOperation(input.operationId, fingerprint, { pending });
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false, pending };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}

export async function enqueueStaffOnlineMovement(input: {
  operationId: string;
  productId: string;
  quantity: number;
  note: string;
  type: "receipt" | "damage" | "spoilage";
  expiryOn?: string;
  actorProfileId: string;
}): Promise<{ duplicate: boolean; eventId: string }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash, result_json FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      const saved = JSON.parse(textValue(prior[0], "result_json") || "{}") as { eventId?: string };
      return { duplicate: true, eventId: saved.eventId ?? "" };
    }
    if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error("Enter a whole quantity greater than zero.");
    const product = (await query("SELECT track_stock FROM products WHERE id = ?;", [input.productId]))[0];
    if (!product) throw new Error("That product is not on this phone.");
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      let eventId = "";
      if (input.type === "receipt") {
        eventId = await enqueueEvent(input.operationId, "stock_receipt", {
          lines: [{
            product_id: input.productId,
            quantity: input.quantity,
            note: input.note,
            expires_on: input.expiryOn ?? null,
            line_id: crypto.randomUUID(),
            batch_id: crypto.randomUUID(),
          }],
        }, input.actorProfileId);
      } else {
        eventId = await enqueueEvent(input.operationId, `stock_${input.type}`, {
          product_id: input.productId,
          quantity: input.quantity,
          note: input.note,
          movement_id: crypto.randomUUID(),
          batch_id: null,
        }, input.actorProfileId);
      }
      await rememberOperation(input.operationId, fingerprint, { eventId });
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false, eventId };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}
