import { expect, test, type Page } from "@playwright/test";

const routes = [
  "/dashboard/",
  "/inventory/",
  "/inventory/new/",
  "/price-check/",
  "/stock/receive/",
  "/stock/remove/",
  "/stocktakes/",
  "/stock/expiry/",
  "/attendance/",
  "/attendance/history/",
  "/employees/",
  "/devices/",
  "/imports/",
  "/imports/review/",
  "/pos-updates/",
  "/restock/",
  "/closing/",
  "/reports/",
  "/settings/",
  "/sync/",
];

async function openSection(page: Page, name: string) {
  const link = page.getByRole("link", { name, exact: true });
  const count = await link.count();
  for (let index = 0; index < count; index += 1) {
    if (await link.nth(index).isVisible()) {
      await link.nth(index).click();
      return;
    }
  }
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("dialog", { name: "More sections" }).getByRole("link", { name, exact: true }).click();
}

test("direct loads and refreshes keep every route available", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Route sweep runs once.");
  test.setTimeout(180000);
  const external: string[] = [];
  page.on("request", (request) => {
    const host = new URL(request.url()).host;
    if (host && host !== "127.0.0.1:4173") external.push(request.url());
  });
  for (const route of routes) {
    const response = await page.goto(route);
    expect(response?.ok()).toBeTruthy();
    await expect(page.getByText("This preview does not authenticate and does not save.")).toHaveCount(1);
    await page.reload();
    await expect(page.getByText("This preview does not authenticate and does not save.")).toHaveCount(1);
  }
  expect(external).toEqual([]);
});

test("a new product opens by its id until reload", async ({ page }) => {
  await page.goto("/inventory/new/");
  await page.getByLabel("Product name").fill("Session biscuit");
  await page.getByLabel("Selling price", { exact: true }).fill("20");
  await page.getByRole("button", { name: "Save in this preview" }).click();
  await expect(page.getByRole("heading", { name: "Session biscuit" })).toBeVisible();
  await openSection(page, "Inventory");
  await page.getByRole("link", { name: "Session biscuit" }).first().click();
  await expect(page.getByRole("heading", { name: "Session biscuit" })).toBeVisible();
  await expect(page.locator("main").getByText("₱20.00").first()).toBeVisible();
  await page.reload();
  await expect(page.getByText("No product uses that id")).toBeVisible();
});

test("missing and malformed ids show a way back", async ({ page }) => {
  await page.goto("/inventory/details/?id=not-a-real-product");
  await expect(page.getByText("No product uses that id")).toBeVisible();
  await page.goto("/inventory/details/?id=!!!");
  await expect(page.getByText("That product link is not valid")).toBeVisible();
  await page.goto("/inventory/details/");
  await expect(page.getByRole("link", { name: "Back to inventory" })).toBeVisible();
});

test("price, stock, attendance, and closing agree across screens", async ({ page }) => {
  await page.goto("/inventory/edit/?id=sample-crackers");
  await page.getByLabel("Selling price", { exact: true }).fill("15");
  await page.getByRole("button", { name: "Save in this preview" }).click();
  await expect(page.getByRole("heading", { name: "Sample crackers" })).toBeVisible();
  await openSection(page, "Price check");
  await page.getByLabel("Find a product").fill("Sample crackers");
  await page.getByRole("button", { name: /Sample crackers/ }).click();
  await expect(page.getByText("₱15.00", { exact: true })).toBeVisible();
  await openSection(page, "POS tasks");
  await expect(page.getByRole("heading", { name: "POS updates required" })).toBeVisible();
  await expect(page.getByText("Sample crackers")).toBeVisible();
  await openSection(page, "Count");
  await page.getByLabel("Find a stock product").fill("Sample crackers");
  await page.getByRole("listbox", { name: "Matching products" }).getByRole("button", { name: /Sample crackers/ }).click();
  await page.getByLabel("Counted quantity").fill("0");
  await page.getByLabel("Confirm this count is zero").check();
  await page.getByRole("button", { name: "Save count" }).click();
  await openSection(page, "Inventory");
  await page.getByRole("link", { name: /Sample crackers/ }).first().click();
  await expect(page.getByText("On hand: 0")).toBeVisible();
  await openSection(page, "Attendance");
  await page.getByRole("button", { name: "Clock in" }).click();
  await page.getByRole("link", { name: "Open history" }).click();
  await expect(page.getByText("Development sample · in")).toBeVisible();
  await openSection(page, "Closing");
  await page.getByLabel("POS import reviewed or skipped with a note").check();
  await page.getByLabel("Skip reason").fill("No import file in this preview");
  for (const label of ["Pending products noted", "Spoilage noted", "Open shifts checked", "Leave the sample shift open as an exception"]) {
    await page.getByLabel(label).check();
  }
  await page.getByLabel("Exception reason").fill("Sample shift stays open");
  await page.getByLabel("Backup noted for a later phase").check();
  await page.getByRole("button", { name: "Finish closing" }).click();
  await expect(page.getByText("Day closed", { exact: true })).toBeVisible();
  await expect(page.getByText("Not synced")).toBeVisible();
  await openSection(page, "Sync");
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByText("Not connected. Nothing was sent or received.")).toBeVisible();
  await expect(page.getByText("Not synced")).toBeVisible();
});

test("keyboard labels and mobile navigation", async ({ page }) => {
  await page.goto("/inventory/");
  await page.getByLabel("Search products").focus();
  await expect(page.getByLabel("Search products")).toBeFocused();
  await page.getByLabel("Search products").fill("no-such-sample");
  await expect(page.getByText("Nothing matches")).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) < 768) {
    await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Price" }).click();
    await expect(page.getByRole("heading", { name: "Price check" })).toBeVisible();
  }
});

test("staff routes stay closed and the phone has no More menu", async ({ page }) => {
  await page.goto("/employees/");
  await page.getByLabel("Development preview role").selectOption("staff");
  await expect(page.getByRole("heading", { name: "You need an admin to do that." })).toBeVisible();
  await page.goto("/devices/");
  await page.getByLabel("Development preview role").selectOption("staff");
  await expect(page.getByRole("heading", { name: "You need an admin to do that." })).toBeVisible();
  await page.goto("/inventory/new/");
  await page.getByLabel("Development preview role").selectOption("staff");
  await expect(page.getByRole("heading", { name: "You need an admin to do that." })).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) >= 768) return;
  await page.goto("/dashboard/");
  await page.getByLabel("Development preview role").selectOption("staff");
  await expect(page.getByRole("button", { name: "More" })).toHaveCount(0);
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Inventory" }).click();
  await expect(page.getByRole("heading", { name: "Inventory" })).toBeVisible();
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Stock" }).click();
  await expect(page.getByRole("heading", { name: "Receive" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Count" }).click();
  await expect(page.getByRole("heading", { name: "Count" })).toBeVisible();
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: "Attendance" }).click();
  await page.getByRole("link", { name: "Open history" }).click();
  await expect(page.getByRole("heading", { name: "Attendance history" })).toBeVisible();
});

test("sign-in is labeled as not real", async ({ page }) => {
  await page.goto("/login/");
  await page.getByRole("button", { name: "Open preview" }).click();
  await expect(page.getByText("Enter a name")).toBeVisible();
  await page.getByLabel("Name").fill("Preview");
  await page.getByLabel("Password").fill("preview");
  await page.getByRole("button", { name: "Open preview" }).click();
  await expect(page.getByRole("button", { name: "Sign out Preview" })).toBeVisible();
  await page.goto("/sync/");
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByText("Not connected. Nothing was sent or received.")).toBeVisible();
});
