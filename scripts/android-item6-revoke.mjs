import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const pkg = "ph.sylvias.eatery";
const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
const shotDir = process.env.SYLVIA_ITEM6_SHOT_DIR ?? "C:\\SylviaEateryAndroid\\admin\\screens-item6-revoke";
const dbDir = "C:\\SylviaEateryAndroid\\admin\\sqlite-revoke";
mkdirSync(shotDir, { recursive: true });
mkdirSync(dbDir, { recursive: true });
if (!password) throw new Error("synthetic password missing");

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8" });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function imeShown() {
  return /mInputShown=true/.test(adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout);
}

async function hideKeyboard() {
  if (!imeShown()) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(800);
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

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText ?? "");
}

async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}

async function launch() {
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`]);
  await sleep(2800);
  const connected = await connect();
  const start = Date.now();
  while (Date.now() - start < 25000) {
    const text = await bodyText(connected.page);
    if (/Good morning|Good afternoon|Good evening|Sign in|Enroll this phone|Waiting for administrator|not allowed/.test(text) && !/Opening this phone|Opening the shop/.test(text)) break;
    await sleep(500);
  }
  await sleep(800);
  return connected;
}

async function signIn(page) {
  let text = await bodyText(page);
  if (/Sign in/.test(text) && /Email/.test(text)) {
    await page.getByLabel("Email").fill("item6-admin@example.test");
    await page.getByLabel("Password").fill(password);
    await hideKeyboard();
    await page.getByRole("button", { name: "Sign in" }).click({ force: true });
    await sleep(4000);
    text = await bodyText(page);
  }
  return text;
}

function pullDatabase() {
  const dest = path.join(dbDir, "sylvias_eaterySQLite.db");
  const pulled = adbRun(["exec-out", "run-as", pkg, "cat", "databases/sylvias_eaterySQLite.db"], { encoding: "buffer" });
  writeFileSync(dest, pulled.stdout);
  return dest;
}

function localCrackers() {
  const db = new Database(pullDatabase(), { readonly: true });
  const row = db.prepare("select p.name, b.quantity from products p left join stock_balances b on b.product_id = p.id where p.name = ?").get("Synthetic crackers");
  db.close();
  return row;
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} — ${detail}`);
}

let { browser, page } = await launch();
let text = await signIn(page);
record("revoke-start", /Good morning|Good afternoon|Good evening/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));
await shot("revoke-before");
const beforeLocal = localCrackers();

const hosted = await chromium.launch();
const hostedPage = await hosted.newPage({ viewport: { width: 1280, height: 800 } });
try {
  await hostedPage.goto("http://127.0.0.1:4173/login/");
  await hostedPage.getByLabel("Email").fill("item6-admin@example.test");
  await hostedPage.getByLabel("Password").fill(password);
  await hostedPage.getByRole("button", { name: "Sign in" }).click();
  await hostedPage.getByRole("heading", { name: "Shop day" }).waitFor({ timeout: 20000 });
  await hostedPage.goto("http://127.0.0.1:4173/devices/");
  await hostedPage.getByRole("heading", { name: "Devices", exact: true }).waitFor({ timeout: 15000 });
  const activeCard = hostedPage.locator("div.grid.gap-2.border-t.pt-3").filter({ has: hostedPage.getByText("Administrator phone") }).filter({ has: hostedPage.getByRole("button", { name: "Revoke" }) });
  await activeCard.getByRole("button", { name: "Revoke" }).click();
  await hostedPage.getByRole("button", { name: "Revoke device" }).click();
  await hostedPage.getByText(/is revoked\. A disconnected phone learns this only after it next reaches the server\./).waitFor({ timeout: 15000 });
  record("hosted-revoke", true, "hosted administrator revoked the operational phone");
} catch (error) {
  record("hosted-revoke", false, error instanceof Error ? error.message.split("\n")[0] : "revoke failed");
} finally {
  await hosted.close();
}

({ browser, page } = await launch());
text = await signIn(page);
const revokeStart = Date.now();
while (Date.now() - revokeStart < 15000 && !/not allowed|Enroll this phone|Pending local work|reconnect/.test(text)) {
  await sleep(500);
  text = await bodyText(page);
}
record("phone-revoked", /not allowed|Enroll this phone|Pending local work is kept/.test(text) && !/Good morning|Good afternoon|Good evening/.test(text), text.split("\n").filter(Boolean).slice(0, 12).join(" | "));
await shot("revoke-after");
const afterLocal = localCrackers();
record("local-kept", Boolean(afterLocal) && afterLocal.quantity === beforeLocal?.quantity, `local crackers ${afterLocal?.quantity ?? "missing"}`);

const failed = results.filter((row) => !row.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
await browser.close();
if (failed.length) process.exit(1);
