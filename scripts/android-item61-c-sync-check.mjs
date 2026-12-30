import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = "emulator-5554";
const pkg = "ph.sylvias.eatery";

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8", maxBuffer: 20 * 1024 * 1024 });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`], { allowFail: true });
await sleep(2500);
const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
await sleep(700);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];
const start = Date.now();
while (Date.now() - start < 20000) {
  const text = await page.evaluate(() => document.body?.innerText ?? "");
  if (/Good morning|Good afternoon|Good evening|Sign in/.test(text) && !/Opening the shop/.test(text)) break;
  await sleep(400);
}
let text = await page.evaluate(() => document.body?.innerText ?? "");
if (/Sign in/.test(text) && /Email/.test(text)) {
  const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
  if (!password) throw new Error("synthetic password missing");
  await page.getByLabel("Email").fill("item6-admin@example.test");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click({ force: true });
  await sleep(4000);
}
await page.getByRole("button", { name: "Sync now" }).click({ force: true }).catch(() => undefined);
await sleep(3500);
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Products", exact: true }).click({ force: true });
await sleep(1200);
text = await page.evaluate(() => document.body?.innerText ?? "");
const images = await page.evaluate(() => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src") || ""));
console.log(text.match(/\d+ products?/)?.[0] ?? "count missing");
console.log(`lucky-me-bundled=${images.some((src) => /lucky-me-original/.test(src))}`);
console.log(`recording-pancit=${/Recording pancit/.test(text)}`);
console.log(text.slice(0, 400).replace(/\s+/g, " "));
await browser.close().catch(() => undefined);
