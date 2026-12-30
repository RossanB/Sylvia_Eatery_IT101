import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = process.env.SYLVIA_ITEM6_SHOT_DIR ?? "C:\\SylviaEateryAndroid\\admin\\screens-item6";
mkdirSync(shotDir, { recursive: true });

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8" });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    text = await bodyText(page);
  }
  return text;
}

async function waitForKeyboardLayout(page) {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    const ready = await page.evaluate(() => {
      const nav = document.querySelector("nav[aria-label='Mobile']");
      const navHidden = !nav || nav.hasAttribute("hidden") || getComputedStyle(nav).display === "none";
      const compactHeading = Boolean(document.querySelector("main h1"));
      return navHidden && compactHeading;
    });
    if (ready && imeShown()) return;
    await sleep(150);
  }
}

async function measureKeyboard(page, fieldName) {
  const field = page.getByLabel(fieldName, { exact: true });
  await field.click();
  await waitForKeyboardLayout(page);
  await sleep(400);
  const metrics = await page.evaluate((label) => {
    const input = [...document.querySelectorAll("input, textarea")].find((node) => {
      const id = node.getAttribute("id");
      const labelled = id ? document.querySelector(`label[for="${id}"]`) : node.closest("label");
      return node.getAttribute("aria-label") === label || labelled?.textContent?.includes(label);
    }) ?? document.activeElement;
    const submit = document.querySelector("form button[type='submit']");
    const heading = document.querySelector("main h1");
    const nav = document.querySelector("nav[aria-label='Mobile']");
    const rect = (node) => {
      if (!(node instanceof HTMLElement)) return null;
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, height: box.height };
    };
    const safeTop = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sylvia-safe-top")) || 0;
    return {
      innerHeight: window.innerHeight,
      visualHeight: window.visualViewport?.height ?? null,
      offsetTop: window.visualViewport?.offsetTop ?? 0,
      safeTop,
      field: rect(input),
      submit: rect(submit),
      heading: rect(heading),
      navHidden: !nav || nav.hasAttribute("hidden") || getComputedStyle(nav).display === "none",
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  }, fieldName);
  const visualTop = (box) => (box ? box.top - metrics.offsetTop : null);
  const visualBottom = (box) => (box ? box.bottom - metrics.offsetTop : null);
  const fieldOk = metrics.field && visualBottom(metrics.field) <= metrics.innerHeight + 1 && visualTop(metrics.field) >= metrics.safeTop - 1;
  const submitOk = !metrics.submit || visualBottom(metrics.submit) <= metrics.innerHeight + 1;
  const headingOk = !metrics.heading || visualTop(metrics.heading) >= metrics.safeTop - 1;
  return { ime: imeShown(), fieldOk, submitOk, headingOk, ...metrics };
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} — ${detail}`);
}

function restoreReverse() {
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
}
process.on("exit", restoreReverse);
restoreReverse();

let { browser, page } = await launch();
let text = await signInIfNeeded(page);
record("dashboard", /Good morning|Good afternoon|Good evening/.test(text) && /Products/.test(text) && /Needs attention/.test(text), text.split("\n").slice(0, 10).join(" | "));
await shot("dashboard");

await clickNav(page, "Products");
text = await bodyText(page);
record("inventory", /Products/.test(text) && /Synthetic crackers|Kopiko|C2 Green Tea/.test(text) && /All statuses/.test(text), "inventory listed with filters");
await shot("inventory");
await page.getByLabel("Search products").fill("Synthetic");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
const startingOnHand = Number((text.match(/On hand: (\d+)/) ?? [])[1] ?? NaN);
await page.getByText("Administrator details", { exact: true }).click();
await sleep(400);
text = await bodyText(page);
record("details", /Synthetic crackers/.test(text) && Number.isInteger(startingOnHand) && /Buying cost|Private cost/.test(text), "details and admin cost");
await shot("product-details");

await page.getByRole("link", { name: "Edit product", exact: true }).click();
await sleep(800);
await shot("product-edit-keyboard-closed");
const editKeyboard = await measureKeyboard(page, "Selling price");
record("edit-price-keyboard", editKeyboard.ime && editKeyboard.fieldOk && editKeyboard.submitOk && editKeyboard.headingOk && editKeyboard.navHidden && !editKeyboard.overflow, JSON.stringify(editKeyboard));
await shot("product-edit-keyboard-open");
await hideKeyboard();

await clickNav(page, "More");
await page.getByRole("link", { name: "New product", exact: true }).click();
await sleep(800);
await shot("product-create-keyboard-closed");
const createKeyboard = await measureKeyboard(page, "Product name");
record("create-name-keyboard", createKeyboard.ime && createKeyboard.fieldOk && createKeyboard.submitOk && createKeyboard.headingOk && createKeyboard.navHidden && !createKeyboard.overflow, JSON.stringify(createKeyboard));
await shot("product-create-keyboard-open");
await hideKeyboard();
await clickNav(page, "Products");
text = await bodyText(page);
if (!/Synthetic Item 6 soda/.test(text)) {
  await clickNav(page, "More");
  await page.getByRole("link", { name: "New product", exact: true }).click();
  await sleep(800);
  await page.getByLabel("Product name").fill("Synthetic Item 6 soda");
  await hideKeyboard();
  await page.getByLabel("Category").fill("Drinks");
  await hideKeyboard();
  await page.getByRole("textbox", { name: "Selling price", exact: true }).fill("18.00");
  await hideKeyboard();
  const moreDetails = page.getByText("More product details");
  if (await moreDetails.count()) await moreDetails.click();
  await page.getByLabel("Review note").fill("Item 6 synthetic product");
  await hideKeyboard();
  await page.getByRole("button", { name: /Save product|Save changes/ }).click({ force: true });
  await sleep(3500);
}
text = await bodyText(page);
record("product-create", /Synthetic Item 6 soda/.test(text) && /Not counted/.test(text), "created product stays not counted");
await shot("product-create-saved");

await clickNav(page, "Price");
await shot("price-keyboard-closed");
const priceKeyboard = await measureKeyboard(page, "Find a product");
record("price-search-keyboard", priceKeyboard.ime && priceKeyboard.fieldOk && priceKeyboard.headingOk && !priceKeyboard.overflow, JSON.stringify(priceKeyboard));
await shot("price-keyboard-open");
await page.getByLabel("Find a product").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
await sleep(400);
text = await bodyText(page);
record("price", /₱25.00/.test(text) && !/Private cost/.test(text) && !/On hand/.test(text.split("Price check")[1] ?? text), "customer price without cost or on-hand");
await shot("price-lookup");

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Count stock/ }).click();
await sleep(800);
await shot("count-keyboard-closed");
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("option", { name: /Synthetic crackers/ }).click({ force: true }).catch(async () => {
  await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
});
const countKeyboard = await measureKeyboard(page, "Counted quantity");
record("count-keyboard", countKeyboard.ime && countKeyboard.fieldOk && countKeyboard.submitOk && countKeyboard.headingOk && countKeyboard.navHidden && !countKeyboard.overflow, JSON.stringify(countKeyboard));
await shot("count-keyboard-open");
await hideKeyboard();

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Remove stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
await sleep(400);
await hideKeyboard();
await shot("remove-keyboard-closed");
const removeKeyboard = await measureKeyboard(page, "Quantity to remove");
record("remove-keyboard", removeKeyboard.ime && removeKeyboard.fieldOk && removeKeyboard.submitOk && removeKeyboard.headingOk && removeKeyboard.navHidden && !removeKeyboard.overflow, JSON.stringify(removeKeyboard));
await shot("remove-keyboard-open");
await hideKeyboard();

await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock|Receive stock/ }).click();
await page.getByRole("heading", { name: /Add stock|Receive/ }).waitFor({ timeout: 8000 });
await sleep(400);
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
await sleep(400);
await hideKeyboard();
const receiveKeyboard = await measureKeyboard(page, "Quantity to add");
record("receive-keyboard", receiveKeyboard.ime && receiveKeyboard.fieldOk && receiveKeyboard.submitOk && receiveKeyboard.headingOk && receiveKeyboard.navHidden && !receiveKeyboard.overflow, JSON.stringify(receiveKeyboard));
await shot("receive-keyboard-open");
await hideKeyboard();

adbRun(["reverse", "--remove", "tcp:54321"], { allowFail: true });
adbRun(["reverse", "--remove", "tcp:54329"], { allowFail: true });
({ browser, page } = await launch());
text = await signInIfNeeded(page);
const offlineStart = Date.now();
while (Date.now() - offlineStart < 12000 && !/offline|Offline/.test(text)) {
  await sleep(500);
  text = await bodyText(page);
}
record("offline-open", /Good morning|Good afternoon|Good evening/.test(text) && /offline|Offline/.test(text), text.split("\n").slice(0, 10).join(" | "));
await clickNav(page, "Stock");
await page.getByRole("link", { name: /Add stock|Receive stock/ }).click();
await page.getByRole("heading", { name: /Add stock|Receive/ }).waitFor({ timeout: 8000 });
await sleep(400);
await page.getByLabel("Find a stock product").fill("Synthetic crackers");
await sleep(300);
await page.getByRole("button", { name: /Synthetic crackers/ }).click({ force: true });
await page.getByLabel("Quantity to add").fill("1");
await page.getByLabel("Note").fill("Offline Item 6 receipt");
adbRun(["shell", "input", "keyevent", "111"], { allowFail: true });
await sleep(400);
await page.evaluate(() => document.querySelector("form")?.requestSubmit());
await page.getByRole("heading", { name: /Add this stock\?|Post this receipt\?/ }).waitFor({ timeout: 8000 });
await page.getByRole("dialog").getByRole("button", { name: /Add stock|Post receipt/ }).click({ force: true });
await sleep(1500);
text = await bodyText(page);
record("offline-receipt", /waiting to sync|reconnects|Pending|offline/i.test(text), text.split("\n").slice(0, 10).join(" | "));
await shot("offline-pending");

({ browser, page } = await launch());
text = await signInIfNeeded(page);
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
await page.getByText("Recent stock notes", { exact: true }).click().catch(() => undefined);
await sleep(400);
text = await bodyText(page);
record("offline-restart", text.includes(`On hand: ${startingOnHand + 1}`) && /Offline Item 6 receipt/.test(text), text.includes(`On hand: ${startingOnHand + 1}`) ? "pending receipt preserved" : text.split("\n").slice(0, 12).join(" | "));
await shot("offline-restart");

adbRun(["reverse", "tcp:54321", "tcp:54321"]);
adbRun(["reverse", "tcp:54329", "tcp:54329"]);
({ browser, page } = await launch());
text = await signInIfNeeded(page);
await sleep(2500);
await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => {});
await sleep(4000);
text = await bodyText(page);
record("reconnect-sync", /Updated just now|Updated \d+ minutes? ago|Synced|Last confirmed cloud update/.test(text) && !/waiting to sync|change pending|changes pending/.test(text), text.split("\n").slice(0, 8).join(" | "));
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
record("cloud-quantity", text.includes(`On hand: ${startingOnHand + 1}`), "authoritative quantity after sync");
await shot("after-sync");

({ browser, page } = await launch());
text = await signInIfNeeded(page);
await clickNav(page, "Products");
await page.getByLabel("Search products").fill("Synthetic crackers");
await sleep(400);
await hideKeyboard();
await page.getByRole("link", { name: /Synthetic crackers/ }).click();
await sleep(800);
text = await bodyText(page);
record("restart-after-sync", text.includes(`On hand: ${startingOnHand + 1}`), "no duplicate stock after restart");

await clickNav(page, "More");
await page.getByRole("link", { name: "Devices", exact: true }).click();
await sleep(1500);
text = await bodyText(page);
record("devices", /Devices/.test(text) && /Administrator phone/.test(text), "device management loaded");
await shot("devices");
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "More", exact: true }).click();
await sleep(500);
await page.getByRole("link", { name: /Pending sync/ }).click();
await sleep(800);
await shot("pending-sync");
text = await bodyText(page);
record("sync-screen", /Pending events stay on this phone/.test(text), "sync screen");

await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "More", exact: true }).click();
await sleep(500);
await page.getByRole("button", { name: "Sign out" }).click();
await sleep(1500);
text = await bodyText(page);
record("signed-out", /Sign in/.test(text), "login after sign out");
await shot("sign-in");
const emailKeyboard = await measureKeyboard(page, "Email");
record("email-keyboard", emailKeyboard.ime && emailKeyboard.fieldOk && emailKeyboard.submitOk && emailKeyboard.headingOk && !emailKeyboard.overflow, JSON.stringify(emailKeyboard));
await shot("sign-in-email-keyboard-open");
await hideKeyboard();
const passwordKeyboard = await measureKeyboard(page, "Password");
record("password-keyboard", passwordKeyboard.ime && passwordKeyboard.fieldOk && passwordKeyboard.submitOk && passwordKeyboard.headingOk && !passwordKeyboard.overflow, JSON.stringify(passwordKeyboard));
await shot("sign-in-password-keyboard-open");
await hideKeyboard();
await signInIfNeeded(page);

try {
  await browser.close();
} finally {
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
}
const failed = results.filter((row) => !row.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exit(1);
