import { chromium } from "@playwright/test";
import { bodyText, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item7";

const session = await launch();
await signIn(session.page, "item6-admin@example.test");
await sleep(4000);
let text = await bodyText(session.page);
if (/Enroll this phone/.test(text) && await session.page.getByRole("button", { name: "Enroll this phone" }).count()) {
  await session.page.getByRole("button", { name: "Enroll this phone" }).click();
  await sleep(5000);
  text = await bodyText(session.page);
}
console.log("AFTER ENROLL", text.split("\n").slice(0, 14).join(" | "));

if (/Waiting for administrator approval/.test(text)) {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:4173/login");
  await page.getByLabel("Email").fill("item6-admin@example.test");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/dashboard/", { timeout: 20000 });
  await page.goto("http://127.0.0.1:4173/devices/");
  await page.waitForTimeout(2500);
  const devices = await page.locator("body").innerText();
  if (!/Administrator phone/.test(devices) || !/Sylvia/.test(devices)) {
    console.log(devices.split("\n").filter(Boolean).slice(0, 24).join(" | "));
    throw new Error("The pending administrator phone was not listed.");
  }
  const pending = page.locator("p.font-semibold", { hasText: /^Administrator phone$/ }).locator("xpath=ancestor::div[contains(@class,'border-t')][1]");
  await pending.getByRole("button", { name: "Approve phone" }).click();
  await page.getByRole("button", { name: /Approve/ }).last().click();
  await page.waitForTimeout(2000);
  await browser.close();
}

if (await session.page.getByRole("button", { name: "Check approval" }).count()) {
  await session.page.getByRole("button", { name: "Check approval" }).click();
  await sleep(6000);
}
text = await bodyText(session.page);
if (/Open home/.test(text)) {
  await session.page.getByRole("link", { name: "Open home" }).click();
  await sleep(3000);
  text = await bodyText(session.page);
}
console.log("ADMIN HOME", text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "admin-home-item7");
const adminOk = /Sylvia/.test(text) && /Products/.test(text) && /Check price|Need care|Add stock/.test(text);
await session.browser.close();

const staffTry = await launch();
text = await bodyText(staffTry.page);
if (/Sign out/.test(text) || /More/.test(text)) {
  if (await staffTry.page.getByRole("link", { name: "More", exact: true }).count()) {
    await staffTry.page.getByRole("link", { name: "More", exact: true }).click();
    await sleep(800);
  }
  if (await staffTry.page.getByRole("button", { name: "Sign out" }).count()) {
    await staffTry.page.getByRole("button", { name: "Sign out" }).click();
    await sleep(2000);
  }
}
await signIn(staffTry.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(staffTry.page);
console.log("STAFF ON ADMIN", text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "admin-staff-refused");
const staffRefused = /enrolled for an administrator|different person|cannot use this phone|Staff accounts cannot/i.test(text) && !/Good morning, Marites/.test(text);
await staffTry.browser.close();

const restored = await launch();
await signIn(restored.page, "item6-admin@example.test");
await sleep(4500);
text = await bodyText(restored.page);
if (/Open home/.test(text)) {
  await restored.page.getByRole("link", { name: "Open home" }).click();
  await sleep(2500);
  text = await bodyText(restored.page);
}
console.log("ADMIN RESTORED", text.split("\n").slice(0, 14).join(" | "));
await restored.browser.close();
if (!adminOk || !staffRefused || !/Sylvia/.test(text)) process.exit(1);
console.log("PASS: administrator compatibility and staff refusal on the administrator phone");
