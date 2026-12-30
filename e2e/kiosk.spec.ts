import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";

const kioskUrl = process.env.SYLVIA_KIOSK_URL ?? "";
const restarted = process.env.SYLVIA_KIOSK_RESTARTED === "1";

test.describe("kiosk browser", () => {
  test.skip(!process.env.SYLVIA_KIOSK_E2E || !kioskUrl, "Set SYLVIA_KIOSK_E2E and SYLVIA_KIOSK_URL to exercise the local kiosk.");
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "desktop", "The kiosk browser check runs once.");
  });

  test("keeps the receipt after the kiosk process restarts", async ({ page }) => {
    test.skip(!restarted, "This check runs after the Node process is started again.");
    await signIn(page, process.env.SYLVIA_KIOSK_LOGIN ?? "", process.env.SYLVIA_KIOSK_PASSWORD ?? "");
    await page.goto(`${kioskUrl}/stock/receive/`);
    await page.getByLabel("Find a stock product").fill("Browser crackers");
    await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 7");
  });

  test("runs the kiosk stock, attendance, closing, and session workflow", async ({ page }) => {
    test.skip(restarted, "The populated workflow runs before the process restart.");
    test.setTimeout(240000);
    const admin = process.env.SYLVIA_KIOSK_LOGIN ?? "";
    const staff = process.env.SYLVIA_KIOSK_STAFF ?? "";
    const password = process.env.SYLVIA_KIOSK_PASSWORD ?? "";
    await signIn(page, admin, password);
    await page.goto(`${kioskUrl}/inventory/new/`);
    await page.getByLabel("Product name").fill("Browser crackers");
    await page.getByRole("button", { name: "Save in the database" }).click();
    await expect(page.getByRole("heading", { name: "Browser crackers" })).toBeVisible();
    await page.goto(`${kioskUrl}/inventory/new/`);
    await page.getByLabel("Product name").fill("Hidden draft");
    await page.getByRole("button", { name: "Save in the database" }).click();
    await page.goto(`${kioskUrl}/inventory/`);
    const crackers = page.locator("form").filter({ hasText: "Browser crackers" });
    await crackers.getByRole("button", { name: "Approve draft" }).click();
    await expect(crackers.getByRole("button", { name: "Approve draft" })).toHaveCount(0);

    await page.goto(`${kioskUrl}/stocktakes/`);
    await pick(page, "Browser crackers");
    await page.getByLabel("Counted quantity").fill("4");
    await page.getByRole("button", { name: "Save count" }).click();
    await expect(page.getByRole("button", { name: /Browser crackers/ }).first()).toContainText("On hand: 4");

    await receive(page, "2", "browser delivery");
    await expect(page.getByRole("button", { name: /Browser crackers/ }).first()).toContainText("On hand: 6");
    await receive(page, "2", "browser delivery");
    await expect(page.getByRole("button", { name: /Browser crackers/ }).first()).toContainText("On hand: 8");
    await page.reload();
    await page.getByLabel("Find a stock product").fill("Browser crackers");
    await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 8");

    await page.goto(`${kioskUrl}/stock/production/`);
    await pick(page, "Browser crackers");
    await page.getByLabel("Quantity").fill("1");
    await page.getByLabel("Note").fill("finished pan");
    await page.getByRole("button", { name: "Record production" }).click();
    await page.goto(`${kioskUrl}/stock/receive/`);
    await page.getByLabel("Find a stock product").fill("Browser crackers");
    await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 9");

    const state = await page.request.get(`${kioskUrl}/api/state`);
    const body = await state.json() as { products: Array<{ id: string; name: string; onHand: number | null }> };
    const product = body.products.find((item) => item.name === "Browser crackers");
    expect(product?.onHand).toBe(9);
    await page.goto(`${kioskUrl}/inventory/details/?id=${product?.id}`);
    await page.getByLabel("Private cost").fill("8.00");
    await page.getByRole("button", { name: "Save cost" }).click();
    await expect(page.getByText("Cost saved.")).toBeVisible();
    await page.getByLabel("Alias").fill("Counter crackers");
    await page.getByRole("button", { name: "Save alias" }).click();
    await expect(page.getByText("not waiting to synchronize")).toBeVisible();
    await page.getByLabel("Pack factor").fill("6");
    await page.getByRole("button", { name: "Save unit" }).click();

    await signOut(page);
    await signIn(page, staff, password);
    const staffState = await page.request.get(`${kioskUrl}/api/state`);
    const staffBody = await staffState.text();
    expect(staffBody).not.toContain("Hidden draft");
    expect(staffBody).not.toContain("costCentavos");
    await page.goto(`${kioskUrl}/stocktakes/`);
    await pick(page, "Browser crackers");
    await page.getByLabel("Counted quantity").fill("5");
    await page.getByRole("button", { name: "Save count" }).click();
    await signOut(page);
    await signIn(page, admin, password);
    await page.goto(`${kioskUrl}/stocktakes/`);
    await expect(page.getByText("Recorded 9 · counted 5 · difference -4")).toBeVisible();
    await page.getByRole("button", { name: "Reject" }).click();
    await expect(page.getByText("difference -4")).toHaveCount(0);

    await signOut(page);
    await signIn(page, staff, password);
    await page.goto(`${kioskUrl}/stocktakes/`);
    await pick(page, "Browser crackers");
    await page.getByLabel("Counted quantity").fill("7");
    await page.getByRole("button", { name: "Save count" }).click();
    await signOut(page);
    await signIn(page, admin, password);
    await page.goto(`${kioskUrl}/stocktakes/`);
    await page.getByRole("button", { name: "Approve" }).click();
    await page.goto(`${kioskUrl}/stock/receive/`);
    await page.getByLabel("Find a stock product").fill("Browser crackers");
    await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 7");

    await page.goto(`${kioskUrl}/attendance/`);
    await page.getByRole("button", { name: "Clock in" }).click();
    await expect(page.getByText("On duty")).toBeVisible();
    await page.getByRole("button", { name: "Start break" }).click();
    await expect(page.getByText("On break")).toBeVisible();
    await page.getByRole("button", { name: "End break" }).click();
    await expect(page.getByText("On duty")).toBeVisible();
    await page.getByRole("button", { name: "Clock out" }).click();
    await expect(page.getByText("Off duty")).toBeVisible();
    await page.getByLabel("Shift to correct").selectOption({ index: 0 });
    const shift = page.getByLabel("Shift to correct");
    await shift.selectOption({ index: 0 });
    await page.getByLabel("Admin correction reason").fill("The written time was one minute late.");
    await page.getByRole("button", { name: "Save correction" }).click();
    await expect(page.locator("form").locator("p.text-terracotta")).toHaveCount(0);

    await page.goto(`${kioskUrl}/closing/`);
    await page.getByLabel("POS import reviewed or skipped with a note").click();
    await expect(page.getByLabel("POS import reviewed or skipped with a note")).toBeChecked();
    await page.getByLabel("Skip reason").fill("No file today");
    await expect(page.getByLabel("Skip reason")).toHaveValue("No file today");
    await page.getByLabel("Pending products noted").click();
    await expect(page.getByLabel("Pending products noted")).toBeChecked();
    await page.getByLabel("Spoilage noted").click();
    await expect(page.getByLabel("Spoilage noted")).toBeChecked();
    await page.getByLabel("Open shifts checked").click();
    await expect(page.getByLabel("Open shifts checked")).toBeChecked();
    await page.getByLabel("Backup noted for a later phase").click();
    await expect(page.getByLabel("Backup noted for a later phase")).toBeChecked();
    await page.getByRole("button", { name: "Finish closing" }).click();
    await expect(page.getByText("Day closed")).toBeVisible();
    await page.getByLabel("Reason for reopening").fill("The delivery was still outside.");
    await page.getByRole("button", { name: "Reopen day" }).click();
    await expect(page.getByText("Day open")).toBeVisible();

    for (const [folder, width, height] of [["1280x800", 1280, 800], ["768x1024", 768, 1024], ["360x800", 360, 800]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`${kioskUrl}/dashboard/`);
      await expect(page.getByText("Shop records")).toBeVisible();
      await shot(page, folder, "dashboard.png");
      await page.goto(`${kioskUrl}/stock/receive/`);
      await page.getByLabel("Find a stock product").fill("Browser crackers");
      await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 7");
      await shot(page, folder, "receive.png");
      await page.goto(`${kioskUrl}/stocktakes/`);
      await expect(page.getByRole("button", { name: /Browser crackers/ })).toContainText("On hand: 7");
      await shot(page, folder, "count.png");
      await page.goto(`${kioskUrl}/attendance/`);
      await expect(page.getByText("Off duty")).toBeVisible();
      await expect(page.getByLabel("Corrected clock in")).not.toHaveValue("");
      await shot(page, folder, "attendance.png");
      await page.goto(`${kioskUrl}/closing/`);
      await expect(page.getByLabel("POS import reviewed or skipped with a note")).toBeChecked();
      await expect(page.getByText("Loading the checklist")).toHaveCount(0);
      await shot(page, folder, "closing.png");
    }

    await page.getByRole("button", { name: "Lock" }).click();
    await expect(page.getByLabel("Unlock password")).toBeVisible();
    await expect(page.getByText("Browser crackers")).toHaveCount(0);
    await page.getByLabel("Unlock password").fill(password);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByText(/Saved on this computer\. \d+ events? are waiting to sync\./)).toBeVisible();
    await signOut(page);
    const signedOut = await page.request.get(`${kioskUrl}/api/state`);
    expect(signedOut.status()).toBe(401);
    const denied = await signedOut.text();
    expect(denied).not.toContain("Browser crackers");
    expect(denied).not.toContain("costCentavos");

    const dataDir = process.env.SYLVIA_DATA_DIR;
    if (dataDir) {
      const db = new Database(path.join(dataDir, "sylvia.sqlite"));
      const quantity = db.prepare("select quantity from stock_balances where product_id = ?").get(product?.id) as { quantity: number };
      const pending = db.prepare("select count(*) as n from outbox where status = 'pending'").get() as { n: number };
      const synced = db.prepare("select count(*) as n from outbox where status = 'synced'").get() as { n: number };
      db.close();
      expect(quantity.quantity).toBe(7);
      expect(pending.n).toBeGreaterThan(0);
      expect(synced.n).toBe(0);
    }
  });
});

async function signIn(page: Page, login: string, password: string) {
  await page.goto(`${kioskUrl}/login/`);
  await page.getByLabel("Login name").fill(login);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(/Saved on this computer\. \d+ events? are waiting to sync\./)).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: /Sign out/ }).click();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
}

async function pick(page: Page, name: string) {
  await page.getByLabel("Find a stock product").fill(name);
  await page.getByRole("button", { name: new RegExp(name) }).click();
}

async function receive(page: Page, quantity: string, note: string) {
  await page.goto(`${kioskUrl}/stock/receive/`);
  await pick(page, "Browser crackers");
  await page.getByLabel("Quantity received").fill(quantity);
  await page.getByLabel("Note").fill(note);
  await page.getByRole("button", { name: "Post receipt" }).click();
  await page.getByRole("dialog", { name: "Post this receipt?" }).getByRole("button", { name: "Post receipt" }).click();
}

async function shot(page: Page, folder: string, name: string) {
  const dir = path.join(process.cwd(), "review", "kiosk-screenshots", folder);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name), fullPage: true });
}
