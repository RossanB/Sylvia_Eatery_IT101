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
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(800);
}
async function hideKeyboard() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout;
  if (!/mInputShown=true/.test(dump)) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}
async function actionState(page, name) {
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
async function tapAction(page, name) {
  const state = await actionState(page, name);
  const box = await page.getByRole("button", { name, exact: true }).last().boundingBox();
  if (!box) return { ...state, tapped: false };
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(500);
  return { ...state, tapped: true };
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

adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });

let { browser, page } = await launch();
await signInIfNeeded(page);
await clickNav(page, "Products");
await sleep(800);
await page.getByLabel("Search products").fill("Century");
await hideKeyboard();
await sleep(500);
let text = await bodyText(page);
await shot("products-not-counted");
const centuryCard = text.split("Century Tuna Flakes 155g")[1] ?? "";
record("not-counted-once", (centuryCard.match(/Not counted/g) || []).length === 1, centuryCard.slice(0, 120).replace(/\s+/g, " "));

await page.getByLabel("Search products").fill("Argentina");
await hideKeyboard();
await sleep(500);
text = await bodyText(page);
await shot("products-counted-zero");
record("counted-zero-distinct", /On hand: 0 pcs/.test(text) && /Out of stock/.test(text) && !/Argentina[\s\S]{0,80}Not counted/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

await openProduct(page, "Alaska Evaporada 370ml");
let srcs = await page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
await shot("alaska-unmapped");
record("alaska-unmapped", !srcs.some((src) => /alaska-evaporada/.test(src)), srcs.join(" | ") || "category mark");

await openProduct(page, "Lucky Me Pancit Canton Original");
srcs = await page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
record("lucky-me-mapped", srcs.some((src) => /lucky-me-original/.test(src)), srcs.filter((src) => src.includes("demo-products")).join(" | ") || "no mapped photograph");

await clickNav(page, "Stock");
await sleep(700);
text = await bodyText(page);
await shot("stock-choices");
const stockLayout = await page.evaluate(() => {
  const links = [...document.querySelectorAll(".sylvia-stock-choices a")];
  return links.map((node) => {
    const box = node.getBoundingClientRect();
    const name = (node.querySelector(".font-semibold")?.textContent || node.textContent || "").trim();
    return { name, left: Math.round(box.left), top: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) };
  });
});
const tops = [...new Set(stockLayout.map((row) => row.top))];
record("stock-choices-balanced", stockLayout.length === 4 && (tops.length === 2 || tops.length === 1) && stockLayout.every((row) => row.height >= 44), JSON.stringify(stockLayout));

await page.getByRole("link", { name: /Add stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const addTap = await tapAction(page, "Add stock");
await shot("add-stock-reach");
text = await bodyText(page);
record("add-stock-reachable", addTap.ok && addTap.tapped && /Add this stock\?|Quantity to add|Choose a product/.test(text), JSON.stringify(addTap));
await page.getByRole("button", { name: "Cancel" }).click({ force: true }).catch(() => undefined);
await sleep(400);

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const removeTap = await tapAction(page, "Remove stock");
await shot("remove-stock-reach");
text = await bodyText(page);
record("remove-stock-reachable", removeTap.ok && removeTap.tapped && /Remove this stock\?|Quantity to remove|Choose a product/.test(text), JSON.stringify(removeTap));
await page.getByRole("button", { name: "Cancel" }).click({ force: true }).catch(() => undefined);

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
const countTap = await tapAction(page, "Count stock");
await shot("count-stock-reach");
text = await bodyText(page);
record("count-stock-reachable", countTap.ok && countTap.tapped && /Count this stock\?|Counted quantity|Choose a product/.test(text), JSON.stringify(countTap));
await page.getByRole("button", { name: "Cancel" }).click({ force: true }).catch(() => undefined);

await clickNav(page, "More");
await page.getByRole("button", { name: "Sign out" }).click();
await sleep(1500);
text = await bodyText(page);
await shot("signed-out");
record("sign-out-hides-catalog", /Sign in/.test(text) && !/Kopiko Black 30g/.test(text) && !/Lucky Me/.test(text), text.slice(0, 160).replace(/\s+/g, " "));

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (password) {
  await page.getByLabel("Email").fill("item6-admin@example.test");
  await page.getByLabel("Password").fill(password);
  await hideKeyboard();
  await page.getByRole("button", { name: "Sign in" }).click({ force: true });
  await sleep(4000);
}

const databases = adbRun(["shell", "run-as", pkg, "ls", "databases"], { allowFail: true }).stdout;
const photoFiles = adbRun(["shell", "run-as", pkg, "ls", "files/product-photos"], { allowFail: true }).stdout;
record("photo-storage-present", /sylvias_eatery/.test(databases), `${databases} ${photoFiles}`.slice(0, 200).replace(/\s+/g, " "));

writeFileSync(path.join(shotDir, "results.json"), JSON.stringify({ results, failed: results.filter((row) => !row.ok).length }, null, 2));
const failed = results.filter((row) => !row.ok).length;
console.log(`failed=${failed} total=${results.length}`);
await browser.close().catch(() => undefined);
if (failed) process.exit(1);
