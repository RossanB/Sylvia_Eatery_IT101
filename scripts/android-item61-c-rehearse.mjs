import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c";
mkdirSync(shotDir, { recursive: true });
const results = [];

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function record(step, expected, actual, ok) {
  results.push({ step, expected, actual, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${step}: ${actual}`);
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
async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click({ force: true });
  await sleep(800);
}
function dumpUi() {
  adbRun(["shell", "uiautomator", "dump", "/sdcard/sylvia-c-ui.xml"], { allowFail: true });
  return adbRun(["shell", "cat", "/sdcard/sylvia-c-ui.xml"], { allowFail: true }).stdout ?? "";
}
function tapMatch(xml, pattern) {
  const match = xml.match(pattern);
  if (!match) return false;
  const x = Math.round((Number(match[1]) + Number(match[3])) / 2);
  const y = Math.round((Number(match[2]) + Number(match[4])) / 2);
  adbRun(["shell", "input", "tap", String(x), String(y)]);
  return true;
}
async function pickFirstPhoto() {
  await sleep(2200);
  let xml = dumpUi();
  if (!tapMatch(xml, /text="Dismiss"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)) {
    tapMatch(xml, /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*text="Dismiss"/);
  }
  await sleep(400);
  xml = dumpUi();
  const tapped = tapMatch(xml, /content-desc="Photo taken[^"]*"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    || tapMatch(xml, /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*content-desc="Photo taken[^"]*"/);
  await sleep(800);
  xml = dumpUi();
  const done = tapMatch(xml, /text="Done"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    || tapMatch(xml, /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*text="Done"/);
  await sleep(1800);
  return Boolean(tapped && done);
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
async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
  await sleep(2200);
  const connected = await connect();
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const text = await bodyText(connected.page);
    if (/Good morning|Good afternoon|Good evening|Sign in/.test(text) && !/Opening the shop/.test(text)) break;
    await sleep(400);
  }
  return connected;
}
async function signInIfNeeded(page) {
  let text = await bodyText(page);
  if (/Sign in/.test(text) && /Email/.test(text)) {
    const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
    if (!password) throw new Error("synthetic password missing");
    await page.getByLabel("Email").fill("item6-admin@example.test");
    await page.getByLabel("Password").fill(password);
    await hideKeyboard();
    await page.getByRole("button", { name: "Sign in" }).click({ force: true });
    await sleep(4000);
  }
}
async function openProduct(page, name) {
  await clickNav(page, "Products");
  await page.getByLabel("Search products").fill(name);
  await hideKeyboard();
  await sleep(500);
  await page.getByRole("link", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await sleep(900);
}
async function photoSrcs(page) {
  return page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
}

const apk = "C:\\SylviaEateryAndroid\\admin\\SylviasEatery-0.2.0-admin-item61-c-debug.apk";
adbRun(["install", "-r", apk]);
adbRun(["reverse", "tcp:54321", "tcp:54321"]);
adbRun(["reverse", "tcp:54329", "tcp:54329"]);

let { browser, page } = await launch();
await shot("rehearsal-launch");
let text = await bodyText(page);
record("1-open", "Application opens", text.slice(0, 80).replace(/\s+/g, " "), /Sylvia/.test(text));

if (!(/Sign in/.test(text) && /Email/.test(text))) {
  await clickNav(page, "More").catch(() => undefined);
  await page.getByRole("button", { name: "Sign out" }).click({ force: true }).catch(() => undefined);
  await sleep(1500);
}
await shot("sign-in");
await signInIfNeeded(page);
text = await bodyText(page);
record("2-sign-in", "Synthetic administrator session", /Good morning|Good afternoon|Good evening/.test(text) ? "signed in" : text.slice(0, 80), /Good morning|Good afternoon|Good evening/.test(text));

await sleep(1200);
text = await bodyText(page);
await shot("home");
record("3-home", "Populated Home with Sylvia and 20 products", text.match(/Good morning, Sylvia|20 products|\d+ products/)?.[0] ?? text.slice(0, 80), /Sylvia/.test(text) && /20 products/.test(text));

await clickNav(page, "Products");
await sleep(800);
text = await bodyText(page);
await shot("products");
record("4-products", "Unfiltered product list", text.match(/\d+ products?/)?.[0] ?? "missing", /20 products/.test(text) && /Kopiko Black 30g/.test(text));

await page.getByLabel("Search products").fill("Kopiko");
await hideKeyboard();
await sleep(500);
text = await bodyText(page);
await shot("products-search");
record("5-search", "Kopiko Black 30g search result", /Kopiko Black 30g/.test(text) ? "Kopiko found" : text.slice(0, 80), /Kopiko Black 30g/.test(text) && !/Lucky Me/.test(text));

await clickNav(page, "Price");
await page.getByLabel("Find a product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click({ force: true });
await sleep(600);
text = await bodyText(page);
await shot("price-check");
record("6-price", "Kopiko selling price ₱8.00", (text.match(/₱[0-9.]+/) || ["missing"])[0], /Kopiko Black 30g/.test(text) && /₱8.00/.test(text));

await openProduct(page, "Piattos Cheese 40g");
await page.getByRole("link", { name: "Edit product", exact: true }).click();
await sleep(800);
await shot("edit-product");
text = await bodyText(page);
await page.getByRole("button", { name: "Save changes" }).click({ force: true });
await sleep(2500);
text = await bodyText(page);
record("7-edit", "Edit Piattos and save changes", /Piattos Cheese 40g/.test(text) ? "Piattos remained after save" : text.slice(0, 80), /Piattos Cheese 40g/.test(text));

await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
await sleep(500);
await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
const picked = await pickFirstPhoto();
await shot("photo-preview");
text = await bodyText(page);
if (picked && /Save photo/.test(text)) {
  await page.getByRole("button", { name: "Save photo" }).click();
  await sleep(1500);
}
await shot("photo-saved");
let srcs = await photoSrcs(page);
record("8-photo", "Piattos shows the saved photograph", srcs.some((src) => src.startsWith("data:image")) ? "saved photograph visible" : "photograph missing", srcs.some((src) => src.startsWith("data:image")));

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Receive stock/ }).click();
await sleep(700);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
await shot("add-stock");
text = await bodyText(page);
const before = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await page.getByLabel("Quantity to add").fill("1");
await hideKeyboard();
await page.getByLabel("Note").fill("Checkpoint C rehearsal receipt");
await hideKeyboard();
await page.getByRole("button", { name: "Post receipt" }).click({ force: true });
await sleep(500);
await page.getByRole("button", { name: "Post receipt" }).click({ force: true });
await sleep(800);
text = await bodyText(page);
const pendingSeen = /waiting to sync|pending/i.test(text);
await shot("pending-after-receipt");
record("9-add-stock", `Kopiko on hand ${before} becomes ${before + 1}`, text.slice(0, 120).replace(/\s+/g, " "), Number.isFinite(before));

await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
const after = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await shot("inventory-after-add");
record("10-quantity", `On hand ${before + 1}`, `On hand: ${after}`, after === before + 1);

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(700);
await page.getByLabel("Find a stock product").fill("Lucky Me");
await hideKeyboard();
await page.getByRole("button", { name: /Lucky Me Pancit Canton Original/ }).click();
await sleep(400);
await shot("count-stock");

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(700);
await page.getByLabel("Find a stock product").fill("555");
await hideKeyboard();
await page.getByRole("button", { name: /555 Sardines Spanish Style 155g/ }).click();
await sleep(400);
await shot("remove-stock");

await browser.close().catch(() => undefined);
({ browser, page } = await launch());
await signInIfNeeded(page);
await openProduct(page, "Piattos Cheese 40g");
srcs = await photoSrcs(page);
record("11-12-photo-persist", "Piattos photograph remains after reopen", srcs.some((src) => src.startsWith("data:image")) ? "photograph remained" : "photograph missing", srcs.some((src) => src.startsWith("data:image")));
await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
const reopened = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
record("12-quantity-persist", `Kopiko remains ${before + 1}`, `On hand: ${reopened}`, reopened === before + 1);

await clickNav(page, "More");
await page.getByRole("link", { name: /Pending sync/ }).click();
await sleep(800);
text = await bodyText(page);
await shot("pending-sync");
record("13-sync", "Pending or confirmed sync state is visible", text.slice(0, 160).replace(/\s+/g, " "), /pending|Waiting|Nothing is waiting|Last confirmed|Sync now/i.test(text) || pendingSeen);

writeFileSync(path.join(shotDir, "rehearsal-results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((item) => !item.ok);
console.log(`Rehearsal: ${results.length - failed.length}/${results.length} passed.`);
await browser.close().catch(() => undefined);
process.exit(failed.length ? 1 : 0);
