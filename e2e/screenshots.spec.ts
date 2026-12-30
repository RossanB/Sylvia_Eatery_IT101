import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const shots: Array<{ name: string; path: string; heading: string; ready: string; table?: boolean }> = [
  { name: "dashboard", path: "/dashboard/", heading: "Shop day", ready: "This preview does not authenticate and does not save." },
  { name: "login", path: "/login/", heading: "Sylvia's Eatery", ready: "Development preview" },
  { name: "inventory-grid", path: "/inventory/", heading: "Inventory", ready: "Sample crackers" },
  { name: "inventory-table", path: "/inventory/", heading: "Inventory", ready: "Sample crackers", table: true },
  { name: "new-product", path: "/inventory/new/", heading: "New product", ready: "Save in this preview" },
  { name: "price-check", path: "/price-check/", heading: "Price check", ready: "Ready for a name" },
  { name: "receive", path: "/stock/receive/", heading: "Receive", ready: "A delivery before the first count" },
  { name: "attendance", path: "/attendance/", heading: "Clock", ready: "Clock in" },
  { name: "employees", path: "/employees/", heading: "Employees", ready: "One placeholder person" },
  { name: "devices", path: "/devices/", heading: "Devices", ready: "Labeled sample devices" },
  { name: "settings", path: "/settings/", heading: "This computer", ready: "Backup is not connected." },
  { name: "closing", path: "/closing/", heading: "Closing", ready: "Finish closing" },
];

async function shoot(page: Page, file: string, heading: string, ready: string) {
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expect(page.getByText(ready).first()).toBeVisible();
  await expect(page.getByText("Loading the shelf")).toHaveCount(0);
  await expect(page.getByText("Looking up the price")).toHaveCount(0);
  await expect(page.getByText("Loading the checklist")).toHaveCount(0);
  await page.screenshot({ path: file, fullPage: true });
}

test("affected preview screens", async ({ page }) => {
  const width = page.viewportSize()?.width ?? 0;
  const height = page.viewportSize()?.height ?? 0;
  test.skip(![360, 768, 1280].includes(width), "Representative mobile, tablet, and desktop widths.");
  for (const shot of shots) {
    await page.goto(shot.path);
    if (shot.table) await page.getByRole("button", { name: "Table view" }).click();
    const file = path.join("review", "screenshots", `${width}x${height}`, `${shot.name}.png`);
    await shoot(page, file, shot.heading, shot.ready);
  }
  const body = await page.locator("body").textContent();
  expect(body ?? "").not.toContain("Mr Milk");
  expect(body ?? "").not.toContain("DRAFT-001");
});
