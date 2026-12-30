import fs from "node:fs";
import path from "node:path";
import SqliteDatabase from "better-sqlite3";
import { reconcileImportFiles } from "./import-files.js";
import { backfillDraftEvidence, recomputeDerivedEvidence, repairIdentityCompleteness } from "./ledger.js";
import { refreshRecoveryHoldCoverage } from "./recovery-holds.js";

export type KioskRuntime = "development" | "test" | "production";

const productionRoot = path.win32.normalize("C:\\SylviaEateryData").toLowerCase();

export class KioskStartupError extends Error {}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

export function canonicalDataDir(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  return fs.realpathSync.native(dataDir);
}

export function assertRuntimePath(runtime: KioskRuntime, canonical: string): void {
  if (runtime === "production") return;
  const normalized = path.win32.normalize(canonical).toLowerCase();
  if (normalized === productionRoot || normalized.startsWith(`${productionRoot}\\`)) {
    throw new KioskStartupError("Development and test refuse the production data directory.");
  }
}

function acquireLock(dataDir: string): string {
  const lockPath = path.join(dataDir, "kiosk.lock");
  const token = crypto.randomUUID();
  const body = JSON.stringify({ pid: process.pid, token });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const handle = fs.openSync(lockPath, "wx");
      fs.writeFileSync(handle, body);
      fs.closeSync(handle);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let recorded: { pid?: number; token?: string };
      try {
        recorded = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; token?: string };
      } catch {
        throw new KioskStartupError("The kiosk lock is unreadable.");
      }
      if (pidAlive(Number(recorded.pid))) throw new KioskStartupError("Another kiosk process holds this data directory.");
      const stalePath = `${lockPath}.${recorded.token ?? "stale"}.stale`;
      try {
        fs.renameSync(lockPath, stalePath);
      } catch {
        continue;
      }
      const moved = JSON.parse(fs.readFileSync(stalePath, "utf8")) as { pid?: number; token?: string };
      if (pidAlive(Number(moved.pid)) || moved.token !== recorded.token) {
        if (!fs.existsSync(lockPath)) fs.renameSync(stalePath, lockPath);
        throw new KioskStartupError("Another kiosk process holds this data directory.");
      }
      fs.unlinkSync(stalePath);
    }
  }
  throw new KioskStartupError("The kiosk lock could not be acquired.");
}

export function releaseLock(dataDir: string, token: string): void {
  const lockPath = path.join(dataDir, "kiosk.lock");
  if (!fs.existsSync(lockPath)) return;
  const recorded = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number; token: string };
  if (recorded.pid === process.pid && recorded.token === token) fs.unlinkSync(lockPath);
}

function applyMigrations(db: KioskSqlite, migrationsDir: string): void {
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
  db.exec("create table if not exists schema_migrations (id text primary key, applied_at text not null)");
  for (const file of files) {
    const applied = db.prepare("select 1 from schema_migrations where id = ?").get(file);
    if (applied) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const run = db.transaction(() => {
      db.exec(sql);
      db.prepare("insert into schema_migrations (id, applied_at) values (?, ?)").run(file, new Date().toISOString());
    });
    run();
  }
}

export type KioskHandle = {
  db: KioskSqlite;
  dataDir: string;
  ready: boolean;
  close: () => void;
};

export function openKiosk(options: { dataDir: string; runtime: KioskRuntime; migrationsDir: string }): KioskHandle {
  const requested = path.resolve(options.dataDir);
  assertRuntimePath(options.runtime, requested);
  const dataDir = canonicalDataDir(requested);
  assertRuntimePath(options.runtime, dataDir);
  const lockToken = acquireLock(dataDir);
  const databasePath = path.join(dataDir, "sylvia.sqlite");
  let db: KioskSqlite | undefined;
  try {
    db = new SqliteDatabase(databasePath);
    db.pragma("foreign_keys = ON");
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = FULL");
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new KioskStartupError("The local database failed its integrity check.");
    const compatibility = db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'schema_compatibility'").get() as { present: number } | undefined;
    if (compatibility) {
      const recorded = db.prepare("select version from schema_compatibility where id = 1").get() as { version: number } | undefined;
      if (recorded && recorded.version > 16) throw new KioskStartupError("This database version is not compatible with this kiosk.");
    }
    applyMigrations(db, options.migrationsDir);
    const appliedVersion = db.prepare("select version from schema_compatibility where id = 1").get() as { version: number } | undefined;
    if (!appliedVersion || appliedVersion.version !== 16) throw new KioskStartupError("This database version is not compatible with this kiosk.");
    refreshRecoveryHoldCoverage(db);
    backfillDraftEvidence(db);
    recomputeDerivedEvidence(db);
    repairIdentityCompleteness(db);
    reconcileImportFiles(db, dataDir);
    return {
      db,
      dataDir,
      ready: true,
      close: () => {
        db?.close();
        releaseLock(dataDir, lockToken);
      },
    };
  } catch (error) {
    db?.close();
    releaseLock(dataDir, lockToken);
    throw error;
  }
}
