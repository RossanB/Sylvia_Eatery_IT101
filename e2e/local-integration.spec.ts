import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

function browserAccount() {
  const file = path.join(process.cwd(), ".env.browser");
  if (!fs.existsSync(file)) return { email: "", password: "" };
  const values = Object.fromEntries(
    fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
      const eq = line.indexOf("=");
      return [line.slice(0, eq), line.slice(eq + 1)];
    }),
  );
  return { email: values.EMAIL ?? "", password: values.PASSWORD ?? "" };
}

const { email, password } = browserAccount();

async function shoot(page: Page, file: string) {
  await expect(page.getByText("Checking the session.")).toHaveCount(0);
  await expect(page.getByText("Loading the shelf")).toHaveCount(0);
  await expect(page.getByText("Loading the checklist")).toHaveCount(0);
  await page.screenshot({ path: file, fullPage: true });
}

test("local database sign-in, product edit, closing, and sign-out", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  test.skip(process.env.SYLVIA_LOCAL_E2E !== "1" || !email || !password, "Local integration runs only against the local export.");
  test.skip(testInfo.project.name !== "desktop", "The desktop project walks every representative width.");
  const productName = "Synthetic shelf 1280";
  const revisedName = "Synthetic shelf 1280 revised";
  const dir = path.join("review", "local-screenshots", "1280x800");
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto("/login/");
  await expect(page.getByText("Local database")).toBeVisible();
  await expect(page.getByLabel("Development preview role")).toHaveCount(0);
  await shoot(page, path.join(dir, "local-login.png"));

  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Shop day" })).toBeVisible();
  await expect(page.getByText("These records come from the local database.")).toBeVisible();
  await expect(page.getByText("On hand is physical stock, not a sellable quantity.")).toBeVisible();
  await shoot(page, path.join(dir, "local-dashboard.png"));

  await page.goto("/devices/");
  await expect(page.getByRole("heading", { name: "Devices", exact: true })).toBeVisible();
  await expect(page.getByText("This page uses the online administrator records. The shop kiosk process does not need to be running.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Device list" })).toBeVisible();
  await shoot(page, path.join(dir, "local-devices.png"));
  await page.setViewportSize({ width: 768, height: 1024 });
  await shoot(page, path.join(dir, "local-devices-768.png"));
  await page.setViewportSize({ width: 360, height: 800 });
  await shoot(page, path.join(dir, "local-devices-360.png"));
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto("/inventory/new/");
  await page.getByLabel("Product name").fill(productName);
  await page.getByLabel("Category").fill("Pantry");
  await page.getByRole("textbox", { name: "Selling price", exact: true }).fill("25.00");
  await page.getByRole("button", { name: "Save in the database" }).click();
  await expect(page.getByRole("heading", { name: productName })).toBeVisible();
  await expect(page.getByText("Shop record")).toBeVisible();
  await expect(page.getByText("Not counted")).toBeVisible();
  await expect(page.getByText("No dated receipt in the database.")).toBeVisible();

  await page.getByRole("link", { name: "Edit" }).click();
  await page.getByLabel("Product name").fill(revisedName);
  await page.getByRole("textbox", { name: "Selling price", exact: true }).fill("30.00");
  await page.getByRole("button", { name: "Save in the database" }).click();
  await expect(page.getByRole("heading", { name: revisedName })).toBeVisible();
  await expect(page.getByText(/30\.00/)).toBeVisible();
  await expect(page.getByText("Saved in the local database. The POS is unchanged.")).toBeVisible();
  const productUrl = page.url();
  await shoot(page, path.join(dir, "local-product.png"));

  await page.goto("/inventory/");
  await expect(page.getByText("shop records. On hand is physical stock, not a sellable quantity.")).toBeVisible();
  await expect(page.getByText(revisedName).first()).toBeVisible();
  await expect(page.getByText("Development sample")).toHaveCount(0);
  await shoot(page, path.join(dir, "local-inventory.png"));

  await page.goto("/pos-updates/");
  await expect(page.getByRole("heading", { name: revisedName }).first()).toBeVisible();
  await expect(page.getByText(/25\.00/).first()).toBeVisible();
  await expect(page.getByText(/30\.00/).first()).toBeVisible();
  await shoot(page, path.join(dir, "local-pos.png"));

  await page.goto("/closing/");
  const reopen = page.getByRole("button", { name: "Reopen day" });
  if (await reopen.isVisible()) {
    await reopen.click();
    await expect(page.getByText("Day open")).toBeVisible();
  }
  for (const label of [
    "POS import reviewed",
    "POS import reviewed or skipped with a note",
    "Pending products noted",
    "Spoilage noted",
    "Open shifts checked",
    "Leave the open shift as an exception",
    "Backup noted for a later phase",
  ]) {
    const box = page.getByRole("checkbox", { name: label, exact: true });
    if (await box.isChecked()) {
      await box.click();
      await expect(box).not.toBeChecked();
    }
  }
  await page.getByRole("button", { name: "Finish closing" }).click();
  await expect(page.getByText("Finish the required reviews before closing the day.")).toBeVisible();

  for (const label of [
    "POS import reviewed",
    "Pending products noted",
    "Spoilage noted",
    "Open shifts checked",
    "Backup noted for a later phase",
  ]) {
    const box = page.getByRole("checkbox", { name: label, exact: true });
    await box.click();
    await expect(box).toBeChecked();
  }
  const openShift = page.getByText("An open shift is still on the clock.");
  if (await openShift.isVisible()) {
    const exception = page.getByRole("checkbox", { name: "Leave the open shift as an exception", exact: true });
    await exception.click();
    await expect(exception).toBeChecked();
    await page.getByLabel("Exception reason").fill("Synthetic shift left open for the local test.");
    await expect(page.getByLabel("Exception reason")).toHaveValue("Synthetic shift left open for the local test.");
    await expect(page.getByText("Checklist saved in the local database. Sync is still unsynced.")).toBeVisible();
  }
  await page.getByRole("button", { name: "Finish closing" }).click();
  await expect(page.getByText("Day closed in the local database. Sync is still unsynced.")).toBeVisible();
  await expect(page.getByText("Not synced")).toBeVisible();
  await page.getByRole("button", { name: "Reopen day" }).click();
  await expect(page.getByText("Day open")).toBeVisible();
  await shoot(page, path.join(dir, "local-closing.png"));

  await page.goto("/attendance/");
  await expect(page.getByRole("checkbox", { name: "End the open break at this correction" })).toBeVisible();
  await shoot(page, path.join(dir, "local-attendance.png"));
  await page.goto("/stocktakes/");
  await expect(page.getByText("Only at the kiosk")).toBeVisible();
  await expect(page.getByText("No count is waiting for a decision.")).toBeVisible();
  await shoot(page, path.join(dir, "local-count.png"));

  await page.getByRole("button", { name: /Sign out/ }).click();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await page.goto("/inventory/");
  await expect(page.getByText("Checking the session.")).toHaveCount(0);
  await expect(page.getByText(revisedName)).toHaveCount(0);
  await expect(page.getByText("Development sample")).toHaveCount(0);
  await shoot(page, path.join(dir, "local-signed-out.png"));

  for (const [width, height] of [[768, 1024], [360, 800]] as const) {
    await page.setViewportSize({ width, height });
    const sized = path.join("review", "local-screenshots", `${width}x${height}`);
    await page.goto("/login/");
    await expect(page.getByText("Local database")).toBeVisible();
    await shoot(page, path.join(sized, "local-login.png"));
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Shop day" })).toBeVisible();
    await shoot(page, path.join(sized, "local-dashboard.png"));
    await page.goto("/inventory/");
    await expect(page.getByText(revisedName).first()).toBeVisible();
    await shoot(page, path.join(sized, "local-inventory.png"));
    await page.goto(productUrl);
    await expect(page.getByRole("heading", { name: revisedName })).toBeVisible();
    await shoot(page, path.join(sized, "local-product.png"));
    await page.goto("/pos-updates/");
    await expect(page.getByRole("heading", { name: revisedName }).first()).toBeVisible();
    await shoot(page, path.join(sized, "local-pos.png"));
    await page.goto("/closing/");
    await expect(page.getByRole("heading", { name: "Closing" })).toBeVisible();
    await shoot(page, path.join(sized, "local-closing.png"));
    await page.goto("/attendance/");
    await expect(page.getByRole("checkbox", { name: "End the open break at this correction" })).toBeVisible();
    await shoot(page, path.join(sized, "local-attendance.png"));
    await page.goto("/stocktakes/");
    await expect(page.getByText("No count is waiting for a decision.")).toBeVisible();
    await shoot(page, path.join(sized, "local-count.png"));
    await page.getByRole("button", { name: /Sign out/ }).click();
    await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
    await page.goto("/inventory/");
    await expect(page.getByText("Checking the session.")).toHaveCount(0);
    await expect(page.getByText(revisedName)).toHaveCount(0);
    await shoot(page, path.join(sized, "local-signed-out.png"));
  }
});
