import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const fixtureDir = "C:\\SylviaEateryAndroid\\admin\\fixtures";
const localDb = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c1\\sylvias_eatery-piattos.db";
mkdirSync(fixtureDir, { recursive: true });
mkdirSync(path.dirname(localDb), { recursive: true });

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
const piattos = db.prepare("select id, name from products where name = ?").get("Piattos Cheese 40g");
if (!piattos) throw new Error("Piattos is missing from the isolated phone catalog.");
const before = db.prepare("select image_path, removed, source from product_photos where product_id = ?").all(piattos.id);
if (before[0]?.image_path) {
  const image = spawnSync(adb, ["-s", serial, "exec-out", "run-as", pkg, "cat", `files/${before[0].image_path}`], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
  if ((image.status ?? 1) === 0 && image.stdout?.length) {
    writeFileSync(path.join(fixtureDir, "item61-c-piattos-test-photo.png"), image.stdout);
  }
}
db.prepare("delete from product_photos where product_id = ?").run(piattos.id);
db.close();
adbRun(["push", localDb, "/data/local/tmp/sylvias_eatery-piattos.db"]);
adbRun(["shell", "run-as", pkg, "cp", "/data/local/tmp/sylvias_eatery-piattos.db", "databases/sylvias_eaterySQLite.db"]);
adbRun(["shell", "run-as", pkg, "rm", "-f", "databases/sylvias_eaterySQLite.db-wal", "databases/sylvias_eaterySQLite.db-shm"], { allowFail: true });
adbRun(["shell", "rm", "-f", "/data/local/tmp/sylvias_eatery-piattos.db"], { allowFail: true });
console.log(JSON.stringify({ product: piattos.name, detachedPhotoRows: before.length, fixtureSaved: before.length > 0 }, null, 2));
