import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = process.env.SYLVIA_ITEM6_SHOT_DIR ?? "C:\\SylviaEateryAndroid\\admin\\screens-item6-remaining-rebuild";
const dbDir = "C:\\SylviaEateryAndroid\\admin\\sqlite-remaining";
mkdirSync(shotDir, { recursive: true });
mkdirSync(dbDir, { recursive: true });

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8" });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function restoreReverse() {
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
}

async function connect() {
  const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
  if (!pid) throw new Error("operational process is not running");
  adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
  adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
  await sleep(700);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  return { browser, page };
}

async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText ?? "");
}

async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(800);
}

function imeShown() {
  return /mInputShown=true/.test(adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout);
}

async function hideKeyboard() {
  if (!imeShown()) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}

async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`]);
  await sleep(2800);
  const connected = await connect();
  const start = Date.now();
  while (Date.now() - start < 25000) {
    const text = await bodyText(connected.page);
    if (/Good morning|Good afternoon|Good evening|Sign in|Enroll this phone/.test(text) && !/Opening this phone|Opening the shop/.test(text)) break;
    await sleep(500);
  }
  await sleep(800);
  return connected;
}

async function signIn(page, email, password) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await hideKeyboard();
  await page.getByRole("button", { name: "Sign in" }).click({ force: true });
  await sleep(4000);
  return bodyText(page);
}

async function signOutIfNeeded(page) {
  let text = await bodyText(page);
  if (/Sign in/.test(text) && /Email/.test(text)) return text;
  await clickNav(page, "More");
  await page.getByRole("button", { name: "Sign out" }).click();
  await sleep(1500);
  return bodyText(page);
}

function cloudQuantity(name) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-t", "-A", "-c", `select coalesce(b.quantity::text, 'null') from products p left join stock_balances b on b.product_id = p.id where p.name = '${name.replace(/'/g, "''")}' and p.status = 'active' limit 1;`],
    { encoding: "utf8" },
  );
  if ((result.status ?? 1) !== 0) throw new Error(result.stderr || "cloud quantity query failed");
  return result.stdout.trim();
}

function cloudReceiptCount(note) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-t", "-A", "-c", `select count(*) from stock_movements where note = '${note.replace(/'/g, "''")}';`],
    { encoding: "utf8" },
  );
  if ((result.status ?? 1) !== 0) throw new Error(result.stderr || "cloud movement query failed");
  return Number(result.stdout.trim());
}

function pullDatabase() {
  adbRun(["shell", "am", "force-stop", pkg]);
  for (const name of ["sylvias_eaterySQLite.db", "sylvias_eaterySQLite.db-wal", "sylvias_eaterySQLite.db-shm"]) {
    const dest = path.join(dbDir, name);
    if (existsSync(dest)) rmSync(dest);
    const pulled = adbRun(["exec-out", "run-as", pkg, "cat", `databases/${name}`], { encoding: "buffer", allowFail: true });
    if ((pulled.status ?? 1) === 0 && pulled.stdout?.length) writeFileSync(dest, pulled.stdout);
  }
  const dbPath = path.join(dbDir, "sylvias_eaterySQLite.db");
  if (!existsSync(dbPath)) throw new Error("operational database pull failed");
  return dbPath;
}

function pushDatabase(dbPath) {
  const pushed = spawnSync(adb, ["-s", serial, "push", dbPath, "/data/local/tmp/sylvias_eaterySQLite.db"], { encoding: "utf8" });
  if ((pushed.status ?? 1) !== 0) throw new Error(pushed.stderr || "database push failed");
  adbRun(["shell", "run-as", pkg, "cp", "/data/local/tmp/sylvias_eaterySQLite.db", "databases/sylvias_eaterySQLite.db"]);
  adbRun(["shell", "run-as", pkg, "rm", "-f", "databases/sylvias_eaterySQLite.db-wal", "databases/sylvias_eaterySQLite.db-shm"]);
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} — ${detail}`);
}

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");
process.on("exit", restoreReverse);
restoreReverse();

let { browser, page } = await launch();
await signOutIfNeeded(page);
let text = await signIn(page, "item6-admin@example.test", "wrong-password");
record("invalid-auth", /Sign-in failed/.test(text) && /Sign in/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));
await shot("invalid-auth");

text = await signIn(page, "item6-staff@example.test", password);
record("staff-refused", /Staff accounts cannot use this administrator phone/.test(text) && /Sign in/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));
await shot("staff-refused");

text = await signIn(page, "item6-admin@example.test", password);
const signedInStart = Date.now();
while (Date.now() - signedInStart < 15000 && !/Good morning|Good afternoon|Good evening/.test(text)) {
  await sleep(500);
  text = await bodyText(page);
}
record("admin-signin", /Good morning|Good afternoon|Good evening/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));

await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
const startingOnHand = Number((text.match(/On hand: (\d+)/) ?? [])[1] ?? NaN);
record("count-start", Number.isInteger(startingOnHand), `starting on hand ${startingOnHand}`);

adbRun(["reverse", "--remove", "tcp:54321"], { allowFail: true });
adbRun(["reverse", "--remove", "tcp:54329"], { allowFail: true });
({ browser, page } = await launch());
text = await bodyText(page);
if (/Sign in/.test(text) && /Email/.test(text)) text = await signIn(page, "item6-admin@example.test", password);
const offlineStart = Date.now();
while (Date.now() - offlineStart < 12000 && !/offline|Offline/.test(text)) {
  await sleep(500);
  text = await bodyText(page);
}
record("offline-count-open", /offline|Offline/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));
await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("option", { name: /Synthetic crackers/ }).click({ force: true }).catch(async () => {
  await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
});
await hideKeyboard();
await page.getByLabel("Counted quantity").fill(String(startingOnHand + 1));
await hideKeyboard();
await page.evaluate(() => document.querySelector("form")?.requestSubmit());
await page.getByRole("heading", { name: /Count this stock\?|Save this count\?/ }).waitFor({ timeout: 8000 });
await page.getByRole("dialog").getByRole("button", { name: /Count stock|Save count/ }).click({ force: true });
await sleep(1500);
text = await bodyText(page);
record("offline-count", /waiting to sync|reconnects|Pending|offline|saved/i.test(text), text.split("\n").filter(Boolean).slice(0, 10).join(" | "));
await shot("offline-count");

({ browser, page } = await launch());
text = await bodyText(page);
if (/Sign in/.test(text) && /Email/.test(text)) text = await signIn(page, "item6-admin@example.test", password);
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
record("offline-count-restart", text.includes(`On hand: ${startingOnHand + 1}`), text.includes(`On hand: ${startingOnHand + 1}`) ? "pending count preserved" : text.split("\n").filter(Boolean).slice(0, 12).join(" | "));
await shot("offline-count-restart");

restoreReverse();
({ browser, page } = await launch());
text = await bodyText(page);
if (/Sign in/.test(text) && /Email/.test(text)) text = await signIn(page, "item6-admin@example.test", password);
await sleep(2500);
await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => {});
await sleep(4000);
const countSyncStart = Date.now();
let afterCountCloud = cloudQuantity("Synthetic crackers");
while (Date.now() - countSyncStart < 12000 && afterCountCloud !== String(startingOnHand + 1)) {
  await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => {});
  await sleep(2000);
  afterCountCloud = cloudQuantity("Synthetic crackers");
}
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
record("offline-count-sync", text.includes(`On hand: ${startingOnHand + 1}`) && afterCountCloud === String(startingOnHand + 1), `local ${text.match(/On hand: \d+/)?.[0] ?? "missing"}; cloud ${afterCountCloud}`);
await shot("offline-count-synced");

const beforeLostQty = Number(cloudQuantity("Synthetic crackers"));
const lostNote = `Lost ack Item 6 receipt ${Date.now()}`;
await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock|Receive stock/ }).click();
await page.getByRole("heading", { name: /Add stock|Receive/ }).waitFor({ timeout: 8000 });
await sleep(400);
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
await page.getByLabel("Quantity to add").fill("1");
await page.getByLabel("Note").fill(lostNote);
await hideKeyboard();
await page.evaluate(() => document.querySelector("form")?.requestSubmit());
await page.getByRole("heading", { name: /Add this stock\?|Post this receipt\?/ }).waitFor({ timeout: 8000 });
await page.getByRole("dialog").getByRole("button", { name: /Add stock|Post receipt/ }).click({ force: true });
await sleep(1500);
await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => {});
await sleep(4000);
const afterApplyQty = Number(cloudQuantity("Synthetic crackers"));
const afterApplyMoves = cloudReceiptCount(lostNote);
record("lost-ack-applied", afterApplyQty === beforeLostQty + 1 && afterApplyMoves === 1, `cloud ${afterApplyQty}; movements ${afterApplyMoves}`);

const dbPath = pullDatabase();
const db = new Database(dbPath);
db.pragma("wal_checkpoint(TRUNCATE)");
const latest = db.prepare("select event_id, device_seq, status, event_type from outbox order by device_seq desc limit 1").get();
if (!latest || latest.event_type !== "stock_receipt") {
  db.close();
  throw new Error("lost-ack fixture did not find the synced receipt");
}
db.prepare("update outbox set status = 'pending' where event_id = ?").run(latest.event_id);
db.prepare("update device_state set last_applied_seq = ? where id = 1").run(Math.max(0, Number(latest.device_seq) - 1));
db.pragma("wal_checkpoint(TRUNCATE)");
db.close();
pushDatabase(dbPath);

({ browser, page } = await launch());
text = await bodyText(page);
if (/Sign in/.test(text) && /Email/.test(text)) text = await signIn(page, "item6-admin@example.test", password);
await sleep(2500);
await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => {});
await sleep(4000);
text = await bodyText(page);
const afterRetryQty = Number(cloudQuantity("Synthetic crackers"));
const afterRetryMoves = cloudReceiptCount(lostNote);
record("lost-ack-retry", afterRetryQty === afterApplyQty && afterRetryMoves === 1 && !/Synchronization was refused/.test(text), `cloud ${afterRetryQty}; movements ${afterRetryMoves}; ${text.split("\n").filter(Boolean).slice(0, 4).join(" | ")}`);
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
record("lost-ack-local", text.includes(`On hand: ${afterApplyQty}`), text.match(/On hand: \d+/)?.[0] ?? text.split("\n").filter(Boolean).slice(0, 10).join(" | "));
await shot("lost-ack-retry");

try {
  await browser.close();
} finally {
  restoreReverse();
}
const failed = results.filter((row) => !row.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exit(1);
