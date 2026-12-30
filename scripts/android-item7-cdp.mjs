import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
export const adb = path.join(sdk, "platform-tools", "adb.exe");
export const pkg = "ph.sylvias.eatery";

export function serial() {
  return process.env.ANDROID_SERIAL ?? "emulator-5554";
}

export function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial(), ...args], { encoding: options.encoding ?? "utf8" });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function connect() {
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

export async function shot(dir, name) {
  mkdirSync(dir, { recursive: true });
  const png = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout;
  writeFileSync(path.join(dir, `${name}.png`), png);
}

export async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText ?? "");
}

export function imeShown() {
  const dump = adbRun(["shell", "dumpsys", "input_method"], { allowFail: true }).stdout;
  return /mInputShown=true/.test(dump);
}

export async function hideKeyboard() {
  if (!imeShown()) return;
  adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  await sleep(700);
}

export async function launch() {
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`]);
  await sleep(2800);
  const connected = await connect();
  const start = Date.now();
  while (Date.now() - start < 25000) {
    const text = await bodyText(connected.page);
    if (/Good morning|Good afternoon|Good evening|Sign in|Enroll this phone|Waiting for administrator/.test(text) && !/Opening this phone|Opening the shop|Opening your shift/.test(text)) break;
    await sleep(500);
  }
  await sleep(800);
  return connected;
}

export async function signIn(page, email) {
  let text = await bodyText(page);
  if (/Sign in/.test(text) && /Email/.test(text)) {
    const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
    if (!password) throw new Error("synthetic password missing");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await hideKeyboard();
    await page.getByRole("button", { name: "Sign in" }).click({ force: true });
    await sleep(4000);
    text = await bodyText(page);
  }
  return text;
}
