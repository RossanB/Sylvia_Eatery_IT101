import { launch, signIn, bodyText, shot, sleep, hideKeyboard, imeShown, adbRun } from "./android-item7-cdp.mjs";

const dir = "C:\\SylviaEateryAndroid\\admin\\screens-item7";
const { browser, page } = await launch();
await signIn(page, "item7-employee@example.test");
await sleep(3000);
let text = await bodyText(page);
if (/Open home/.test(text)) {
  await page.getByRole("link", { name: "Open home" }).click();
  await sleep(2000);
  text = await bodyText(page);
}
console.log("HOME", text.split("\n").slice(0, 16).join(" | "));
await shot(dir, "employee-home-final");

await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Price", exact: true }).click();
await sleep(1000);
await page.getByLabel("Find a product").click();
await sleep(1200);
const ime = imeShown();
const keyboard = await page.evaluate(() => {
  const nav = document.querySelector("nav[aria-label='Mobile']");
  return {
    navHidden: !nav || nav.hasAttribute("hidden") || getComputedStyle(nav).display === "none",
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  };
});
await shot(dir, "employee-price-keyboard-final");
console.log("KEYBOARD", JSON.stringify({ ime, ...keyboard }));
await hideKeyboard();

adbRun(["shell", "wm", "size", "840x1867"]);
await sleep(1500);
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Home", exact: true }).click();
await sleep(1200);
await shot(dir, "employee-home-narrow");
await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Products", exact: true }).click();
await sleep(1200);
await shot(dir, "employee-products-narrow");
const narrow = await page.evaluate(() => ({
  width: document.documentElement.clientWidth,
  overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
}));
console.log("NARROW", JSON.stringify(narrow));
adbRun(["shell", "wm", "size", "reset"]);
await browser.close();
if (!/Marites/.test(text) || !ime || !keyboard.navHidden || keyboard.overflow || narrow.overflow) process.exit(1);
