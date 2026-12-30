import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-d";
mkdirSync(shotDir, { recursive: true });
const results = [];
const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}
async function connect() {
  const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
  if (!pid) throw new Error("operational process is not running");
  adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
  adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
  await sleep(700);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
  return { browser, page: browser.contexts()[0].pages()[0] };
}
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}
async function bodyText(page) { return page.evaluate(() => document.body?.innerText ?? ""); }
async function hideKeyboard() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout ?? "";
  if (!/mInputShown=true/.test(dump)) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}
async function waitForReady(page) {
  const start = Date.now();
  let text = "";
  while (Date.now() - start < 25000) {
    text = await bodyText(page);
    if (/Good morning|Good afternoon|Good evening|Sign in/.test(text) && !/Opening the shop|Opening this phone|Loading shop records|Loading the administrator session/.test(text)) return text;
    await sleep(400);
  }
  return text;
}
async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
  await sleep(2500);
  const connected = await connect();
  await waitForReady(connected.page);
  return connected;
}
async function signOutIfNeeded(page) {
  const text = await bodyText(page);
  if (/Good morning|Good afternoon|Good evening/.test(text)) {
    await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "More", exact: true }).click();
    await sleep(700);
    await page.getByRole("button", { name: "Sign out" }).click();
    await sleep(1500);
  }
}
async function signIn(page, email) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await hideKeyboard();
  await page.getByRole("button", { name: "Sign in" }).click({ force: true });
  await sleep(4000);
  return bodyText(page);
}

adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });

let { browser, page } = await launch();
await signOutIfNeeded(page);
let text = await bodyText(page);
if (!(/Sign in/.test(text) && /Email/.test(text))) {
  record("sign-out", false, text.slice(0, 160).replace(/\s+/g, " "));
} else {
  record("sign-out", !/Kopiko Black 30g|Lucky Me/.test(text), "signed-out phone hid the catalog");
}

text = await signIn(page, "item61-admin2@example.test");
await shot("second-admin-refused");
record(
  "second-admin-refused",
  /This phone is enrolled for a different administrator/.test(text) && /Sign in/.test(text) && !/Lucky Me Pancit Canton Original/.test(text),
  text.split("\n").filter(Boolean).slice(0, 8).join(" | "),
);

text = await signIn(page, "item6-admin@example.test");
const start = Date.now();
while (Date.now() - start < 15000 && !/Good morning|Good afternoon|Good evening/.test(text)) {
  await sleep(500);
  text = await bodyText(page);
}
record("bound-admin-restored", /Good morning|Good afternoon|Good evening/.test(text) && /Sylvia/.test(text), text.split("\n").filter(Boolean).slice(0, 8).join(" | "));

writeFileSync(path.join(shotDir, "isolation-results.json"), JSON.stringify({ results, failed: results.filter((row) => !row.ok).length }, null, 2));
const failed = results.filter((row) => !row.ok).length;
console.log(`failed=${failed} total=${results.length}`);
await browser.close().catch(() => undefined);
if (failed) process.exit(1);
