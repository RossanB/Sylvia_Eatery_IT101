import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from "@capacitor-community/sqlite";
import { androidSchemaTarget } from "./android-native";
import { classifyRetry, INJECTED_FAILURE_MESSAGE, MISMATCHED_RETRY_ERROR, parseStoredOperation } from "./android-retry";

export type SqlitePragmas = {
  journalMode: string;
  synchronous: string;
  foreignKeys: string;
  busyTimeout: string;
  sqliteVersion: string;
  foreignKeysAfterEnable: string;
};

export type FeasibilityProduct = {
  id: string;
  name: string;
  barcode: string;
  category: string | null;
  sellingPriceCentavos: number | null;
  onHand: number | null;
  counted: boolean;
  upgradeNote: string | null;
};

export type PendingOperation = {
  id: string;
  operationId: string;
  kind: string;
  payload: string;
  status: string;
  createdAt: string;
};

export type CsvCopyRecord = {
  id: string;
  filename: string;
  size: number;
  privatePath: string;
  identifier: string | null;
  createdAt: string;
};

export type FeasibilitySnapshot = {
  schemaVersion: number;
  writesEnabled: boolean;
  products: FeasibilityProduct[];
  pending: PendingOperation[];
  csvCopies: CsvCopyRecord[];
  pragmas: SqlitePragmas | null;
  lastRestartAt: string | null;
};

const DB_NAME = "sylvias_feasibility";
let sqlite: SQLiteConnection | null = null;

function sqliteConnection(): SQLiteConnection {
  if (!sqlite) sqlite = new SQLiteConnection(CapacitorSQLite);
  return sqlite;
}

let connection: SQLiteDBConnection | null = null;
let pragmas: SqlitePragmas | null = null;
let writesEnabled = true;
let openTransaction = false;
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function asRows(result: { values?: unknown[] } | undefined): Array<Record<string, unknown>> {
  const values = result?.values ?? [];
  return values.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}

function textValue(row: Record<string, unknown> | undefined, key: string): string {
  const value = row?.[key] ?? row?.[key.toLowerCase()] ?? Object.values(row ?? {})[0];
  return value == null ? "" : String(value);
}

function requireDb(): SQLiteDBConnection {
  if (!connection) throw new Error("The Android SQLite connection is not open.");
  if (!writesEnabled) throw new Error("This feasibility database refused writes after a failed migration.");
  return connection;
}

async function query(sql: string, values: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  const db = connection;
  if (!db) throw new Error("The Android SQLite connection is not open.");
  return asRows(await db.query(sql, values));
}

async function run(sql: string, values: unknown[] = []): Promise<void> {
  const db = requireDb();
  await db.run(sql, values, !openTransaction);
}

async function readPragma(name: string): Promise<string> {
  const rows = await query(`PRAGMA ${name};`);
  return textValue(rows[0], name);
}

async function measurePragmas(): Promise<SqlitePragmas> {
  const journalMode = await readPragma("journal_mode");
  const synchronous = await readPragma("synchronous");
  const foreignKeys = await readPragma("foreign_keys");
  const busyTimeout = await readPragma("busy_timeout");
  const versionRows = await query("SELECT sqlite_version() AS sqlite_version;");
  const sqliteVersion = textValue(versionRows[0], "sqlite_version");
  let foreignKeysAfterEnable = foreignKeys;
  if (foreignKeys !== "1") {
    await connection?.execute("PRAGMA foreign_keys = ON;", false);
    foreignKeysAfterEnable = await readPragma("foreign_keys");
  }
  return { journalMode, synchronous, foreignKeys, busyTimeout, sqliteVersion, foreignKeysAfterEnable };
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
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      barcode TEXT NOT NULL,
      category TEXT,
      selling_price_centavos INTEGER
    );
    CREATE TABLE IF NOT EXISTS stock_balances (
      product_id TEXT PRIMARY KEY NOT NULL,
      quantity INTEGER,
      counted INTEGER NOT NULL,
      FOREIGN KEY (product_id) REFERENCES products(id)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY NOT NULL,
      operation_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operation_results (
      operation_id TEXT PRIMARY KEY NOT NULL,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS csv_copies (
      id TEXT PRIMARY KEY NOT NULL,
      filename TEXT NOT NULL,
      size INTEGER NOT NULL,
      private_path TEXT NOT NULL,
      identifier TEXT,
      created_at TEXT NOT NULL
    );
    `,
    false,
  );
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '1');");
}

async function applySchema2(): Promise<void> {
  const columns = await query("PRAGMA table_info(products);");
  const hasNote = columns.some((column) => textValue(column, "name") === "upgrade_note");
  if (!hasNote) {
    await run("ALTER TABLE products ADD COLUMN upgrade_note TEXT;");
  }
  await run("UPDATE products SET upgrade_note = COALESCE(upgrade_note, 'kept-from-upgrade') WHERE id = 'syn-001';");
  await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '2');");
}

async function applyFailingSchema(): Promise<void> {
  await run("THIS IS NOT VALID SQL;");
}

async function migrate(): Promise<void> {
  const target = androidSchemaTarget();
  let version = await currentSchemaVersion();
  if (version === 0) {
    await applySchema1();
    version = 1;
  }
  if (target >= 2 && version < 2) {
    await applySchema2();
    version = 2;
  }
  if (target >= 3 && version < 3) {
    await applyFailingSchema();
  }
}

async function seedIfEmpty(): Promise<void> {
  const rows = await query("SELECT COUNT(*) AS total FROM products;");
  if (Number(textValue(rows[0], "total")) > 0) return;
  await run(
    "INSERT INTO products(id, name, barcode, category, selling_price_centavos) VALUES (?, ?, ?, ?, ?);",
    ["syn-001", "Synthetic item 001", "001", "Synthetic", null],
  );
  await run("INSERT INTO stock_balances(product_id, quantity, counted) VALUES (?, ?, ?);", ["syn-001", null, 0]);
  await run(
    "INSERT INTO products(id, name, barcode, category, selling_price_centavos) VALUES (?, ?, ?, ?, ?);",
    ["syn-002", "Synthetic counted zero", "002", "Synthetic", 2500],
  );
  await run("INSERT INTO stock_balances(product_id, quantity, counted) VALUES (?, ?, ?);", ["syn-002", 0, 1]);
}

export async function openAndroidDatabase(): Promise<SqlitePragmas> {
  return enqueue(async () => {
    writesEnabled = true;
    const plugin = sqliteConnection();
    try {
      const existing = await plugin.isConnection(DB_NAME, false);
      connection = existing.result ? await plugin.retrieveConnection(DB_NAME, false) : await plugin.createConnection(DB_NAME, false, "no-encryption", 1, false);
    } catch {
      connection = await plugin.retrieveConnection(DB_NAME, false);
    }
    try {
      await connection.open();
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/already open/i.test(message)) throw error;
    }
    pragmas = await measurePragmas();
    try {
      await migrate();
      await seedIfEmpty();
    } catch (error) {
      writesEnabled = false;
      pragmas = pragmas ?? (await measurePragmas());
      throw error instanceof Error ? error : new Error("The Android feasibility migration failed.");
    }
    await run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('last_open_at', ?);", [new Date().toISOString()]);
    return pragmas;
  });
}

export async function closeAndroidDatabase(): Promise<void> {
  await enqueue(async () => {
    if (!connection) return;
    if (openTransaction) {
      await connection.rollbackTransaction();
      openTransaction = false;
    }
    await connection.close();
    await sqliteConnection().closeConnection(DB_NAME, false);
    connection = null;
  });
}

export function recordedPragmas(): SqlitePragmas | null {
  return pragmas;
}

export function androidWritesEnabled(): boolean {
  return writesEnabled;
}

export async function readSnapshot(): Promise<FeasibilitySnapshot> {
  return enqueue(async () => {
    const version = await currentSchemaVersion();
    const noteSelect = version >= 2 ? "p.upgrade_note" : "NULL AS upgrade_note";
    const products = (await query(
      `SELECT p.id, p.name, p.barcode, p.category, p.selling_price_centavos, ${noteSelect}, b.quantity, b.counted
       FROM products p LEFT JOIN stock_balances b ON b.product_id = p.id
       ORDER BY p.id;`,
    )).map((row) => ({
      id: textValue(row, "id"),
      name: textValue(row, "name"),
      barcode: textValue(row, "barcode"),
      category: row.category == null ? null : String(row.category),
      sellingPriceCentavos: row.selling_price_centavos == null ? null : Number(row.selling_price_centavos),
      onHand: Number(row.counted) === 1 ? Number(row.quantity) : null,
      counted: Number(row.counted) === 1,
      upgradeNote: row.upgrade_note == null ? null : String(row.upgrade_note),
    }));
    const pending = (await query("SELECT id, operation_id, kind, payload, status, created_at FROM outbox ORDER BY created_at;")).map((row) => ({
      id: textValue(row, "id"),
      operationId: textValue(row, "operation_id"),
      kind: textValue(row, "kind"),
      payload: textValue(row, "payload"),
      status: textValue(row, "status"),
      createdAt: textValue(row, "created_at"),
    }));
    const csvCopies = (await query("SELECT id, filename, size, private_path, identifier, created_at FROM csv_copies ORDER BY created_at;")).map((row) => ({
      id: textValue(row, "id"),
      filename: textValue(row, "filename"),
      size: Number(row.size),
      privatePath: textValue(row, "private_path"),
      identifier: row.identifier == null ? null : String(row.identifier),
      createdAt: textValue(row, "created_at"),
    }));
    const restart = await query("SELECT value FROM schema_meta WHERE key = 'last_open_at';");
    return {
      schemaVersion: version,
      writesEnabled,
      products,
      pending,
      csvCopies,
      pragmas,
      lastRestartAt: restart[0] ? textValue(restart[0], "value") : null,
    };
  });
}

async function existingResult(operationId: string): Promise<string | null> {
  const rows = await query("SELECT result FROM operation_results WHERE operation_id = ?;", [operationId]);
  return rows[0] ? textValue(rows[0], "result") : null;
}

async function existingOutboxPayload(operationId: string): Promise<string | null> {
  const rows = await query("SELECT payload FROM outbox WHERE operation_id = ?;", [operationId]);
  return rows[0] ? textValue(rows[0], "payload") : null;
}

async function readProductBalance(productId: string): Promise<{ productId: string; balance: number | null; counted: boolean }> {
  const rows = await query("SELECT quantity, counted FROM stock_balances WHERE product_id = ?;", [productId]);
  return {
    productId,
    balance: rows[0]?.quantity == null ? null : Number(rows[0].quantity),
    counted: Number(rows[0]?.counted) === 1,
  };
}

async function storedOperation(operationId: string): Promise<{ exists: boolean; stored: ReturnType<typeof parseStoredOperation>; result: string | null }> {
  const result = await existingResult(operationId);
  const payload = await existingOutboxPayload(operationId);
  return {
    exists: Boolean(result || payload),
    stored: parseStoredOperation(result) ?? parseStoredOperation(payload),
    result,
  };
}

function decideRetry(operationId: string, productId: string, quantity: number, existing: Awaited<ReturnType<typeof storedOperation>>) {
  const decision = classifyRetry(existing.stored, { productId, quantity }, existing.exists);
  if (decision === "mismatch") {
    throw new Error(MISMATCHED_RETRY_ERROR);
  }
  if (decision === "duplicate") {
    return { duplicate: true as const, mismatch: false as const, result: existing.result ?? JSON.stringify({ productId, quantity, status: "pending_local" }) };
  }
  void operationId;
  return null;
}

export async function commitPendingCount(operationId: string, productId: string, quantity: number): Promise<{ duplicate: boolean; mismatch: boolean; result: string }> {
  return enqueue(async () => {
    const prior = decideRetry(operationId, productId, quantity, await storedOperation(operationId));
    if (prior) return prior;
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      const again = decideRetry(operationId, productId, quantity, await storedOperation(operationId));
      if (again) {
        await db.rollbackTransaction();
        openTransaction = false;
        return again;
      }
      const now = new Date().toISOString();
      await run("UPDATE stock_balances SET quantity = ?, counted = 1 WHERE product_id = ?;", [quantity, productId]);
      await run(
        "INSERT INTO outbox(id, operation_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
        [`out-${operationId}`, operationId, "synthetic_count", JSON.stringify({ productId, quantity }), "pending_local", now],
      );
      const result = JSON.stringify({ productId, quantity, status: "pending_local" });
      await run("INSERT INTO operation_results(operation_id, result, created_at) VALUES (?, ?, ?);", [operationId, result, now]);
      await db.commitTransaction();
      openTransaction = false;
      return { duplicate: false, mismatch: false, result };
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      if (error instanceof Error && error.message === MISMATCHED_RETRY_ERROR) throw error;
      const raced = await storedOperation(operationId);
      if (raced.exists) {
        const decided = decideRetry(operationId, productId, quantity, raced);
        if (decided) return decided;
      }
      throw error;
    }
  });
}

export async function explicitRollbackProbe(operationId: string, quantity: number): Promise<void> {
  return enqueue(async () => {
    const db = requireDb();
    await db.beginTransaction();
    openTransaction = true;
    try {
      await run("UPDATE stock_balances SET quantity = ?, counted = 1 WHERE product_id = ?;", [quantity, "syn-001"]);
      await run(
        "INSERT INTO outbox(id, operation_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
        [`out-${operationId}`, operationId, "rollback_probe", JSON.stringify({ productId: "syn-001", quantity }), "pending_local", new Date().toISOString()],
      );
      await db.rollbackTransaction();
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

export type FailureInjectionResult = {
  outcome: "injected_failure" | "unexpected_exception" | "failed_before_business_write" | "unexpected_success";
  message: string;
  before: { productId: string; balance: number | null; counted: boolean };
  inTransaction: { productId: string; balance: number | null; counted: boolean } | null;
};

export async function failBetweenWrites(operationId: string, quantity: number): Promise<FailureInjectionResult> {
  return enqueue(async () => {
    const db = requireDb();
    const before = await readProductBalance("syn-001");
    await db.beginTransaction();
    openTransaction = true;
    let reachedBusinessWrite = false;
    let inTransaction: FailureInjectionResult["inTransaction"] = null;
    try {
      await run("UPDATE stock_balances SET quantity = ?, counted = 1 WHERE product_id = ?;", [quantity, "syn-001"]);
      inTransaction = await readProductBalance("syn-001");
      if (inTransaction.balance !== quantity || inTransaction.counted !== true) {
        await db.rollbackTransaction();
        openTransaction = false;
        return { outcome: "failed_before_business_write", message: "The business write was not visible inside the transaction.", before, inTransaction };
      }
      reachedBusinessWrite = true;
      throw new Error(INJECTED_FAILURE_MESSAGE);
    } catch (error) {
      if (openTransaction) {
        await db.rollbackTransaction();
        openTransaction = false;
      }
      const message = error instanceof Error ? error.message : "Unexpected application exception.";
      const after = await readProductBalance("syn-001");
      const leftover = await storedOperation(operationId);
      if (leftover.exists || after.balance !== before.balance || after.counted !== before.counted) {
        return { outcome: "unexpected_success", message, before, inTransaction };
      }
      if (reachedBusinessWrite && message === INJECTED_FAILURE_MESSAGE) {
        return { outcome: "injected_failure", message, before, inTransaction };
      }
      if (!reachedBusinessWrite) {
        return { outcome: "failed_before_business_write", message, before, inTransaction };
      }
      return { outcome: "unexpected_exception", message, before, inTransaction };
    }
  });
}

export async function beginUncommitted(operationId: string, quantity: number): Promise<{ productId: string; balance: number | null; counted: boolean; outbox: number; results: number }> {
  return enqueue(async () => {
    const db = requireDb();
    if (openTransaction) throw new Error("A feasibility transaction is already open.");
    await db.beginTransaction();
    openTransaction = true;
    const now = new Date().toISOString();
    await run("UPDATE stock_balances SET quantity = ?, counted = 1 WHERE product_id = ?;", [quantity, "syn-001"]);
    await run(
      "INSERT INTO outbox(id, operation_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?);",
      [`out-${operationId}`, operationId, "force_stop_probe", JSON.stringify({ productId: "syn-001", quantity }), "pending_local", now],
    );
    await run("INSERT INTO operation_results(operation_id, result, created_at) VALUES (?, ?, ?);", [
      operationId,
      JSON.stringify({ productId: "syn-001", quantity, status: "uncommitted" }),
      now,
    ]);
    const staged = await readProductBalance("syn-001");
    const outbox = await query("SELECT COUNT(*) AS total FROM outbox WHERE operation_id = ?;", [operationId]);
    const results = await query("SELECT COUNT(*) AS total FROM operation_results WHERE operation_id = ?;", [operationId]);
    return {
      ...staged,
      outbox: Number(textValue(outbox[0], "total")),
      results: Number(textValue(results[0], "total")),
    };
  });
}

export async function commitOpenTransaction(): Promise<void> {
  return enqueue(async () => {
    const db = requireDb();
    if (!openTransaction) throw new Error("No feasibility transaction is open.");
    await db.commitTransaction();
    openTransaction = false;
  });
}

export async function saveCsvCopy(record: CsvCopyRecord): Promise<void> {
  return enqueue(async () => {
    await run(
      "INSERT OR REPLACE INTO csv_copies(id, filename, size, private_path, identifier, created_at) VALUES (?, ?, ?, ?, ?, ?);",
      [record.id, record.filename, record.size, record.privatePath, record.identifier, record.createdAt],
    );
  });
}

export async function deleteCsvCopy(id: string): Promise<CsvCopyRecord | null> {
  return enqueue(async () => {
    const rows = await query("SELECT id, filename, size, private_path, identifier, created_at FROM csv_copies WHERE id = ?;", [id]);
    if (!rows[0]) return null;
    await run("DELETE FROM csv_copies WHERE id = ?;", [id]);
    return {
      id: textValue(rows[0], "id"),
      filename: textValue(rows[0], "filename"),
      size: Number(rows[0].size),
      privatePath: textValue(rows[0], "private_path"),
      identifier: rows[0].identifier == null ? null : String(rows[0].identifier),
      createdAt: textValue(rows[0], "created_at"),
    };
  });
}

export async function probeRows(operationId: string, productId = "syn-001"): Promise<{
  productId: string;
  balance: number | null;
  counted: boolean;
  outbox: number;
  results: number;
  outboxPayload: string | null;
  resultPayload: string | null;
  outboxProductId: string | null;
  outboxQuantity: number | null;
  resultProductId: string | null;
  resultQuantity: number | null;
}> {
  return enqueue(async () => {
    const balance = await readProductBalance(productId);
    const outbox = await query("SELECT payload FROM outbox WHERE operation_id = ?;", [operationId]);
    const results = await query("SELECT result FROM operation_results WHERE operation_id = ?;", [operationId]);
    const outboxPayload = outbox[0] ? textValue(outbox[0], "payload") : null;
    const resultPayload = results[0] ? textValue(results[0], "result") : null;
    const outboxStored = parseStoredOperation(outboxPayload);
    const resultStored = parseStoredOperation(resultPayload);
    return {
      productId,
      balance: balance.balance,
      counted: balance.counted,
      outbox: outbox.length,
      results: results.length,
      outboxPayload,
      resultPayload,
      outboxProductId: outboxStored?.productId ?? null,
      outboxQuantity: outboxStored?.quantity ?? null,
      resultProductId: resultStored?.productId ?? null,
      resultQuantity: resultStored?.quantity ?? null,
    };
  });
}
