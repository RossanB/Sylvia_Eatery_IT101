import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from "@capacitor-community/sqlite";
import type { Movement, Product, StocktakeSubmission } from "@/domain/types";

const DB_NAME = "sylvias_eatery";
let sqlite: SQLiteConnection | null = null;
let connection: SQLiteDBConnection | null = null;
let writesEnabled = true;
let openTransaction = false;
let queue: Promise<unknown> = Promise.resolve();

export type AdminDeviceState = {
  deviceId: string;
  generation: number;
  lastAppliedSeq: number;
  lastSuccessfulSyncAt: string | null;
  originEnabled: boolean;
  boundProfileId: string | null;
};

export type AdminOutboxRow = {
  eventId: string;
  operationId: string;
  deviceSeq: number;
  generation: number;
  eventType: string;
  payload: string;
  status: string;
  createdAt: string;
};

export type AdminLedgerSnapshot = {
  schemaVersion: number;
  writesEnabled: boolean;
  device: AdminDeviceState | null;
  products: Product[];
  movements: Movement[];
  stocktakes: StocktakeSubmission[];
  pending: AdminOutboxRow[];
  conflicts: Array<{ id: string; reason: string; status: string; eventId: string | null }>;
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
  if (!connection) throw new Error("The operational Android database is not open.");
  if (!writesEnabled) throw new Error("This phone refused writes after a failed database migration.");
  return connection;
}

async function query(sql: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  if (!connection) throw new Error("The operational Android database is not open.");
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
      bound_profile_id TEXT
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY NOT NULL,
      sku TEXT,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      base_unit TEXT NOT NULL,
      track_stock INTEGER NOT NULL DEFAULT 1,
      selling_price_centavos INTEGER,
      cost_centavos INTEGER,
      barcode TEXT,
      source_label TEXT,
      record_version INTEGER NOT NULL DEFAULT 1,
      category TEXT,
      review_note TEXT,
      restock_target INTEGER
    );
    CREATE TABLE IF NOT EXISTS product_aliases (product_id TEXT NOT NULL, alias TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS product_units (product_id TEXT NOT NULL, label TEXT NOT NULL, factor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS stock_balances (
      product_id TEXT PRIMARY KEY NOT NULL,
      quantity INTEGER,
      has_baseline INTEGER NOT NULL DEFAULT 0,
      inventory_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS stock_batches (
      id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      expires_on TEXT,
      blocked INTEGER NOT NULL DEFAULT 0,
      received_at TEXT
    );
    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY NOT NULL,
      event_id TEXT,
      product_id TEXT NOT NULL,
      movement_type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      direction TEXT NOT NULL,
      note TEXT,
      batch_id TEXT,
      affects_balance INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS count_submissions (
      id TEXT PRIMARY KEY NOT NULL,
      product_id TEXT NOT NULL,
      counted INTEGER NOT NULL,
      inventory_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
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
    CREATE TABLE IF NOT EXISTS conflicts (
      id TEXT PRIMARY KEY NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL,
      event_id TEXT
    );
    CREATE TABLE IF NOT EXISTS stock_reversals (
      original_movement_id TEXT PRIMARY KEY NOT NULL,
      reversal_movement_id TEXT NOT NULL,
      reversal_event_id TEXT
    );
    `,
    false,
  );
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '1');");
}

async function applySchema2(): Promise<void> {
  const columns = await query("PRAGMA table_info(products);");
  if (!columns.some((column) => textValue(column, "name") === "restock_target")) {
    await connection?.execute("ALTER TABLE products ADD COLUMN restock_target INTEGER;", false);
  }
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '2');");
}

async function applySchema3(): Promise<void> {
  await connection?.execute(
    `
    CREATE TABLE IF NOT EXISTS product_photos (
      product_id TEXT PRIMARY KEY NOT NULL,
      profile_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      image_path TEXT NOT NULL,
      thumb_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      source TEXT NOT NULL,
      removed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS product_photos_identity ON product_photos(profile_id, device_id);
    `,
    false,
  );
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '3');");
}

async function migrate(): Promise<void> {
  let version = await currentSchemaVersion();
  if (version === 0) {
    await applySchema1();
    version = 1;
  }
  if (version === 1) {
    await applySchema2();
    version = 2;
  }
  if (version === 2) {
    await applySchema3();
    version = 3;
  }
  if (version !== 3) throw new Error("This phone cannot open a newer operational database.");
}

async function connectAdminDatabase(): Promise<SQLiteDBConnection> {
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

export async function openAdminDatabase(): Promise<void> {
  return enqueue(async () => {
    writesEnabled = true;
    connection = await connectAdminDatabase();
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

function movementType(value: string): Movement["type"] {
  if (value === "stock_receipt" || value === "stock_production") return "receipt";
  if (value === "stock_damage") return "damage";
  if (value === "stock_spoilage") return "spoilage";
  if (value === "stock_supplier_return") return "supplier_return";
  if (value === "stock_manual_removal") return "manual_removal";
  if (value === "stock_opening" || value === "opening") return "opening";
  if (value === "stock_count_adjustment" || value === "stock_reversal") return "adjustment";
  return "verification";
}

export async function readAdminSnapshot(): Promise<AdminLedgerSnapshot> {
  return enqueue(async () => {
    const products = await query("SELECT * FROM products ORDER BY name, id;");
    const balances = await query("SELECT * FROM stock_balances;");
    const batches = await query("SELECT * FROM stock_batches;");
    const aliases = await query("SELECT * FROM product_aliases;");
    const units = await query("SELECT * FROM product_units;");
    const movements = await query("SELECT * FROM stock_movements ORDER BY created_at DESC;");
    const counts = await query("SELECT * FROM count_submissions ORDER BY created_at DESC;");
    const pending = await query("SELECT * FROM outbox WHERE status IN ('pending', 'rejected', 'conflict') ORDER BY device_seq;");
    const conflicts = await query("SELECT * FROM conflicts WHERE status = 'open';");
    const deviceRows = await query("SELECT * FROM device_state WHERE id = 1;");
    const balanceByProduct = new Map(balances.map((row) => [textValue(row, "product_id"), row]));
    const mapped: Product[] = products.map((row) => {
      const id = textValue(row, "id");
      const balance = balanceByProduct.get(id);
      const hasBaseline = Number(balance?.has_baseline ?? 0) === 1;
      return {
        id,
        sourceLabel: textValue(row, "source_label") || textValue(row, "name"),
        name: textValue(row, "name"),
        category: textValue(row, "category") || null,
        status: (textValue(row, "status") as Product["status"]) || "draft",
        reviewStatus: null,
        reviewNote: textValue(row, "review_note") || null,
        reviewHistory: [],
        sku: textValue(row, "sku") || null,
        barcode: textValue(row, "barcode") || null,
        aliases: [...new Set(aliases.filter((alias) => textValue(alias, "product_id") === id).map((alias) => textValue(alias, "alias")))],
        packFactor: numberOrNull(units.find((unit) => textValue(unit, "product_id") === id)?.factor),
        costCentavos: numberOrNull(row.cost_centavos),
        sellingPriceCentavos: numberOrNull(row.selling_price_centavos),
        onHand: hasBaseline ? numberOrNull(balance?.quantity) : null,
        trackingEnabled: Number(row.track_stock ?? 1) === 1,
        restockTarget: numberOrNull(row.restock_target),
        batches: batches.filter((batch) => textValue(batch, "product_id") === id).map((batch) => ({
          id: textValue(batch, "id"),
          quantityBase: Number(batch.quantity ?? 0),
          expiryOn: textValue(batch, "expires_on") || null,
          receivedAt: textValue(batch, "received_at") || new Date().toISOString(),
        })),
        baseUnit: (textValue(row, "base_unit") as Product["baseUnit"]) || "piece",
        origin: "database",
        recordVersion: Number(row.record_version ?? 1),
      };
    });
    const names = new Map(mapped.map((product) => [product.id, product.name]));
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
      products: mapped,
      movements: movements.map((row) => ({
        id: textValue(row, "id"),
        productId: textValue(row, "product_id"),
        type: movementType(textValue(row, "movement_type")),
        quantityBase: Number(row.quantity ?? 0),
        note: textValue(row, "note"),
        at: textValue(row, "created_at"),
        appliesToOnHand: Number(row.affects_balance ?? 0) === 1,
        submissionId: null,
      })),
      stocktakes: counts.map((row) => ({
        id: textValue(row, "id"),
        productId: textValue(row, "product_id"),
        productName: names.get(textValue(row, "product_id")) ?? "Product",
        recordedQuantity: null,
        submittedQuantity: Number(row.counted ?? 0),
        difference: null,
        at: textValue(row, "created_at"),
        revision: Number(row.inventory_revision ?? 0),
        status: (textValue(row, "status") as StocktakeSubmission["status"]) || "pending",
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
      conflicts: conflicts.map((row) => ({
        id: textValue(row, "id"),
        reason: textValue(row, "reason"),
        status: textValue(row, "status"),
        eventId: textValue(row, "event_id") || null,
      })),
    };
  });
}

type Dataset = {
  device_id?: string;
  generation?: number;
  last_applied_seq?: number;
  origin_enabled?: boolean;
  bound_profile_id?: string;
  products?: Array<Record<string, unknown>>;
  balances?: Array<Record<string, unknown>>;
  batches?: Array<Record<string, unknown>>;
  movements?: Array<Record<string, unknown>>;
  counts?: Array<Record<string, unknown>>;
  costs?: Array<Record<string, unknown>>;
  aliases?: Array<Record<string, unknown>>;
  units?: Array<Record<string, unknown>>;
  restock?: Array<Record<string, unknown>>;
  conflicts?: Array<Record<string, unknown>>;
};

async function rebindOutboxToDevice(deviceId: string, generation: number, lastAppliedSeq: number): Promise<void> {
  const pending = await query("SELECT event_id, payload, device_seq FROM outbox WHERE status IN ('pending', 'rejected', 'conflict') ORDER BY device_seq;");
  const localDevice = (await query("SELECT device_id, generation FROM device_state WHERE id = 1;"))[0];
  const deviceChanged = !localDevice
    || textValue(localDevice, "device_id") !== deviceId
    || Number(localDevice.generation ?? 1) !== generation;
  if (!deviceChanged) return;
  await run("DELETE FROM outbox WHERE status = 'synced';");
  let reboundSeq = lastAppliedSeq + 1;
  for (const row of pending) {
    let envelope: Record<string, unknown> = {};
    try {
      envelope = JSON.parse(textValue(row, "payload")) as Record<string, unknown>;
    } catch {
      envelope = {};
    }
    envelope.device_id = deviceId;
    envelope.generation = generation;
    envelope.device_seq = reboundSeq;
    await run(
      "UPDATE outbox SET device_seq = ?, generation = ?, payload = ? WHERE event_id = ?;",
      [reboundSeq, generation, JSON.stringify(envelope), textValue(row, "event_id")],
    );
    reboundSeq += 1;
  }
}

async function writeDeviceState(dataset: Dataset, markSynced = true): Promise<void> {
  const previous = markSynced ? null : (await query("SELECT last_successful_sync_at FROM device_state WHERE id = 1;"))[0];
  const syncedAt = markSynced ? new Date().toISOString() : (textValue(previous ?? undefined, "last_successful_sync_at") || null);
  await run(
    `INSERT OR REPLACE INTO device_state(id, device_id, generation, last_applied_seq, last_successful_sync_at, origin_enabled, bound_profile_id)
     VALUES (1, ?, ?, ?, ?, ?, ?);`,
    [dataset.device_id, dataset.generation ?? 1, dataset.last_applied_seq ?? 0, syncedAt, dataset.origin_enabled ? 1 : 0, dataset.bound_profile_id ?? null],
  );
}

export async function bootstrapAdminDataset(dataset: Dataset, preservePending: boolean): Promise<void> {
  return enqueue(async () => {
    if (dataset.device_id) {
      await rebindOutboxToDevice(String(dataset.device_id), Number(dataset.generation ?? 1), Number(dataset.last_applied_seq ?? 0));
    }
    const pending = preservePending ? await query("SELECT COUNT(*) AS total FROM outbox WHERE status IN ('pending', 'rejected', 'conflict');") : [{ total: 0 }];
    if (preservePending && Number(pending[0]?.total ?? 0) > 0) {
      if (dataset.device_id) await writeDeviceState(dataset, false);
      await run("DELETE FROM conflicts;");
      for (const conflict of dataset.conflicts ?? []) {
        await run("INSERT INTO conflicts(id, reason, status, event_id) VALUES (?, ?, ?, ?);", [conflict.id, conflict.reason ?? "conflict", conflict.status ?? "open", conflict.event_id ?? null]);
      }
      return;
    }
    const localDevice = (await query("SELECT generation FROM device_state WHERE id = 1;"))[0];
    if (localDevice && dataset.generation != null && Number(localDevice.generation ?? 1) !== Number(dataset.generation)) {
      const unresolved = await query("SELECT COUNT(*) AS total FROM outbox WHERE status IN ('pending', 'rejected', 'conflict');");
      if (Number(unresolved[0]?.total ?? 0) > 0) {
        if (dataset.device_id) await writeDeviceState(dataset, false);
        return;
      }
    }
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      for (const table of ["product_aliases", "product_units", "stock_batches", "stock_reversals", "stock_movements", "count_submissions", "stock_balances", "products", "conflicts"]) {
        await run(`DELETE FROM ${table};`);
      }
      const costs = new Map((dataset.costs ?? []).map((row) => [String(row.product_id), numberOrNull(row.cost_centavos)]));
      const restock = new Map((dataset.restock ?? []).map((row) => [String(row.product_id), numberOrNull(row.target_quantity)]));
      for (const product of dataset.products ?? []) {
        await run(
          `INSERT INTO products(id, sku, name, status, base_unit, track_stock, selling_price_centavos, cost_centavos, barcode, source_label, record_version, category, review_note, restock_target)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            product.id, product.sku ?? null, product.name, product.status ?? "draft", product.base_unit ?? "piece",
            product.track_stock === false ? 0 : 1, product.selling_price_centavos ?? null, costs.get(String(product.id)) ?? null,
            product.barcode ?? null, product.source_label ?? product.name, product.record_version ?? 1, product.category ?? null, product.review_note ?? null,
            restock.get(String(product.id)) ?? null,
          ],
        );
      }
      for (const balance of dataset.balances ?? []) {
        await run(
          "INSERT INTO stock_balances(product_id, quantity, has_baseline, inventory_revision) VALUES (?, ?, ?, ?);",
          [balance.product_id, balance.quantity ?? null, balance.has_baseline ? 1 : 0, balance.inventory_revision ?? 0],
        );
      }
      for (const product of dataset.products ?? []) {
        const existing = await query("SELECT product_id FROM stock_balances WHERE product_id = ?;", [product.id]);
        if (existing.length === 0) {
          await run(
            "INSERT INTO stock_balances(product_id, quantity, has_baseline, inventory_revision) VALUES (?, NULL, 0, 0);",
            [product.id],
          );
        }
      }
      for (const batch of dataset.batches ?? []) {
        await run(
          "INSERT INTO stock_batches(id, product_id, quantity, expires_on, blocked, received_at) VALUES (?, ?, ?, ?, ?, ?);",
          [batch.id, batch.product_id, batch.quantity ?? 0, batch.expires_on ?? null, batch.blocked ? 1 : 0, batch.created_at ?? null],
        );
      }
      for (const movement of dataset.movements ?? []) {
        await run(
          `INSERT INTO stock_movements(id, event_id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [movement.id, movement.event_id ?? null, movement.product_id, movement.movement_type, movement.quantity ?? 0, movement.direction ?? "note", movement.note ?? null, movement.batch_id ?? null, movement.affects_balance ? 1 : 0, movement.created_at ?? new Date().toISOString()],
        );
      }
      for (const count of dataset.counts ?? []) {
        await run(
          "INSERT INTO count_submissions(id, product_id, counted, inventory_revision, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
          [count.id, count.product_id, count.counted ?? 0, count.inventory_revision ?? 0, count.status ?? "pending", count.created_at ?? new Date().toISOString()],
        );
      }
      for (const alias of dataset.aliases ?? []) {
        await run("INSERT INTO product_aliases(product_id, alias) VALUES (?, ?);", [alias.product_id, alias.alias]);
      }
      for (const unit of dataset.units ?? []) {
        await run("INSERT INTO product_units(product_id, label, factor) VALUES (?, ?, ?);", [unit.product_id, unit.label, unit.factor]);
      }
      for (const conflict of dataset.conflicts ?? []) {
        await run("INSERT INTO conflicts(id, reason, status, event_id) VALUES (?, ?, ?, ?);", [conflict.id, conflict.reason ?? "conflict", conflict.status ?? "open", conflict.event_id ?? null]);
      }
      await writeDeviceState(dataset);
      await run("DELETE FROM product_photos WHERE product_id NOT IN (SELECT id FROM products);");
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

export type ProductPhotoRecord = {
  productId: string;
  profileId: string;
  deviceId: string;
  imagePath: string;
  thumbPath: string;
  contentHash: string;
  source: string;
  removed: boolean;
  updatedAt: string;
};

export async function bindAdminProfile(profileId: string): Promise<void> {
  return enqueue(async () => {
    await run("UPDATE device_state SET bound_profile_id = ? WHERE id = 1;", [profileId]);
  });
}

export async function readProductPhotoIdentity(): Promise<{ profileId: string; deviceId: string } | null> {
  return enqueue(async () => {
    const rows = await query("SELECT bound_profile_id, device_id FROM device_state WHERE id = 1;");
    const row = rows[0];
    const profileId = textValue(row, "bound_profile_id");
    const deviceId = textValue(row, "device_id");
    if (!profileId || !deviceId) return null;
    return { profileId, deviceId };
  });
}

export async function listProductPhotoStates(profileId: string, deviceId: string): Promise<Map<string, { hasPhoto: boolean; tombstone: boolean }>> {
  return enqueue(async () => {
    const rows = await query(
      "SELECT product_id, image_path, removed FROM product_photos WHERE profile_id = ? AND device_id = ?;",
      [profileId, deviceId],
    );
    const states = new Map<string, { hasPhoto: boolean; tombstone: boolean }>();
    for (const row of rows) {
      const tombstone = Number(row.removed ?? 0) === 1;
      states.set(textValue(row, "product_id"), {
        hasPhoto: !tombstone && Boolean(textValue(row, "image_path")),
        tombstone,
      });
    }
    return states;
  });
}

export async function readActiveProductPhotos(profileId: string, deviceId: string): Promise<ProductPhotoRecord[]> {
  return enqueue(async () => {
    const rows = await query(
      "SELECT * FROM product_photos WHERE profile_id = ? AND device_id = ? AND removed = 0;",
      [profileId, deviceId],
    );
    return rows.map((row) => ({
      productId: textValue(row, "product_id"),
      profileId: textValue(row, "profile_id"),
      deviceId: textValue(row, "device_id"),
      imagePath: textValue(row, "image_path"),
      thumbPath: textValue(row, "thumb_path"),
      contentHash: textValue(row, "content_hash"),
      source: textValue(row, "source"),
      removed: false,
      updatedAt: textValue(row, "updated_at"),
    }));
  });
}

export async function saveProductPhotoRecord(input: {
  productId: string;
  profileId: string;
  deviceId: string;
  imagePath: string;
  thumbPath: string;
  contentHash: string;
  source: string;
}): Promise<ProductPhotoRecord> {
  return enqueue(async () => {
    const updatedAt = new Date().toISOString();
    await run(
      `INSERT OR REPLACE INTO product_photos(product_id, profile_id, device_id, image_path, thumb_path, content_hash, source, removed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?);`,
      [input.productId, input.profileId, input.deviceId, input.imagePath, input.thumbPath, input.contentHash, input.source, updatedAt],
    );
    return {
      productId: input.productId,
      profileId: input.profileId,
      deviceId: input.deviceId,
      imagePath: input.imagePath,
      thumbPath: input.thumbPath,
      contentHash: input.contentHash,
      source: input.source,
      removed: false,
      updatedAt,
    };
  });
}

export async function clearProductPhoto(productId: string, profileId: string, deviceId: string): Promise<void> {
  return enqueue(async () => {
    const updatedAt = new Date().toISOString();
    await run(
      `INSERT OR REPLACE INTO product_photos(product_id, profile_id, device_id, image_path, thumb_path, content_hash, source, removed, updated_at)
       VALUES (?, ?, ?, '', '', '', 'administrator', 1, ?);`,
      [productId, profileId, deviceId, updatedAt],
    );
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
  const device = (await query("SELECT * FROM device_state WHERE id = 1;"))[0];
  if (!device) throw new Error("This phone is not enrolled yet.");
  if (Number(device.origin_enabled ?? 0) !== 1) throw new Error("This phone cannot record shop stock until origin is authorized.");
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

function manilaToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
}

async function ensureBalance(productId: string): Promise<Record<string, unknown>> {
  const existing = (await query("SELECT quantity, has_baseline, inventory_revision FROM stock_balances WHERE product_id = ?;", [productId]))[0];
  if (existing) return existing;
  await run("INSERT INTO stock_balances(product_id, quantity, has_baseline, inventory_revision) VALUES (?, NULL, 0, 0);", [productId]);
  return { quantity: null, has_baseline: 0, inventory_revision: 0 };
}

async function pickBatch(productId: string, quantity: number, spoilage: boolean): Promise<string> {
  const today = manilaToday();
  const rows = await query("SELECT id, quantity, expires_on, blocked, received_at FROM stock_batches WHERE product_id = ? AND quantity > 0;", [productId]);
  const eligible = rows.filter((row) => spoilage || (Number(row.blocked ?? 0) === 0 && (!textValue(row, "expires_on") || textValue(row, "expires_on") >= today)));
  eligible.sort((left, right) => {
    const leftExpiry = textValue(left, "expires_on");
    const rightExpiry = textValue(right, "expires_on");
    if ((leftExpiry === "") !== (rightExpiry === "")) return leftExpiry === "" ? 1 : -1;
    return leftExpiry.localeCompare(rightExpiry);
  });
  const chosen = eligible.find((row) => Number(row.quantity ?? 0) >= quantity);
  if (!chosen) throw new Error("That batch cannot absorb the change.");
  return textValue(chosen, "id");
}

export async function postAdminReceipt(input: { operationId: string; productId: string; quantity: number; note: string; expiryOn?: string; actorProfileId: string }): Promise<{ duplicate: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true };
    }
    if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error("Enter a whole quantity greater than zero.");
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const product = (await query("SELECT track_stock FROM products WHERE id = ?;", [input.productId]))[0];
      if (!product) throw new Error("That product is not on this phone.");
      if (Number(product.track_stock ?? 1) !== 1) throw new Error("This product is not tracked.");
      const balance = await ensureBalance(input.productId);
      const hasBaseline = Number(balance?.has_baseline ?? 0) === 1;
      const lineId = crypto.randomUUID();
      const batchId = hasBaseline ? crypto.randomUUID() : null;
      if (hasBaseline && batchId) {
        await run("INSERT INTO stock_batches(id, product_id, quantity, expires_on, received_at) VALUES (?, ?, ?, ?, ?);", [batchId, input.productId, input.quantity, input.expiryOn ?? null, new Date().toISOString()]);
        await run("UPDATE stock_balances SET quantity = quantity + ?, inventory_revision = inventory_revision + 1 WHERE product_id = ?;", [input.quantity, input.productId]);
      }
      await run(
        "INSERT INTO stock_movements(id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) VALUES (?, ?, 'stock_receipt', ?, 'in', ?, ?, ?, ?);",
        [lineId, input.productId, input.quantity, input.note, batchId, hasBaseline ? 1 : 0, new Date().toISOString()],
      );
      const eventId = await enqueueEvent(input.operationId, "stock_receipt", {
        lines: [{ product_id: input.productId, quantity: input.quantity, note: input.note, expires_on: input.expiryOn ?? null, line_id: lineId, batch_id: batchId }],
      }, input.actorProfileId);
      await run("UPDATE stock_movements SET event_id = ? WHERE id = ?;", [eventId, lineId]);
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

export async function postAdminRemoval(input: { operationId: string; productId: string; quantity: number; note: string; type: "damage" | "spoilage" | "supplier_return" | "manual_removal"; actorProfileId: string }): Promise<{ duplicate: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true };
    }
    if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error("Enter a whole quantity greater than zero.");
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const balance = await ensureBalance(input.productId);
      const hasBaseline = Number(balance?.has_baseline ?? 0) === 1;
      if (hasBaseline && Number(balance?.quantity ?? 0) < input.quantity) throw new Error("That removal would make stock negative.");
      const movementId = crypto.randomUUID();
      let batchId: string | null = null;
      if (hasBaseline) {
        batchId = await pickBatch(input.productId, input.quantity, input.type === "spoilage");
        await run("UPDATE stock_batches SET quantity = quantity - ? WHERE id = ?;", [input.quantity, batchId]);
        await run("UPDATE stock_balances SET quantity = quantity - ?, inventory_revision = inventory_revision + 1 WHERE product_id = ?;", [input.quantity, input.productId]);
      } else if (input.type === "supplier_return" || input.type === "manual_removal") {
        throw new Error("Count this product before that removal.");
      }
      await run(
        "INSERT INTO stock_movements(id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) VALUES (?, ?, ?, ?, 'out', ?, ?, ?, ?);",
        [movementId, input.productId, `stock_${input.type}`, input.quantity, input.note, batchId, hasBaseline ? 1 : 0, new Date().toISOString()],
      );
      const eventId = await enqueueEvent(input.operationId, `stock_${input.type}`, {
        product_id: input.productId, quantity: input.quantity, note: input.note, movement_id: movementId, batch_id: batchId,
      }, input.actorProfileId);
      await run("UPDATE stock_movements SET event_id = ? WHERE id = ?;", [eventId, movementId]);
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

export async function postAdminCount(input: { operationId: string; productId: string; counted: number; confirmZero?: boolean; actorProfileId: string }): Promise<{ duplicate: boolean; pending: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash, result_json FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true, pending: false };
    }
    if (!Number.isInteger(input.counted) || input.counted < 0) throw new Error("Enter a whole count of zero or more.");
    if (input.counted === 0 && !input.confirmZero) throw new Error("Confirm a zero count.");
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const balance = await ensureBalance(input.productId);
      const hasBaseline = Number(balance?.has_baseline ?? 0) === 1;
      const submissionId = crypto.randomUUID();
      if (!hasBaseline) {
        const batchId = crypto.randomUUID();
        const movementId = crypto.randomUUID();
        await run("INSERT INTO stock_batches(id, product_id, quantity, received_at) VALUES (?, ?, ?, ?);", [batchId, input.productId, input.counted, new Date().toISOString()]);
        await run("UPDATE stock_balances SET quantity = ?, has_baseline = 1, inventory_revision = inventory_revision + 1 WHERE product_id = ?;", [input.counted, input.productId]);
        await run(
          "INSERT INTO stock_movements(id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) VALUES (?, ?, 'stock_opening', ?, 'set', 'Opening count', ?, 1, ?);",
          [movementId, input.productId, input.counted, batchId, new Date().toISOString()],
        );
        const eventId = await enqueueEvent(input.operationId, "stock_opening", {
          product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero), batch_id: batchId, movement_id: movementId,
        }, input.actorProfileId);
        await run("UPDATE stock_movements SET event_id = ? WHERE id = ?;", [eventId, movementId]);
        await rememberOperation(input.operationId, fingerprint, { pending: false });
        await db.commitTransaction();
        openTransaction = false;
        return { duplicate: false, pending: false };
      }
      const currentQty = Number(balance?.quantity ?? 0);
      const revision = Number(balance?.inventory_revision ?? 0);
      let movementId: string | null = null;
      let batchId: string | null = null;
      if (input.counted !== currentQty) {
        const delta = input.counted - currentQty;
        if (delta < 0) {
          batchId = await pickBatch(input.productId, -delta, false);
          await run("UPDATE stock_batches SET quantity = quantity - ? WHERE id = ?;", [-delta, batchId]);
        } else {
          const oldest = (await query("SELECT id FROM stock_batches WHERE product_id = ? ORDER BY received_at, id LIMIT 1;", [input.productId]))[0];
          if (!oldest) throw new Error("That batch cannot absorb the change.");
          batchId = textValue(oldest, "id");
          await run("UPDATE stock_batches SET quantity = quantity + ? WHERE id = ?;", [delta, batchId]);
        }
        movementId = crypto.randomUUID();
        await run("UPDATE stock_balances SET quantity = ?, inventory_revision = inventory_revision + 1 WHERE product_id = ?;", [input.counted, input.productId]);
        await run(
          "INSERT INTO stock_movements(id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) VALUES (?, ?, 'stock_count_adjustment', ?, ?, 'Count adjustment', ?, 1, ?);",
          [movementId, input.productId, Math.abs(delta), delta > 0 ? "in" : "out", batchId, new Date().toISOString()],
        );
      }
      await run(
        "INSERT INTO count_submissions(id, product_id, counted, inventory_revision, status, created_at) VALUES (?, ?, ?, ?, 'approved', ?);",
        [submissionId, input.productId, input.counted, revision, new Date().toISOString()],
      );
      const eventId = await enqueueEvent(input.operationId, "stock_count_adjustment", {
        product_id: input.productId, counted: input.counted, confirm_zero: Boolean(input.confirmZero),
        inventory_revision: revision, submission_id: submissionId, movement_id: movementId, batch_id: batchId, decision: "approved",
      }, input.actorProfileId);
      if (movementId) await run("UPDATE stock_movements SET event_id = ? WHERE id = ?;", [eventId, movementId]);
      await rememberOperation(input.operationId, fingerprint, { pending: false });
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false, pending: false };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      throw error;
    }
  });
}

export async function postAdminReversal(input: { operationId: string; movementId: string; actorProfileId: string }): Promise<{ duplicate: boolean }> {
  return enqueue(async () => {
    const fingerprint = JSON.stringify(input);
    const prior = await query("SELECT payload_hash FROM operation_results WHERE operation_id = ?;", [input.operationId]);
    if (prior[0]) {
      if (textValue(prior[0], "payload_hash") !== fingerprint) throw new Error("That retry does not match the original operation.");
      return { duplicate: true };
    }
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const movement = (await query("SELECT * FROM stock_movements WHERE id = ?;", [input.movementId]))[0];
      if (!movement) throw new Error("That stock note was not found.");
      if (textValue(movement, "movement_type") === "stock_opening" || textValue(movement, "direction") === "set") {
        throw new Error("That movement cannot be reversed.");
      }
      const already = await query("SELECT original_movement_id FROM stock_reversals WHERE original_movement_id = ?;", [input.movementId]);
      if (already[0]) throw new Error("That movement is already reversed.");
      const reversalId = crypto.randomUUID();
      const direction = textValue(movement, "direction");
      const quantity = Number(movement.quantity ?? 0);
      const productId = textValue(movement, "product_id");
      const batchId = textValue(movement, "batch_id") || null;
      const affects = Number(movement.affects_balance ?? 0) === 1;
      if (affects && batchId && (direction === "in" || direction === "out")) {
        const delta = direction === "in" ? -quantity : quantity;
        await run("UPDATE stock_batches SET quantity = quantity + ? WHERE id = ? AND quantity + ? >= 0;", [delta, batchId, delta]);
        await run("UPDATE stock_balances SET quantity = quantity + ?, inventory_revision = inventory_revision + 1 WHERE product_id = ? AND quantity + ? >= 0;", [delta, productId, delta]);
      }
      await run(
        "INSERT INTO stock_movements(id, product_id, movement_type, quantity, direction, note, batch_id, affects_balance, created_at) VALUES (?, ?, 'stock_reversal', ?, ?, 'Reversal', ?, ?, ?);",
        [reversalId, productId, quantity, direction === "in" ? "out" : direction === "out" ? "in" : "note", batchId, affects ? 1 : 0, new Date().toISOString()],
      );
      const eventId = await enqueueEvent(input.operationId, "stock_reversal", {
        original_event_id: textValue(movement, "event_id") || null,
        lines: [{ original_movement_id: input.movementId, reversal_movement_id: reversalId }],
      }, input.actorProfileId);
      await run("UPDATE stock_movements SET event_id = ? WHERE id = ?;", [eventId, reversalId]);
      await run("INSERT INTO stock_reversals(original_movement_id, reversal_movement_id, reversal_event_id) VALUES (?, ?, ?);", [input.movementId, reversalId, eventId]);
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

export async function pendingAdminEvents(): Promise<AdminOutboxRow[]> {
  return enqueue(async () => {
    const rows = await query("SELECT * FROM outbox WHERE status = 'pending' ORDER BY device_seq;");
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

export async function unresolvedAdminEvents(): Promise<AdminOutboxRow[]> {
  return enqueue(async () => {
    const rows = await query("SELECT * FROM outbox WHERE status IN ('pending', 'rejected', 'conflict') ORDER BY device_seq;");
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

export async function nextAdminDeclarationSeq(): Promise<number> {
  return enqueue(async () => {
    const rows = await query("SELECT value FROM schema_meta WHERE key = 'declaration_seq';");
    const next = Number(textValue(rows[0], "value") || "0") + 1;
    await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('declaration_seq', ?);", [String(next)]);
    return next;
  });
}

export async function markAdminEvent(eventId: string, status: string): Promise<void> {
  return enqueue(async () => {
    await run("UPDATE outbox SET status = ? WHERE event_id = ?;", [status, eventId]);
  });
}

export async function adminEventById(eventId: string): Promise<AdminOutboxRow | null> {
  return enqueue(async () => {
    const rows = await query("SELECT * FROM outbox WHERE event_id = ?;", [eventId]);
    const row = rows[0];
    if (!row) return null;
    return {
      eventId: textValue(row, "event_id"),
      operationId: textValue(row, "operation_id"),
      deviceSeq: Number(row.device_seq ?? 0),
      generation: Number(row.generation ?? 1),
      eventType: textValue(row, "event_type"),
      payload: textValue(row, "payload"),
      status: textValue(row, "status"),
      createdAt: textValue(row, "created_at"),
    };
  });
}

export async function markAdminSynced(lastAppliedSeq: number): Promise<void> {
  return enqueue(async () => {
    await run("UPDATE device_state SET last_applied_seq = ?, last_successful_sync_at = ? WHERE id = 1;", [lastAppliedSeq, new Date().toISOString()]);
  });
}

export function adminWritesEnabled(): boolean {
  return writesEnabled;
}
