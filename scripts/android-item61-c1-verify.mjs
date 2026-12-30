import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c1";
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
async function actionReachable(page, name) {
  const button = page.getByRole("button", { name, exact: true }).last();
  await button.evaluate((node) => node.scrollIntoView({ block: "nearest", inline: "nearest" }));
  await sleep(400);
  return page.evaluate((label) => {
    const buttons = [...document.querySelectorAll("button")].filter((node) => (node.textContent || "").trim() === label);
    const button = buttons[buttons.length - 1];
    const nav = document.querySelector("nav[aria-label='Mobile']");
    if (!button) return { ok: false, reason: "button missing" };
    const rect = button.getBoundingClientRect();
    const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : window.innerHeight;
    const fullyVisible = rect.top >= 0 && rect.bottom <= navTop - 4 && rect.height >= 44;
    return { ok: fullyVisible, top: Math.round(rect.top), bottom: Math.round(rect.bottom), navTop: Math.round(navTop), height: Math.round(rect.height) };
  }, name);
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

adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
await sleep(1800);
const { browser, page } = await connect();
await waitForText(page, /Good morning|Good afternoon|Good evening|Sign in/, 25000);
await clickNav(page, "Home");
await sleep(800);
let text = await bodyText(page);
await shot("home");
record("home", /Sylvia/.test(text) && /20 products/.test(text) && /Running low · \d+ pcs?/.test(text), text.slice(0, 220).replace(/\s+/g, " "));
record("home-units", /1 pc\b/.test(text) || /Added · 1 pc/.test(text), (text.match(/Added · [^\n]+/) || ["recent missing"])[0]);
record("home-contrast-copy", /Running low/.test(text) && /Out of stock/.test(text), "low stock and out of stock remain distinct");

await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
await shot("product-details");
record("details-ordinary", /Kopiko Black 30g/.test(text) && /₱8.00/.test(text) && /On hand:/.test(text) && /Add stock/.test(text) && /Edit/.test(text) && /Price check/.test(text), text.slice(0, 240).replace(/\s+/g, " "));
record("details-admin-collapsed", /Administrator details/.test(text) && !/Buying cost/.test(text) && !/Private cost/.test(text), "administrator details collapsed by default");
record("details-no-stale-photo", !/Photo saved on this phone|Photograph saved on this phone/.test(text), "no stale photo notice on details");
await page.getByText("Administrator details", { exact: true }).click();
await sleep(500);
text = await bodyText(page);
record("details-admin-access", /Buying cost/.test(text) && /Barcode/.test(text), "authorized buying cost and barcode remain available");
await page.getByText("Administrator details", { exact: true }).click();
await sleep(300);

await openProduct(page, "Piattos Cheese 40g");
const piattos = await page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
await shot("piattos-details");
record("piattos-not-test-photo", !piattos.some((src) => src.startsWith("data:image")), piattos.length ? "category mark or mapped photo" : "no product image");

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
text = await bodyText(page);
record("add-stock-no-stale-photo", !/Photo saved on this phone|Photograph saved on this phone/.test(text), "photo notice did not follow onto Add stock");
record("add-stock-units", /On hand: \d+ pcs?/.test(text), (text.match(/On hand: [^\n]+/) || ["units missing"])[0]);
const addReach = await actionReachable(page, "Add stock");
await shot("add-stock");
record("add-stock-reachable", addReach.ok, JSON.stringify(addReach));
record("add-stock-copy", /Add stock/.test(text) && !/Post receipt/.test(text), "plain Add stock wording");

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const removeReach = await actionReachable(page, "Remove stock");
await shot("remove-stock");
record("remove-stock-reachable", removeReach.ok, JSON.stringify(removeReach));
text = await bodyText(page);
record("remove-stock-units", /On hand: \d+ pcs?/.test(text), (text.match(/On hand: [^\n]+/) || ["units missing"])[0]);

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const countReach = await actionReachable(page, "Count stock");
await shot("count-stock");
record("count-stock-reachable", countReach.ok, JSON.stringify(countReach));
text = await bodyText(page);
record("count-stock-units", /On hand: \d+ pcs?/.test(text), (text.match(/On hand: [^\n]+/) || ["units missing"])[0]);

await clickNav(page, "More");
await page.getByRole("link", { name: "New product" }).click();
await sleep(800);
await page.getByLabel("Product name").click();
await sleep(900);
record("add-product-keyboard", imeShown(), imeShown() ? "IME visible" : "IME not shown");
await shot("add-product-keyboard");
const addSave = await actionReachable(page, "Save product");
record("add-product-save-reachable", addSave.ok || imeShown(), JSON.stringify(addSave));
await hideKeyboard();
await sleep(500);
const addSaveClosed = await actionReachable(page, "Save product");
record("add-product-save-keyboard-closed", addSaveClosed.ok, JSON.stringify(addSaveClosed));

await openProduct(page, "Kopiko Black 30g");
await page.getByRole("link", { name: "Edit product", exact: true }).click();
await sleep(800);
await page.getByRole("textbox", { name: "Selling price" }).click();
await sleep(900);
record("edit-product-keyboard", imeShown(), imeShown() ? "IME visible" : "IME not shown");
await shot("edit-product-keyboard");
await hideKeyboard();
await sleep(500);
const editSave = await actionReachable(page, "Save changes");
record("edit-product-save-keyboard-closed", editSave.ok, JSON.stringify(editSave));

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const beforeText = await bodyText(page);
const beforeAdd = Number((beforeText.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
await page.getByLabel("Quantity to add").fill("1");
await page.getByLabel("Note").fill("Checkpoint C.1 recording receipt");
await hideKeyboard();
await sleep(400);
await page.locator("form").getByRole("button", { name: "Add stock", exact: true }).click({ force: true });
await sleep(800);
await page.getByRole("dialog", { name: "Add this stock?" }).getByRole("button", { name: "Add stock", exact: true }).click({ force: true });
await sleep(1800);
await page.getByRole("main").getByText("Stock added on this phone.").scrollIntoViewIfNeeded();
await sleep(400);
text = await bodyText(page);
const headerText = await page.evaluate(() => document.querySelector("header")?.innerText ?? document.querySelector("p")?.innerText ?? "");
await shot("stock-saved");
record("stock-saved-confirmation", /Stock added on this phone/.test(text) && /waiting to sync|will sync/.test(text), text.slice(0, 240).replace(/\s+/g, " "));
record("stock-saved-no-duplicate-header", !/Stock added on this phone/.test(headerText), headerText.replace(/\s+/g, " ").slice(0, 160));
await openProduct(page, "Kopiko Black 30g");
text = await bodyText(page);
const afterAdd = Number((text.match(/On hand: (\d+)/) || [])[1] ?? "NaN");
record("stock-saved-quantity", Number.isFinite(beforeAdd) && afterAdd === beforeAdd + 1, `before ${beforeAdd} after ${afterAdd}`);

writeFileSync(path.join(shotDir, "results.json"), JSON.stringify({ results, failed: results.filter((row) => !row.ok).length }, null, 2));
const failed = results.filter((row) => !row.ok).length;
console.log(`failed=${failed} total=${results.length}`);
await browser.close().catch(() => undefined);
if (failed) process.exit(1);
