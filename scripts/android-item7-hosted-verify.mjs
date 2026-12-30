import { chromium } from "@playwright/test";

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://127.0.0.1:4173/login");
await page.getByLabel("Email").fill("item6-admin@example.test");
await page.getByLabel("Password").fill(password);
await page.getByRole("button", { name: "Sign in" }).click();
await page.waitForURL("**/dashboard/", { timeout: 20000 });
await page.goto("http://127.0.0.1:4173/attendance/history");
await page.waitForTimeout(2500);
let history = await page.locator("body").innerText();
if (/Confirm this shift/.test(history) && process.env.SYLVIA_ITEM71_HOSTED_CONFIRM === "1") {
  await page.getByRole("button", { name: "Confirm this shift" }).first().click();
  await page.waitForTimeout(2500);
  history = await page.locator("body").innerText();
}
const adminOk = /Marites Santos/.test(history) && (/Awaiting confirmation/.test(history) || /Confirmed/.test(history));
console.log(adminOk ? "PASS: hosted-attendance" : "FAIL: hosted-attendance");
console.log(history.split("\n").filter(Boolean).slice(0, 18).join(" | "));

await page.getByRole("button", { name: /Sign out/ }).click();
await page.waitForTimeout(1500);
await page.goto("http://127.0.0.1:4173/login");
await page.getByLabel("Email").fill("item7-employee@example.test");
await page.getByLabel("Password").fill(password);
await page.getByRole("button", { name: "Sign in" }).click();
await page.waitForTimeout(3000);
const staff = await page.locator("body").innerText();
const staffRefused = /cannot|refused|not available|Sign in/.test(staff) && !/Good morning, Marites|Your counter/.test(staff);
console.log(staffRefused ? "PASS: hosted-staff-refused" : "FAIL: hosted-staff-refused");
console.log(staff.split("\n").filter(Boolean).slice(0, 12).join(" | "));
await browser.close();
if (!adminOk || !staffRefused) process.exit(1);
