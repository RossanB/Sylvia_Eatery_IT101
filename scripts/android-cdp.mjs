import { spawnSync } from "node:child_process";
import path from "node:path";
import { chromium } from "@playwright/test";

const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
export const adbPath = path.join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
export const pkg = process.env.SYLVIA_ANDROID_PACKAGE ?? "ph.sylvias.eatery.feasibility";
export const activity = `${pkg}/.MainActivity`;

export function adbRun(args, options = {}) {
  const result = spawnSync(adbPath, ["-s", serial, ...args], { encoding: "utf8", ...options });
  if ((result.status ?? 1) !== 0 && !options.allowFail) {
    throw new Error(`adb ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, timeout = 30000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(400);
  }
  throw last instanceof Error ? last : new Error("Timed out.");
}

export async function connectWebView() {
  let lastError;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
      if (!pid) throw new Error("The feasibility process is not running.");
      adbRun(["forward", "--remove", "tcp:9222"], { allowFail: true });
      adbRun(["forward", "tcp:9222", `localabstract:webview_devtools_remote_${pid}`]);
      const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
      const context = browser.contexts()[0] ?? (await browser.newContext());
      const page = context.pages()[0] ?? (await context.newPage());
      if (pkg === "ph.sylvias.eatery.feasibility") {
        await waitFor(async () => page.evaluate(() => Boolean(window.__sylviaFeasibility?.ready?.())));
      } else {
        await waitFor(async () => page.evaluate(() => document.readyState === "complete" && Boolean(document.body?.innerText)));
      }
      return { browser, page };
    } catch (error) {
      lastError = error;
      await sleep(750);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("The WebView debugger did not become ready.");
}

export async function launchApp() {
  adbRun(["shell", "pm", "enable", pkg], { allowFail: true });
  adbRun(["shell", "am", "start", "-W", "-n", activity]);
  await sleep(1500);
  return connectWebView();
}

export function forceStop() {
  adbRun(["shell", "am", "force-stop", pkg]);
}
