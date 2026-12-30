import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item61-c";

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}

adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
await sleep(2000);
const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
await sleep(700);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Home", exact: true }).click({ force: true });
await sleep(1200);
const text = await page.evaluate(() => document.body?.innerText ?? "");
await shot("home");
console.log(text.slice(0, 240).replace(/\s+/g, " "));
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Products", exact: true }).click({ force: true });
await sleep(1000);
await shot("products");
console.log((await page.evaluate(() => document.body?.innerText ?? "")).match(/\d+ products?/)?.[0] ?? "count missing");
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Home", exact: true }).click({ force: true });
await sleep(800);
await browser.close().catch(() => undefined);
