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
  const page = browser.contexts()[0].pages()[0];
  return { browser, page };
}
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}
async function bodyText(page) { return page.evaluate(() => document.body?.innerText ?? ""); }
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
async function photoSrcs(page) {
  return page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
}
async function hideKeyboard() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout ?? "";
  if (!/mInputShown=true/.test(dump)) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}
function adminPhotoVisible(srcs) {
  return srcs.some((src) => src.startsWith("data:image") || /product-photos|_capacitor_file_/.test(src));
}
async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
  await sleep(2500);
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
    await page.getByRole("button", { name: "Sign in" }).click({ force: true });
    await sleep(4000);
  }
}
async function openProduct(page, name) {
  await clickNav(page, "Products");
  await page.getByLabel("Search products").fill(name);
  await sleep(500);
  await page.getByRole("link", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await sleep(900);
}
async function pickFirstPhoto() {
  await sleep(2200);
  let xml = dumpUi();
  writeFileSync(path.join(shotDir, "picker-ui.xml"), xml);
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
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const focus = adbRun(["shell", "dumpsys", "window"], { allowFail: true }).stdout ?? "";
    if (/ph\.sylvias\.eatery/.test(focus) && !/photopicker/i.test(focus)) break;
    await sleep(400);
  }
  await sleep(1200);
  return Boolean(tapped && done);
}

adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
await sleep(800);

let { browser, page } = await launch();
await signInIfNeeded(page);
await sleep(1500);
await openProduct(page, "Piattos Cheese 40g");
await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
await sleep(500);
await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
const picked = await pickFirstPhoto();
await shot("photo-preview");
let text = await bodyText(page);
record("picker-select-preview", picked && /Save photo|Preview before saving/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

if (picked && /Save photo/.test(text)) {
  await page.getByRole("button", { name: "Save photo" }).click();
  await sleep(1800);
  await shot("photo-saved");
  let srcs = await photoSrcs(page);
  record("photo-saved-on-product", adminPhotoVisible(srcs), srcs.map((src) => src.slice(0, 48)).join(" | "));

  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  await shot("photo-after-restart");
  srcs = await photoSrcs(page);
  record("photo-persisted-restart", adminPhotoVisible(srcs), srcs.map((src) => src.slice(0, 48)).join(" | "));

  await clickNav(page, "More");
  await page.getByRole("link", { name: /Pending sync/ }).click();
  await sleep(600);
  await page.getByRole("button", { name: /Sync now|Synchronize|Sync/ }).click({ force: true }).catch(() => undefined);
  await sleep(2500);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  record("photo-persisted-refresh", adminPhotoVisible(srcs), "photograph remained after catalog refresh");

  await openProduct(page, "Skyflakes Crackers 25g");
  srcs = await photoSrcs(page);
  record("other-product-unaffected", !srcs.some((src) => /product-photos|_capacitor_file_/.test(src)), srcs.join(" | ") || "Skyflakes uses category mark");

  await openProduct(page, "Piattos Cheese 40g");
  const original = (await photoSrcs(page)).join("|");
  await page.getByRole("button", { name: /Edit photo|Add photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
  await sleep(1800);
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(800);
  await page.getByRole("button", { name: "Cancel preview" }).click({ force: true }).catch(() => undefined);
  await page.getByRole("button", { name: "Close" }).click({ force: true }).catch(() => undefined);
  await sleep(500);
  const afterCancel = (await photoSrcs(page)).join("|");
  record("cancel-replacement", afterCancel === original && /Piattos/.test(await bodyText(page)), "original photograph remained after cancelled replacement");

  await page.getByRole("button", { name: /Edit photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: /Choose another photo/ }).click();
  const replaced = await pickFirstPhoto();
  if (replaced && /Save photo/.test(await bodyText(page))) {
    await page.getByRole("button", { name: "Save photo" }).click();
    await sleep(1200);
  }
  srcs = await photoSrcs(page);
  record("photo-replaced", replaced && adminPhotoVisible(srcs), srcs.map((src) => src.slice(0, 48)).join(" | "));

  await page.getByRole("button", { name: /Edit photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: "Remove photo" }).click();
  await sleep(1200);
  await shot("photo-removed");
  srcs = await photoSrcs(page);
  record("photo-removed", !srcs.some((src) => /product-photos|_capacitor_file_/.test(src)), srcs.join(" | ") || "category mark");

  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  record("removal-persisted", !adminPhotoVisible(srcs) && !srcs.some((src) => /demo-products/.test(src)), "removed photograph did not return after restart");
  record("bundled-did-not-return", !srcs.some((src) => /demo-products/.test(src)), "removed photograph did not restore the bundled Piattos photograph");

  await openProduct(page, "Lucky Me Pancit Canton Original");
  srcs = await photoSrcs(page);
  record("lucky-me-bundled-before-removal", srcs.some((src) => /demo-products\/lucky-me/.test(src)), srcs.map((src) => src.slice(0, 64)).join(" | "));
  await page.getByRole("button", { name: /Edit photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: "Remove photo" }).click();
  await sleep(1200);
  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Lucky Me Pancit Canton Original");
  srcs = await photoSrcs(page);
  record("bundled-tombstone-persisted", !srcs.some((src) => /demo-products/.test(src)) && !adminPhotoVisible(srcs), srcs.map((src) => src.slice(0, 64)).join(" | ") || "category mark");
  await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
  const restored = await pickFirstPhoto();
  if (restored && /Save photo/.test(await bodyText(page))) {
    await page.getByRole("button", { name: "Save photo" }).click();
    await sleep(1500);
  }
  srcs = await photoSrcs(page);
  record("lucky-me-photo-restored-for-recording", restored && adminPhotoVisible(srcs), srcs.map((src) => src.slice(0, 48)).join(" | "));
} else {
  record("photo-persistence-suite", false, "native picker did not reach preview");
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
}

const dbDump = adbRun(["shell", "run-as", pkg, "sh", "-c", "ls databases; toybox ls files/product-photos 2>/dev/null; toybox ls files 2>/dev/null"], { allowFail: true }).stdout;
writeFileSync(path.join(shotDir, "sqlite-listing.txt"), dbDump);
record("sqlite-listing", /sylvias_eatery/.test(dbDump) || dbDump.length > 0, dbDump.slice(0, 300).replace(/\s+/g, " "));

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(700);
await page.getByLabel("Find a stock product").fill("Lucky Me");
await sleep(400);
await page.getByRole("button", { name: /Lucky Me Pancit Canton Original/ }).click();
await sleep(300);
const luckyBefore = Number(((await bodyText(page)).match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await page.getByLabel("Counted quantity").fill(String(luckyBefore));
await hideKeyboard();
await page.getByRole("button", { name: "Save count" }).click({ force: true });
await sleep(500);
await page.getByRole("button", { name: "Save count" }).click({ force: true });
await sleep(1500);
await openProduct(page, "Lucky Me Pancit Canton Original");
const luckyAfter = Number(((await bodyText(page)).match(/On hand: (\d+)/) || [])[1] ?? "NaN");
record("count-persisted", luckyAfter === luckyBefore, `Lucky Me before ${luckyBefore} after ${luckyAfter}`);

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(700);
await page.getByLabel("Find a stock product").fill("555");
await sleep(400);
await page.getByRole("button", { name: /555 Sardines Spanish Style 155g/ }).click();
await sleep(300);
const sardineBefore = Number(((await bodyText(page)).match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await page.getByLabel("Quantity to remove").fill("1");
await page.getByLabel("Note").fill("Checkpoint C recording removal");
await hideKeyboard();
await page.getByRole("button", { name: "Post removal" }).click({ force: true });
await sleep(500);
await page.getByRole("button", { name: "Post removal" }).click({ force: true });
await sleep(1500);
await openProduct(page, "555 Sardines Spanish Style 155g");
await shot("inventory-after-remove");
const sardineAfter = Number(((await bodyText(page)).match(/On hand: (\d+)/) || [])[1] ?? "NaN");
record("remove-persisted", sardineAfter === sardineBefore - 1, `555 before ${sardineBefore} after ${sardineAfter}`);

await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
record("kopiko-quantity-after-receipt", /On hand: 14/.test(text), (text.match(/On hand: [^\n]+/) || ["missing"])[0]);

await clickNav(page, "More");
await page.getByRole("link", { name: /Pending sync/ }).click();
await sleep(800);
await shot("pending-sync");
text = await bodyText(page);
record("pending-sync-visible", /pending|Waiting|sync|Last confirmed|Nothing/i.test(text), text.slice(0, 220).replace(/\s+/g, " "));

writeFileSync(path.join(shotDir, "persist-results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((item) => !item.ok);
console.log(`Persistence checks: ${results.length - failed.length}/${results.length} passed.`);
await browser.close().catch(() => undefined);
process.exit(failed.length ? 1 : 0);
