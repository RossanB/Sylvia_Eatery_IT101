import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const adb = path.join(process.env.ANDROID_HOME || "", "platform-tools", "adb.exe");
const serial = "emulator-5554";
function adbRun(args, encoding = "utf8") {
  return spawnSync(adb, ["-s", serial, ...args], { encoding, maxBuffer: 20 * 1024 * 1024 });
}

const png = adbRun(["exec-out", "screencap", "-p"], "buffer").stdout;
writeFileSync("C:\\SylviaEateryAndroid\\admin\\screens-item61-c\\product-details-contain.png", png);

const pid = adbRun(["shell", "pidof", "ph.sylvias.eatery"]).stdout.trim().split(/\s+/)[0];
adbRun(["forward", "--remove", "tcp:9223"]);
adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];
await page.getByRole("button", { name: /Add photograph|Edit photograph/ }).click();
await page.waitForTimeout(600);
await page.getByRole("button", { name: /^(Add photo|Choose another photo)$/ }).click();
await page.waitForTimeout(2500);
const win = adbRun(["shell", "dumpsys", "window"]).stdout;
console.log((win.match(/mCurrentFocus=.*/) || ["no focus"])[0]);
adbRun(["shell", "uiautomator", "dump", "/sdcard/sylvia-c-ui.xml"]);
const xml = adbRun(["shell", "cat", "/sdcard/sylvia-c-ui.xml"]).stdout;
writeFileSync("C:\\SylviaEateryAndroid\\admin\\screens-item61-c\\picker-probe.xml", xml);
const packages = [...new Set([...xml.matchAll(/package="([^"]+)"/g)].map((match) => match[1]))];
const texts = [...xml.matchAll(/text="([^"]+)"/g)].map((match) => match[1]).filter(Boolean).slice(0, 50);
console.log("PACKAGES", packages.join(","));
console.log("TEXTS", texts.join(" | "));
const shot = adbRun(["exec-out", "screencap", "-p"], "buffer").stdout;
writeFileSync("C:\\SylviaEateryAndroid\\admin\\screens-item61-c\\picker-open.png", shot);
await browser.close();
