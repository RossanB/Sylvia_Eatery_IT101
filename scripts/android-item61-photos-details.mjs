import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-photos";

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
await sleep(1500);
const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
await sleep(700);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];

async function clickNav(label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(800);
}
async function hideKeyboard() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout;
  if (!/mInputShown=true/.test(dump)) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}
async function openProduct(name) {
  await clickNav("Products");
  await page.getByLabel("Search products").fill(name);
  await hideKeyboard();
  await sleep(400);
  await page.getByRole("link", { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first().click();
  await sleep(1000);
}
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}

await openProduct("Lucky Me Pancit Canton Original");
await shot("product-details-lucky-me");
await openProduct("Alaska Evaporada 370ml");
await shot("product-details-alaska");
await openProduct("C2 Green Tea 500ml");
await shot("product-details-c2-unmapped");
await browser.close().catch(() => undefined);
console.log("captured extra details");
