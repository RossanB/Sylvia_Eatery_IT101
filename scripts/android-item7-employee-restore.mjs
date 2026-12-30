import { chromium } from "@playwright/test";
import { bodyText, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item7";

const session = await launch();
let text = await bodyText(session.page);
if (/Sign out/.test(text) || /More/.test(text)) {
  await session.page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "More", exact: true }).click().catch(() => undefined);
  await sleep(800);
  if (await session.page.getByRole("button", { name: "Sign out" }).count()) {
    await session.page.getByRole("button", { name: "Sign out" }).click();
    await sleep(2000);
  }
}
await signIn(session.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(session.page);
if (/Enroll this phone/.test(text) && await session.page.getByRole("button", { name: "Enroll this phone" }).count()) {
  await session.page.getByRole("button", { name: "Enroll this phone" }).click();
  await sleep(5000);
  text = await bodyText(session.page);
}
console.log("AFTER ENROLL", text.split("\n").slice(0, 14).join(" | "));
await shot(shotDir, "employee-enroll");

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
  if (!/Employee phone/.test(devices) || !/Marites Santos/.test(devices)) {
    console.log(devices.split("\n").filter(Boolean).slice(0, 30).join(" | "));
    throw new Error("The pending employee phone was not listed.");
  }
  const pending = page.locator("p.font-semibold", { hasText: /^Employee phone$/ }).locator("xpath=ancestor::div[contains(@class,'border-t')][1]");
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
console.log("EMPLOYEE HOME", text.split("\n").slice(0, 18).join(" | "));
await shot(shotDir, "employee-home-restored");
await session.browser.close();
if (!/Marites/.test(text) || !/Clock in|Working|Awaiting confirmation|Confirmed|On break/.test(text)) process.exit(1);
console.log("PASS: employee phone enrolled, approved, and opened Home");
