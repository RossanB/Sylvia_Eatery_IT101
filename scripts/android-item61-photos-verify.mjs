import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-photos";
mkdirSync(shotDir, { recursive: true });
const results = [];

const mapped = [
  "Lucky Me Pancit Canton Original",
  "Argentina Corned Beef 150g",
  "Mega Sardines in Tomato Sauce 155g",
  "Piattos Cheese 40g",
  "Datu Puti Vinegar 1L",
  "Nissin Cup Noodles Seafood 40g",
  "Century Tuna Flakes 155g",
];
const unmapped = [
  "Kopiko Black 30g",
  "555 Sardines Spanish Style 155g",
  "Silver Swan Soy Sauce 1L",
  "Alaska Evaporada 370ml",
  "C2 Green Tea 500ml",
  "Bear Brand Adult Plus 33g",
  "Royal Tru-Orange 500ml",
  "Payless Instant Mami Beef",
  "Skyflakes Crackers 25g",
  "Magic Flakes 28g",
  "Sinandomeng rice 1kg",
  "Golden Fiesta cooking oil 1L",
  "UFC Banana Catsup 320g",
];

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
async function imageSrcs(page) {
  return page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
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
await sleep(2000);
const { browser, page } = await connect();
await waitForText(page, /Good morning|Good afternoon|Good evening|Sign in/, 25000);
await clickNav(page, "Home");
await sleep(800);
let text = await bodyText(page);
await shot("home");
record("home", /Sylvia/.test(text) && /20 products/.test(text), text.slice(0, 180).replace(/\s+/g, " "));

await clickNav(page, "Products");
await sleep(800);
const seen = new Set();
for (let i = 1; i <= 6; i += 1) {
  await shot(`products-${i}`);
  const names = await page.evaluate(() => [...document.querySelectorAll("a")].map((node) => node.innerText.split("\n")[0]).filter(Boolean));
  names.forEach((name) => seen.add(name));
  await page.evaluate(() => {
    const scroller = document.querySelector(".sylvia-android-shell") || document.scrollingElement;
    scroller.scrollBy(0, 520);
  });
  await sleep(500);
}
record("products-scroll", seen.size >= 16, `visible product labels collected: ${seen.size}`);

const coverage = [];
for (const name of [...mapped, ...unmapped]) {
  await openProduct(page, name);
  const srcs = await imageSrcs(page);
  const hasDemo = srcs.some((src) => src.includes("/demo-products/"));
  coverage.push({ name, hasDemo, srcs });
  if (mapped.includes(name)) record(`mapped-${name}`, hasDemo, srcs.filter((src) => src.includes("demo-products") || src.includes("product-photos")).join(" | ") || "no product image");
  else record(`unmapped-${name}`, !hasDemo, hasDemo ? "unexpected mapped photograph" : "category mark");
}

await openProduct(page, "Piattos Cheese 40g");
await shot("product-details-piattos");
await openProduct(page, "Argentina Corned Beef 150g");
await shot("product-details-argentina");
await openProduct(page, "Lucky Me Pancit Canton Original");
await shot("product-details-lucky-me");
await openProduct(page, "Alaska Evaporada 370ml");
await shot("product-details-alaska-unmapped");
await openProduct(page, "Kopiko Black 30g");
await shot("product-details-kopiko-unmapped");

await clickNav(page, "Price");
await sleep(600);
await page.getByLabel("Find a product").fill("Piattos");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Piattos Cheese 40g/ }).click();
await sleep(800);
await shot("price-check-piattos");
text = await bodyText(page);
record("price-check", /Piattos Cheese 40g/.test(text) && /₱18.00/.test(text), text.slice(0, 160).replace(/\s+/g, " "));

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Century");
await hideKeyboard();
await sleep(500);
await shot("add-stock-selection");
await page.getByRole("button", { name: /Century Tuna Flakes 155g/ }).click();
await sleep(500);
await shot("add-stock-century");
const addSrcs = await imageSrcs(page);
record("add-stock-photo", addSrcs.some((src) => src.includes("century-tuna-flakes-155g")), addSrcs.join(" | "));

adbRun(["shell", "svc", "wifi", "disable"], { allowFail: true });
adbRun(["shell", "svc", "data", "disable"], { allowFail: true });
await sleep(1200);
await openProduct(page, "Mega Sardines in Tomato Sauce 155g");
const offlineSrcs = await imageSrcs(page);
await shot("product-details-offline-mega");
record("offline-photo", offlineSrcs.some((src) => src.includes("mega-sardines-155g")), offlineSrcs.join(" | "));
adbRun(["shell", "svc", "wifi", "enable"], { allowFail: true });
adbRun(["shell", "svc", "data", "enable"], { allowFail: true });

writeFileSync(path.join(shotDir, "coverage.json"), JSON.stringify({ coverage, results }, null, 2));
const failed = results.filter((row) => !row.ok).length;
console.log(`failed=${failed} total=${results.length}`);
await browser.close().catch(() => undefined);
if (failed) process.exit(1);
