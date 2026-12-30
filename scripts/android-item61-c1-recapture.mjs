import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c1";

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}
function imeShown() {
  return /mInputShown=true/.test(adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout);
}
async function hideKeyboard() {
  if (!imeShown()) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}

adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
await sleep(1500);
const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
await sleep(700);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];

await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Stock", exact: true }).click();
await sleep(700);
await page.getByRole("link", { name: /Add stock/ }).click();
await sleep(800);
await page.getByLabel("Find a stock product").fill("Kopiko");
await hideKeyboard();
await sleep(400);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(400);
await page.locator("form").getByRole("button", { name: "Add stock", exact: true }).evaluate((node) => node.scrollIntoView({ block: "nearest", inline: "nearest" }));
await sleep(500);
const reach = await page.evaluate(() => {
  const button = document.querySelector("form button[type='submit']");
  const nav = document.querySelector("nav[aria-label='Mobile']");
  const rect = button.getBoundingClientRect();
  const navTop = nav.getBoundingClientRect().top;
  return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), navTop: Math.round(navTop), visible: rect.bottom <= navTop - 4 };
});
await shot("add-stock");
console.log("add-stock", JSON.stringify(reach));

await page.getByLabel("Quantity to add").fill("1");
await page.getByLabel("Note").fill("Checkpoint C.1 confirmation capture");
await hideKeyboard();
await sleep(400);
await page.locator("form").getByRole("button", { name: "Add stock", exact: true }).click({ force: true });
await sleep(700);
await page.getByRole("dialog", { name: "Add this stock?" }).getByRole("button", { name: "Add stock", exact: true }).click({ force: true });
await sleep(1600);
await page.getByRole("main").getByText("Stock added on this phone.").scrollIntoViewIfNeeded();
await sleep(400);
const text = await page.evaluate(() => document.body?.innerText ?? "");
await shot("stock-saved");
console.log(text.includes("Stock added on this phone.") ? "confirmation visible in page text" : "confirmation missing");
await browser.close().catch(() => undefined);
if (!reach.visible) process.exit(1);
