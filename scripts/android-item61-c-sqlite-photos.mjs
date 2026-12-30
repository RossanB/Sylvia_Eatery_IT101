import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const out = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c\\sylvias_eatery-check.db";
const pulled = spawnSync(adb, ["-s", "emulator-5554", "exec-out", "run-as", "ph.sylvias.eatery", "cat", "databases/sylvias_eaterySQLite.db"], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
if ((pulled.status ?? 1) !== 0) {
  console.error(pulled.stderr?.toString() || "sqlite pull failed");
  process.exit(1);
}
writeFileSync(out, pulled.stdout);
const db = new Database(out, { readonly: true });
const tables = db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name);
console.log(`tables: ${tables.join(", ")}`);
if (tables.includes("product_photos")) {
  console.log(JSON.stringify(db.prepare("select product_id, profile_id, device_id, image_path, removed, source from product_photos").all(), null, 2));
}
if (tables.includes("device_state")) {
  console.log(JSON.stringify(db.prepare("select device_id, bound_profile_id from device_state").all(), null, 2));
}
db.close();
