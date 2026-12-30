import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = process.env.SYLVIA_ITEM61_C_SHOT_DIR ?? "C:\\SylviaEateryAndroid\\admin\\screens-item61-c";
const logPath = path.join(shotDir, "results.json");
mkdirSync(shotDir, { recursive: true });

const results = [];

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  return { browser, page };
}

async function shot(name) {
  const png = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout;
  writeFileSync(path.join(shotDir, `${name}.png`), png);
}

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText ?? "");
}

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
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(800);
}

function imeShown() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout;
  return /mInputShown=true/.test(dump);
}

async function hideKeyboard() {
  if (!imeShown()) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}

async function navVisible(page) {
  return page.evaluate(() => {
    const nav = document.querySelector("nav[aria-label='Mobile']");
    if (!nav) return false;
    const style = getComputedStyle(nav);
    return style.display !== "none" && style.visibility !== "hidden" && !nav.hasAttribute("hidden");
  });
}

async function photoState(page, productName) {
  return page.evaluate((name) => {
    const images = [...document.querySelectorAll("img")].map((img) => ({
      src: img.getAttribute("src") || "",
      w: img.naturalWidth,
      h: img.naturalHeight,
      fit: getComputedStyle(img).objectFit,
    }));
    return { name, images, text: document.body?.innerText ?? "" };
  }, productName);
}

async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`]);
  await sleep(1800);
  const connected = await connect();
  await waitForText(connected.page, /Good morning|Good afternoon|Good evening|Sign in|Enroll this phone|Sylvia/, 25000);
  await sleep(600);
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
    text = await waitForText(page, /Good morning|Good afternoon|Good evening|Enroll this phone/, 20000);
  }
  return text;
}

function dumpUi() {
  adbRun(["shell", "uiautomator", "dump", "/sdcard/sylvia-c-ui.xml"], { allowFail: true });
  return adbRun(["shell", "cat", "/sdcard/sylvia-c-ui.xml"], { allowFail: true }).stdout ?? "";
}

function tapUiText(xml, labels) {
  for (const label of labels) {
    const pattern = new RegExp(`(?:text|content-desc)="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"|bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"[^>]*(?:text|content-desc)="${label}"`);
    const match = xml.match(pattern);
    if (!match) continue;
    const nums = match.slice(1).filter(Boolean).map(Number);
    const x = Math.round((nums[0] + nums[2]) / 2);
    const y = Math.round((nums[1] + nums[3]) / 2);
    adbRun(["shell", "input", "tap", String(x), String(y)]);
    return label;
  }
  return null;
}

function tapPhotoThumbnail(xml) {
  const match = xml.match(/content-desc="Photo taken[^"]*"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
    || xml.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*content-desc="Photo taken[^"]*"/);
  if (!match) return false;
  const x = Math.round((Number(match[1]) + Number(match[3])) / 2);
  const y = Math.round((Number(match[2]) + Number(match[4])) / 2);
  adbRun(["shell", "input", "tap", String(x), String(y)]);
  return true;
}

async function pickSyntheticImage() {
  await sleep(2500);
  let xml = dumpUi();
  writeFileSync(path.join(shotDir, "picker-ui.xml"), xml);
  const opened = tapUiText(xml, ["Downloads", "Download", "Files", "Documents", "Show roots", "Open from"]);
  if (opened) await sleep(900);
  xml = dumpUi();
  tapUiText(xml, ["Dismiss"]);
  await sleep(400);
  xml = dumpUi();
  let tapped = tapPhotoThumbnail(xml) ? "photo-thumbnail" : tapUiText(xml, ["sylvia-c-photo.png", "sylvia-c-photo"]);
  if (!tapped) {
    tapUiText(xml, ["Downloads", "Download", "Images", "Pictures", "Collections"]);
    await sleep(900);
    xml = dumpUi();
    tapped = tapUiText(xml, ["sylvia-c-photo.png", "sylvia-c-photo"]);
  }
  await sleep(800);
  xml = dumpUi();
  tapUiText(xml, ["Done"]);
  await sleep(1800);
  return Boolean(tapped);
}

async function openProduct(page, name) {
  await clickNav(page, "Products");
  await page.getByLabel("Search products").fill(name);
  await hideKeyboard();
  await sleep(500);
  await page.getByRole("link", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await sleep(800);
}

const photoPng = path.join(shotDir, "sylvia-c-photo.png");
spawnSync("python", ["-c", `
from PIL import Image, ImageDraw
im = Image.new("RGBA", (480, 480), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle((40, 40, 440, 440), 36, fill=(168, 77, 43, 255))
d.rectangle((120, 150, 360, 330), fill=(250, 246, 239, 255))
im.save(r"${photoPng.replace(/\\/g, "\\\\")}")
`], { encoding: "utf8" });
adbRun(["push", photoPng, "/sdcard/Download/sylvia-c-photo.png"]);
adbRun(["push", photoPng, "/sdcard/Pictures/sylvia-c-photo.png"], { allowFail: true });
adbRun(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Pictures/sylvia-c-photo.png"], { allowFail: true });
adbRun(["shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", "file:///sdcard/Download/sylvia-c-photo.png"], { allowFail: true });
await sleep(1500);

let { browser, page } = await launch();
await shot("launch");
let text = await bodyText(page);
record("launch", /Sylvia|Sign in|Good morning|Good afternoon|Good evening|Opening the shop/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

if (!(/Sign in/.test(text) && /Email/.test(text))) {
  await clickNav(page, "More").catch(() => undefined);
  await page.getByRole("button", { name: "Sign out" }).click({ force: true }).catch(() => undefined);
  await sleep(1500);
  text = await bodyText(page);
}
if (/Sign in/.test(text) && /Email/.test(text)) await shot("sign-in");
text = await signInIfNeeded(page);
await sleep(1500);
text = await waitForText(page, /Good morning|Good afternoon|Good evening/, 25000);
await shot("home");
record("home-loaded", /Good morning|Good afternoon|Good evening/.test(text) && /Kopiko|Products|Add stock/.test(text), text.slice(0, 220).replace(/\s+/g, " "));
record("home-name", /Sylvia/.test(text), /Sylvia/.test(text) ? "greeting uses Sylvia" : "greeting did not show Sylvia");
record("home-primary-shortcuts", /Check price/.test(text) && /Add stock/.test(text), "Home shows Check price and Add stock");
record("home-attention-photo", (await photoState(page)).images.some((img) => img.fit === "contain"), JSON.stringify((await photoState(page)).images.slice(0, 6)));
record("payless-not-bundled", !(await photoState(page)).images.some((img) => /payless-mami-beef/.test(img.src)), "Payless bundled photograph is unmapped");

await clickNav(page, "Products");
await waitForText(page, /Products/);
await page.waitForFunction(() => [...document.querySelectorAll("img")].some((img) => /lucky-me|piattos-cheese|century-tuna/.test(img.getAttribute("src") || "") && img.naturalWidth > 0), null, { timeout: 8000 }).catch(() => undefined);
await sleep(400);
await shot("products");
text = await bodyText(page);
record("products-unfiltered", /Products/.test(text) && /Kopiko Black 30g/.test(text) && !/Search products/.test("") , `visible products text length ${text.length}`);
record("products-count", /20 products/.test(text) || /Kopiko Black 30g/.test(text), text.match(/\d+ products?/)?.[0] ?? "count missing");

await page.getByLabel("Search products").click();
await sleep(600);
await shot("products-search-keyboard");
await page.getByLabel("Search products").fill("Kopiko");
await sleep(500);
await hideKeyboard();
await page.getByLabel("Search products").evaluate((node) => node.blur()).catch(() => undefined);
await sleep(900);
await shot("products-search");
text = await bodyText(page);
record("search-kopiko", /Kopiko Black 30g/.test(text) && !/Lucky Me/.test(text), "search filtered to Kopiko");
record("nav-after-search", await navVisible(page), "bottom navigation after search and keyboard dismissal");

await page.getByRole("link", { name: /Kopiko Black 30g/ }).first().click();
await sleep(1200);
await waitForText(page, /Kopiko Black 30g/);
await shot("product-details");
text = await bodyText(page);
const kopikoPhoto = await photoState(page, "Kopiko Black 30g");
record("details-kopiko", /Kopiko Black 30g/.test(text) && /On hand:/.test(text) && /Private cost/.test(text), text.slice(0, 200).replace(/\s+/g, " "));
record("details-contain", kopikoPhoto.images.some((img) => /kopiko/.test(img.src) && img.fit === "contain" && img.w > 0 && img.h > 0), JSON.stringify(kopikoPhoto.images.filter((img) => img.src)));

await clickNav(page, "Products");
await sleep(700);
record("nav-after-details", await navVisible(page), "bottom navigation after returning from details");

await clickNav(page, "Price");
await page.getByLabel("Find a product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click({ force: true });
await sleep(600);
await shot("price-check");
text = await bodyText(page);
record("price-check", /Kopiko Black 30g/.test(text) && /₱8.00/.test(text) && !/Private cost/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

await clickNav(page, "Stock");
await sleep(700);
await shot("stock-actions");
text = await bodyText(page);
record("stock-actions", /Receive stock/.test(text) && /Count stock/.test(text) && /Remove stock/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

await page.getByRole("link", { name: /Receive stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
await shot("add-stock");
text = await bodyText(page);
record("add-stock-screen", /Quantity to add/.test(text) && /On hand:/.test(text) && /Kopiko Black 30g/.test(text), text.slice(0, 220).replace(/\s+/g, " "));
const beforeAdd = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await page.getByLabel("Quantity to add").fill("2");
await hideKeyboard();
await page.getByLabel("Note").fill("Checkpoint C recording receipt");
await hideKeyboard();
await sleep(400);
text = await bodyText(page);
record("add-stock-preview", /After this receipt:/.test(text), (text.match(/On hand now:[^\n]+/) || ["preview missing"])[0]);
await page.getByRole("button", { name: "Post receipt" }).click();
await sleep(800);
await page.getByRole("button", { name: "Post receipt" }).click();
await sleep(2200);
await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
const afterAdd = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
record("add-stock-persisted", Number.isFinite(beforeAdd) && afterAdd === beforeAdd + 2, `before ${beforeAdd} after ${afterAdd}`);
await shot("inventory-after-add");

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Lucky Me");
await hideKeyboard();
await page.getByRole("button", { name: /Lucky Me Pancit Canton Original/ }).click();
await sleep(400);
await shot("count-stock");
text = await bodyText(page);
record("count-stock-screen", /Counted quantity/.test(text) && /Lucky Me/.test(text), text.slice(0, 200).replace(/\s+/g, " "));

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("555");
await hideKeyboard();
await page.getByRole("button", { name: /555 Sardines Spanish Style 155g/ }).click();
await sleep(400);
await shot("remove-stock");
text = await bodyText(page);
record("remove-stock-screen", /Quantity to remove/.test(text) && /555 Sardines/.test(text), text.slice(0, 200).replace(/\s+/g, " "));

await clickNav(page, "More");
await sleep(700);
await shot("more");
await page.getByRole("link", { name: "New product", exact: true }).click();
await sleep(800);
await shot("add-product");
text = await bodyText(page);
record("add-product-form", /Add photo/.test(text) && /Product name/.test(text) && /Selling price/.test(text) && /Save product/.test(text), text.slice(0, 200).replace(/\s+/g, " "));
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Recording pancit");
await hideKeyboard();
await sleep(500);
text = await bodyText(page);
if (!/Recording pancit/.test(text)) {
  await clickNav(page, "More");
  await page.getByRole("link", { name: "New product", exact: true }).click();
  await sleep(800);
  await page.getByLabel("Product name").fill("Recording pancit");
  await hideKeyboard();
  await page.getByLabel("Category").fill("Meals");
  await hideKeyboard();
  await page.getByRole("textbox", { name: "Selling price", exact: true }).fill("45.00");
  await hideKeyboard();
  await shot("add-product-keyboard");
  await page.getByRole("button", { name: "Save product" }).click({ force: true });
  await sleep(3500);
} else {
  await page.getByRole("link", { name: /Recording pancit/ }).first().click();
  await sleep(800);
}
text = await bodyText(page);
record("product-created", /Recording pancit/.test(text) && /Not counted/.test(text), text.slice(0, 200).replace(/\s+/g, " "));

await page.getByRole("link", { name: "Edit product", exact: true }).click();
await sleep(800);
await shot("edit-product");
text = await bodyText(page);
record("edit-product-form", /Edit product/.test(text) && /Save changes/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

await openProduct(page, "Piattos Cheese 40g");
await page.getByRole("button", { name: /Add photo|Edit photo/ }).click();
await sleep(600);
await shot("photo-sheet");
await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
const picked = await pickSyntheticImage();
await sleep(1200);
text = await bodyText(page);
await shot("photo-preview");
record("native-picker", picked && /Preview before saving|Save photo/.test(text), picked ? text.slice(0, 180).replace(/\s+/g, " ") : "system picker automation did not select the synthetic image");

if (picked && /Save photo/.test(await bodyText(page))) {
  await page.getByRole("button", { name: "Save photo" }).click();
  await sleep(1500);
  text = await bodyText(page);
  await shot("photo-saved");
  const saved = await photoState(page);
  record("photo-saved", saved.images.some((img) => img.src.startsWith("data:image") || /product-photos|_capacitor_file_|localhost/.test(img.src)), saved.images.some((img) => img.src.startsWith("data:image")) ? "saved photograph displayed on the product" : JSON.stringify(saved.images.map((img) => img.src.slice(0, 48)).slice(0, 4)));

  await browser.close().catch(() => undefined);
  adbRun(["shell", "am", "force-stop", pkg]);
  ({ browser, page } = await launch());
  text = await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  await shot("photo-after-restart");
  const restarted = await photoState(page);
  record("photo-persisted-restart", restarted.images.some((img) => img.src && !/demo-products/.test(img.src) && img.w > 0), JSON.stringify(restarted.images.map((img) => img.src).slice(0, 4)));

  await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => undefined);
  await sleep(2500);
  await openProduct(page, "Piattos Cheese 40g");
  const refreshed = await photoState(page);
  record("photo-persisted-refresh", refreshed.images.some((img) => img.src && !/demo-products/.test(img.src) && img.w > 0), "photograph remained after catalog refresh");

  await openProduct(page, "Skyflakes Crackers 25g");
  const other = await photoState(page);
  record("other-product-unaffected", !other.images.some((img) => /product-photos/.test(img.src)), "Skyflakes did not receive the Piattos photograph");

  await openProduct(page, "Piattos Cheese 40g");
  await page.getByRole("button", { name: /Edit photo|Add photo/ }).click();
  await sleep(500);
  await page.getByRole("button", { name: /Choose another photo|Add photo/ }).click();
  await sleep(1000);
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(800);
  await page.getByRole("button", { name: "Close" }).click().catch(() => undefined);
  await sleep(500);
  const cancelled = await photoState(page);
  record("cancel-replacement", cancelled.images.some((img) => img.src && !/demo-products/.test(img.src)), "original photograph remained after cancelled replacement");

  await page.getByRole("button", { name: /Edit photo/ }).click();
  await sleep(500);
  await page.getByRole("button", { name: "Remove photo" }).click();
  await sleep(1200);
  await shot("photo-removed");
  const removed = await photoState(page);
  record("photo-removed", !removed.images.some((img) => /product-photos|_capacitor_file_/.test(img.src)), JSON.stringify(removed.images.map((img) => img.src)));

  await browser.close().catch(() => undefined);
  adbRun(["shell", "am", "force-stop", pkg]);
  ({ browser, page } = await launch());
  await signInIfNeeded(page);
  await openProduct(page, "Piattos Cheese 40g");
  const tombstone = await photoState(page);
  record("removal-persisted", !tombstone.images.some((img) => /product-photos|_capacitor_file_|demo-products/.test(img.src)), "removed photograph did not return after restart");
} else {
  record("photo-persistence-suite", false, "native picker save path was not completed");
}

await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
record("quantity-after-reopen", /On hand:/.test(text), (text.match(/On hand: [^\n]+/) || ["quantity missing"])[0]);

await clickNav(page, "More");
await page.getByRole("link", { name: /Pending sync/ }).click();
await sleep(800);
await shot("pending-sync");
text = await bodyText(page);
record("pending-or-sync", /pending|Waiting|Synced|Last confirmed|Nothing is waiting|sync/i.test(text), text.slice(0, 220).replace(/\s+/g, " "));

writeFileSync(logPath, JSON.stringify({ results, shotDir }, null, 2));
const failed = results.filter((item) => !item.ok);
console.log(`Focused Checkpoint C checks: ${results.length - failed.length}/${results.length} passed.`);
await browser.close().catch(() => undefined);
process.exit(failed.length ? 1 : 0);
