import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const { drizzle } = require("drizzle-orm/better-sqlite3");
const { integer, sqliteTable, text } = require("drizzle-orm/sqlite-core");
const { eq } = require("drizzle-orm");

const file = path.join(os.tmpdir(), `sylvia-install-${process.pid}.sqlite`);
const db = new Database(file);
db.pragma("foreign_keys = ON");
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = FULL");
const inserted = db.transaction(() => {
  db.exec("create table probe (id integer primary key, label text)");
  db.prepare("insert into probe (label) values (?)").run("ready");
  return db.prepare("select label from probe").get().label;
})();
if (inserted !== "ready") throw new Error("SQLite transaction failed.");
if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("SQLite journal mode was not WAL.");
const probe = sqliteTable("probe", { id: integer("id").primaryKey(), label: text("label") });
const found = drizzle(db).select().from(probe).where(eq(probe.label, "ready")).all();
if (found.length !== 1) throw new Error("Drizzle did not read the SQLite row.");
db.close();
fs.rmSync(file, { force: true });
fs.rmSync(`${file}-wal`, { force: true });
fs.rmSync(`${file}-shm`, { force: true });
console.log("better-sqlite3 prebuild, SQLite pragmas, transactions, and Drizzle are ready.");
