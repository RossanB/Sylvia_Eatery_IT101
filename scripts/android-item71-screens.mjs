import { bodyText, hideKeyboard, imeShown, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

const dir = "C:\\SylviaEateryAndroid\\admin\\screens-item71";
const role = process.env.SYLVIA_ITEM71_ROLE === "admin" ? "admin" : "employee";
const email = role === "admin" ? "item6-admin@example.test" : "item7-employee@example.test";

async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(1000);
}

const { browser, page } = await launch();
await signIn(page, email);
await sleep(3500);
let text = await bodyText(page);
if (/Open home/.test(text)) {
  await page.getByRole("link", { name: "Open home" }).click();
  await sleep(2000);
}
await shot(dir, role === "admin" ? "admin-home" : "employee-home");

if (role === "employee") {
  if (await page.getByRole("button", { name: "End break" }).count()) {
    await page.getByRole("button", { name: "End break" }).click();
    await sleep(2500);
  }
  if (await page.getByRole("button", { name: "Clock out" }).count() && await page.getByRole("button", { name: "Clock out" }).isEnabled()) {
    await page.getByRole("button", { name: "Clock out" }).click();
    await sleep(3000);
  }
  if (await page.getByRole("button", { name: "Clock in" }).count()) {
    await page.getByRole("button", { name: "Clock in" }).click();
    await sleep(3500);
    text = await bodyText(page);
    const readyUntil = Date.now() + 12000;
    while (Date.now() < readyUntil && /Waiting to sync|waiting to sync/.test(text)) {
      await sleep(800);
      text = await bodyText(page);
    }
    await shot(dir, "employee-working");
  }
  if (await page.getByRole("button", { name: "Start break" }).count()) {
    await page.getByRole("button", { name: "Start break" }).click();
    await sleep(3500);
    text = await bodyText(page);
    const breakUntil = Date.now() + 12000;
    while (Date.now() < breakUntil && /Waiting to sync|waiting to sync/.test(text)) {
      await sleep(800);
      text = await bodyText(page);
    }
    await shot(dir, "employee-break");
  }
  await clickNav(page, "Attendance");
  await shot(dir, "employee-history");
  await clickNav(page, "Products");
  await shot(dir, "employee-products");
  await clickNav(page, "More");
  await page.getByRole("link", { name: "Receive stock" }).click();
  await sleep(1500);
  await shot(dir, "employee-receive");
} else {
  await clickNav(page, "Products");
  await shot(dir, "admin-products");
  await clickNav(page, "Price");
  await page.getByLabel("Find a product").fill("Kopiko");
  await hideKeyboard();
  await sleep(600);
  await shot(dir, "admin-price");
  await clickNav(page, "Products");
  await page.getByLabel("Search products").fill("Kopiko");
  await hideKeyboard();
  await sleep(500);
  await page.getByRole("link", { name: /Kopiko Black 30g/ }).click();
  await sleep(1200);
  await shot(dir, "admin-details");
  await clickNav(page, "More");
  await page.getByRole("link", { name: "Confirm attendance" }).click();
  await sleep(2500);
  await shot(dir, "admin-confirm");
}

await clickNav(page, "Price");
await page.getByLabel("Find a product").click();
await sleep(1200);
const keyboard = await page.evaluate(() => ({
  overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  imeHint: true,
}));
await shot(dir, "price-keyboard");
const ime = imeShown();
console.log("KEYBOARD", JSON.stringify({ ime, ...keyboard }));
if (!ime) {
  console.error("The native keyboard was not shown.");
  process.exit(1);
}
await hideKeyboard();

await page.setViewportSize({ width: 320, height: 720 }).catch(() => undefined);
await clickNav(page, "Home");
await shot(dir, "home-narrow");
const widths = [320, 360, 375, 390, 412];
for (const width of widths) {
  await page.setViewportSize({ width, height: 740 }).catch(() => undefined);
  await sleep(400);
  const measured = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    width: document.documentElement.clientWidth,
  }));
  console.log("WIDTH", JSON.stringify({ requested: width, ...measured }));
  if (measured.overflow) {
    console.error(`Horizontal overflow at ${width} CSS pixels.`);
    process.exit(1);
  }
}

await clickNav(page, "More");
if (await page.getByRole("button", { name: "Sign out" }).count()) {
  await page.getByRole("button", { name: "Sign out" }).click();
  await sleep(2500);
}
await shot(dir, "signin");
await browser.close();
