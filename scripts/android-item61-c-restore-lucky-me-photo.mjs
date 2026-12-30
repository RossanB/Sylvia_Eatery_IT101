import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const localDb = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c\\sylvias_eatery-restore.db";

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

adbRun(["shell", "am", "force-stop", pkg]);
const pulled = spawnSync(adb, ["-s", serial, "exec-out", "run-as", pkg, "cat", "databases/sylvias_eaterySQLite.db"], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
if ((pulled.status ?? 1) !== 0) throw new Error("Could not read the isolated emulator database.");
writeFileSync(localDb, pulled.stdout);
const db = new Database(localDb);
const lucky = db.prepare("select id, name from products where name = ?").get("Lucky Me Pancit Canton Original");
if (!lucky) throw new Error("Lucky Me is missing from the isolated phone catalog.");
const before = db.prepare("select product_id, image_path, removed from product_photos where product_id = ?").all(lucky.id);
db.prepare("delete from product_photos where product_id = ?").run(lucky.id);
db.close();
adbRun(["push", localDb, "/data/local/tmp/sylvias_eatery-restore.db"]);
adbRun(["shell", "run-as", pkg, "cp", "/data/local/tmp/sylvias_eatery-restore.db", "databases/sylvias_eaterySQLite.db"]);
adbRun(["shell", "run-as", pkg, "rm", "-f", "databases/sylvias_eaterySQLite.db-wal", "databases/sylvias_eaterySQLite.db-shm"], { allowFail: true });
adbRun(["shell", "rm", "-f", "/data/local/tmp/sylvias_eatery-restore.db"], { allowFail: true });
console.log(JSON.stringify({ luckyMeId: lucky.id, removedPhotoRows: before }, null, 2));
