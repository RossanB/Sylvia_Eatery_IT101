import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-d";
const localDb = path.join(shotDir, "sylvias_eatery-d-photos.db");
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
  return { browser, page: browser.contexts()[0].pages()[0] };
}
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}
async function bodyText(page) { return page.evaluate(() => document.body?.innerText ?? ""); }
async function waitForText(page, pattern, timeout = 20000) {
  const start = Date.now();
  let text = "";
  while (Date.now() - start < timeout) {
    text = await bodyText(page);
    if (pattern.test(text) && !/Opening the shop|Opening this phone|Loading shop records/.test(text.split("\n")[0] ?? "")) return text;
    await sleep(400);
  }
  return text;
}
async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click({ force: true });
  await sleep(800);
}
async function hideKeyboard() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout ?? "";
  if (!/mInputShown=true/.test(dump)) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}
function dumpUi() {
  adbRun(["shell", "uiautomator", "dump", "/sdcard/sylvia-d-ui.xml"], { allowFail: true });
  return adbRun(["shell", "cat", "/sdcard/sylvia-d-ui.xml"], { allowFail: true }).stdout ?? "";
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
  return page.evaluate(() => [...document.querySelectorAll("img")].map((img) => ({
    src: img.getAttribute("src") || "",
    w: img.naturalWidth,
  })));
}
function adminPhotoVisible(srcs) {
  return srcs.some((img) => img.w > 0 && (img.src.startsWith("data:image") || /product-photos|_capacitor_file_/.test(img.src)));
}
function bundledVisible(srcs, file) {
  return srcs.some((img) => img.src.includes(file));
}
async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
  await sleep(2500);
  const connected = await connect();
  await waitForText(connected.page, /Good morning|Good afternoon|Good evening|Sign in/, 25000);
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
  await sleep(400);
  await page.getByRole("link", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await sleep(1000);
  await waitForText(page, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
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
function pullDb() {
  adbRun(["shell", "am", "force-stop", pkg], { allowFail: true });
  const pulled = spawnSync(adb, ["-s", serial, "exec-out", "run-as", pkg, "cat", "databases/sylvias_eaterySQLite.db"], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
  if ((pulled.status ?? 1) !== 0) throw new Error("Could not read the isolated emulator database.");
  writeFileSync(localDb, pulled.stdout);
  return new Database(localDb, { readonly: true });
}
function productId(name) {
  const db = pullDb();
  const row = db.prepare("select id from products where name = ?").get(name);
  db.close();
  if (!row?.id) throw new Error(`${name} is missing from the isolated phone catalog.`);
  return row.id;
}
function photoRow(id) {
  const db = pullDb();
  const row = db.prepare("select product_id, profile_id, device_id, image_path, removed, source from product_photos where product_id = ?").get(id);
  db.close();
  return row ?? null;
}
function pullPrivate(rel) {
  const pulled = spawnSync(adb, ["-s", serial, "exec-out", "run-as", pkg, "cat", rel], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
  if ((pulled.status ?? 1) !== 0) throw new Error(`Could not read ${rel}`);
  return pulled.stdout;
}
function pushPrivate(rel, bytes) {
  const local = path.join(shotDir, "private-photo.bin");
  writeFileSync(local, bytes);
  adbRun(["push", local, "/data/local/tmp/sylvia-d-photo.bin"]);
  adbRun(["shell", "run-as", pkg, "cp", "/data/local/tmp/sylvia-d-photo.bin", rel]);
  adbRun(["shell", "rm", "-f", "/data/local/tmp/sylvia-d-photo.bin"], { allowFail: true });
}
async function savePickedPhoto(page) {
  await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
  await sleep(500);
  await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
  const picked = await pickFirstPhoto();
  const text = await bodyText(page);
  if (picked && /Save photo/.test(text)) {
    await page.getByRole("button", { name: "Save photo" }).click();
    await sleep(1800);
  }
  return { picked, text: await bodyText(page) };
}
async function refreshCatalog(page) {
  await clickNav(page, "More");
  await page.getByRole("link", { name: /Pending sync/ }).click();
  await sleep(600);
  await page.getByRole("button", { name: /Sync now|Synchronize|Sync/ }).click({ force: true }).catch(() => undefined);
  await sleep(2500);
}

const photoPng = path.join(shotDir, "sylvia-d-photo.png");
spawnSync("python", ["-c", `
from PIL import Image, ImageDraw
im = Image.new("RGBA", (480, 480), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle((40, 40, 440, 440), 36, fill=(168, 77, 43, 255))
d.rectangle((120, 150, 360, 330), fill=(250, 246, 239, 255))
im.save(r"${photoPng.replace(/\\/g, "\\\\")}")
`], { encoding: "utf8" });
adbRun(["push", photoPng, "/sdcard/Download/sylvia-d-photo.png"]);
adbRun(["push", photoPng, "/sdcard/Pictures/sylvia-d-photo.png"], { allowFail: true });
adbRun(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Pictures/sylvia-d-photo.png"], { allowFail: true });

const pkgDump = adbRun(["shell", "dumpsys", "package", pkg]).stdout;
record("upgrade-identity", /versionName=0.2.1-admin/.test(pkgDump) && /versionCode=4/.test(pkgDump) && /firstInstallTime=2026-12-26 03:52:42/.test(pkgDump), "versionCode 4 kept the original install time");

const piattosIdBefore = productId("Piattos Cheese 40g");
let { browser, page } = await launch();
await signInIfNeeded(page);
await openProduct(page, "Piattos Cheese 40g");
const bundledBefore = await photoSrcs(page);
record("bundled-before-admin", bundledVisible(bundledBefore, "piattos-cheese-40g"), bundledBefore.map((img) => img.src).join(" | ") || "no image");

await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
await sleep(500);
await shot("photo-sheet");
await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
const picked = await pickFirstPhoto();
await shot("photo-preview");
let text = await bodyText(page);
record("native-picker-preview", picked && /Save photo|Preview before saving/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

if (!(picked && /Save photo/.test(text))) {
  record("photo-lifecycle", false, "native picker did not reach preview");
} else {
  await page.getByRole("button", { name: "Save photo" }).click();
  await sleep(1800);
  await shot("photo-saved");
  let srcs = await photoSrcs(page);
  record("photo-saved", adminPhotoVisible(srcs) && !bundledVisible(srcs, "piattos-cheese-40g"), srcs.map((img) => img.src.slice(0, 64)).join(" | "));
  record("admin-priority", adminPhotoVisible(srcs) && !bundledVisible(srcs, "piattos-cheese-40g"), "administrator photograph replaced the bundled Piattos photograph");

  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  await shot("photo-after-restart");
  srcs = await photoSrcs(page);
  record("photo-persisted-restart", adminPhotoVisible(srcs), srcs.map((img) => img.src.slice(0, 64)).join(" | "));

  await refreshCatalog(page);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  record("photo-persisted-refresh", adminPhotoVisible(srcs), "photograph remained after catalog refresh");
  await browser.close().catch(() => undefined);
  const piattosIdAfter = productId("Piattos Cheese 40g");
  record("stable-product-identity", piattosIdAfter === piattosIdBefore, `Piattos id ${piattosIdBefore} after refresh ${piattosIdAfter}`);

  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Skyflakes Crackers 25g");
  srcs = await photoSrcs(page);
  record("other-product-unaffected", !adminPhotoVisible(srcs), srcs.map((img) => img.src).join(" | ") || "Skyflakes uses category mark");

  await openProduct(page, "Piattos Cheese 40g");
  const original = JSON.stringify(await photoSrcs(page));
  await page.getByRole("button", { name: /Edit photo|Add photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
  await sleep(1800);
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(800);
  await page.getByRole("button", { name: "Cancel preview" }).click({ force: true }).catch(() => undefined);
  await page.getByRole("button", { name: "Close" }).click({ force: true }).catch(() => undefined);
  await sleep(500);
  const afterCancel = JSON.stringify(await photoSrcs(page));
  record("cancel-replacement", afterCancel === original && /Piattos/.test(await bodyText(page)), "original photograph remained after cancelled replacement");

  const replaced = await savePickedPhoto(page);
  srcs = await photoSrcs(page);
  record("photo-replaced", replaced.picked && adminPhotoVisible(srcs), srcs.map((img) => img.src.slice(0, 64)).join(" | "));

  await browser.close().catch(() => undefined);
  const savedRow = photoRow(piattosIdBefore);
  record("admin-photo-row", Boolean(savedRow && savedRow.removed === 0 && savedRow.source === "administrator"), JSON.stringify(savedRow));
  ({ browser, page } = await launch());
  await signInIfNeeded(page);

  adbRun(["shell", "svc", "wifi", "disable"], { allowFail: true });
  adbRun(["shell", "svc", "data", "disable"], { allowFail: true });
  await sleep(1000);
  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  await shot("photo-offline-admin");
  record("offline-admin-photo", adminPhotoVisible(srcs), srcs.map((img) => img.src.slice(0, 64)).join(" | "));
  adbRun(["shell", "svc", "wifi", "enable"], { allowFail: true });
  adbRun(["shell", "svc", "data", "enable"], { allowFail: true });
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });

  const imagePath = savedRow?.image_path;
  if (imagePath) {
    const originalBytes = pullPrivate(`files/${imagePath}`);
    adbRun(["shell", "am", "force-stop", pkg]);
    pushPrivate(`files/${imagePath}`, Buffer.from("not-an-image"));
    ({ browser, page } = await launch());
    await signInIfNeeded(page);
    await openProduct(page, "Piattos Cheese 40g");
    await sleep(800);
    srcs = await photoSrcs(page);
    await shot("photo-corrupt");
    record("corrupt-photo-fallback", !adminPhotoVisible(srcs), srcs.map((img) => `${img.src.slice(0, 40)}:${img.w}`).join(" | ") || "category mark");
    adbRun(["shell", "am", "force-stop", pkg]);
    pushPrivate(`files/${imagePath}`, originalBytes);
    ({ browser, page } = await launch());
    await signInIfNeeded(page);
    await openProduct(page, "Piattos Cheese 40g");
    srcs = await photoSrcs(page);
    record("corrupt-photo-restored", adminPhotoVisible(srcs), srcs.map((img) => img.src.slice(0, 64)).join(" | "));

    adbRun(["shell", "am", "force-stop", pkg]);
    adbRun(["shell", "run-as", pkg, "rm", "-f", `files/${imagePath}`], { allowFail: true });
    ({ browser, page } = await launch());
    await signInIfNeeded(page);
    await openProduct(page, "Piattos Cheese 40g");
    await sleep(800);
    srcs = await photoSrcs(page);
    await shot("photo-missing");
    record("missing-photo-fallback", !adminPhotoVisible(srcs), srcs.map((img) => `${img.src.slice(0, 40)}:${img.w}`).join(" | ") || "category mark");
    adbRun(["shell", "am", "force-stop", pkg]);
    pushPrivate(`files/${imagePath}`, originalBytes);
    ({ browser, page } = await launch());
    await signInIfNeeded(page);
    await openProduct(page, "Piattos Cheese 40g");
    srcs = await photoSrcs(page);
    record("missing-photo-restored", adminPhotoVisible(srcs), srcs.map((img) => img.src.slice(0, 64)).join(" | "));
  } else {
    record("corrupt-photo-fallback", false, "administrator photograph path was missing");
    record("missing-photo-fallback", false, "administrator photograph path was missing");
  }

  await page.getByRole("button", { name: /Edit photo/ }).click();
  await sleep(400);
  await page.getByRole("button", { name: "Remove photo" }).click();
  await sleep(1200);
  await shot("photo-removed");
  srcs = await photoSrcs(page);
  record("photo-removed", !adminPhotoVisible(srcs) && !bundledVisible(srcs, "piattos-cheese-40g"), srcs.map((img) => img.src).join(" | ") || "category mark");

  await browser.close().catch(() => undefined);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  record("removal-persisted-restart", !adminPhotoVisible(srcs) && !bundledVisible(srcs, "piattos-cheese-40g"), "removed photograph did not return after restart");

  await refreshCatalog(page);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  srcs = await photoSrcs(page);
  record("removal-persisted-refresh", !adminPhotoVisible(srcs) && !bundledVisible(srcs, "piattos-cheese-40g"), "removed photograph did not return after catalog refresh");
}

writeFileSync(path.join(shotDir, "photo-results.json"), JSON.stringify({ results, failed: results.filter((row) => !row.ok).length }, null, 2));
const failed = results.filter((row) => !row.ok).length;
console.log(`failed=${failed} total=${results.length}`);
await browser.close().catch(() => undefined);
if (failed) process.exit(1);
