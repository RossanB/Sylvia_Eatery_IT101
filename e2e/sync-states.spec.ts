import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import pg from "pg";

const kioskUrl = process.env.SYLVIA_KIOSK_URL ?? "";
const dataDir = process.env.SYLVIA_DATA_DIR ?? "";
const productId = process.env.SYLVIA_SYNC_PRODUCT_ID ?? "";
const deviceId = process.env.SYLVIA_SYNC_DEVICE_ID ?? "";

function localDatabaseUrl(): string {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as { DB_URL?: string };
  if (!parsed.DB_URL || !/@(127\.0\.0\.1|localhost)[:/]/.test(parsed.DB_URL)) throw new Error("Local Supabase is not running.");
  return parsed.DB_URL;
}

function localApi(): { API_URL: string; ANON_KEY: string } {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as { API_URL?: string; ANON_KEY?: string };
  if (!parsed.API_URL || !parsed.ANON_KEY || (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost"))) throw new Error("Local Supabase is not running.");
  return { API_URL: parsed.API_URL, ANON_KEY: parsed.ANON_KEY };
}

function localVersion(): number {
  const db = new Database(path.join(dataDir, "sylvia.sqlite"));
  const row = db.prepare("select record_version as version, selling_price_centavos as cents from products where id = ?").get(productId) as { version: number; cents: number | null };
  db.close();
  return row.version;
}

async function capture(page: Page, name: string, ready: () => Promise<void>) {
  for (const [width, height] of [[1280, 800], [768, 1024], [360, 800]] as const) {
    await page.setViewportSize({ width, height });
    await ready();
    const dir = path.join(process.cwd(), "review", "sync-screenshots", `${width}x${height}`);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
  }
}

test("captures pending sync, a completed sync, a remote price, a held conflict, and a fencing hold", async ({ page }, testInfo) => {
  test.skip(process.env.SYLVIA_SYNC_E2E !== "1" || !kioskUrl || !dataDir || !productId || !deviceId, "Sync screenshots run from the sync browser workflow.");
  test.skip(testInfo.project.name !== "desktop", "The desktop project walks every representative width.");
  test.setTimeout(270000);
  const login = process.env.SYLVIA_KIOSK_LOGIN ?? "";
  const password = process.env.SYLVIA_KIOSK_PASSWORD ?? "";
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${kioskUrl}/login/`);
    await page.getByLabel("Login name").fill(login);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText(/Saved on this computer\. \d+ events? are waiting to sync\./)).toBeVisible();

    await page.goto(`${kioskUrl}/stock/receive/`);
    await page.getByLabel("Find a stock product").fill("Sync crackers");
    await page.getByRole("button", { name: /Sync crackers/ }).click();
    await page.getByLabel("Quantity received").fill("2");
    await page.getByLabel("Note").fill("Synthetic delivery");
    await page.getByRole("button", { name: "Post receipt" }).click();
    await page.getByRole("dialog", { name: "Post this receipt?" }).getByRole("button", { name: "Post receipt" }).click();
    await page.goto(`${kioskUrl}/sync/`);
    await capture(page, "pending-events", async () => {
      await expect(page.getByText("1 event is waiting to sync.").first()).toBeVisible();
    });

    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await capture(page, "sync-success", async () => {
      await expect(page.getByText("0 events are waiting to sync.").first()).toBeVisible();
      await expect(page.getByText(/Last success /).first()).toBeVisible();
    });

    const version = localVersion();
    await client.query("begin");
    const updated = await client.query(
      "update public.products set selling_price_centavos = 3000, record_version = record_version + 1, updated_at = now() where id = $1 and record_version = $2",
      [productId, version],
    );
    if (updated.rowCount !== 1) throw new Error("The cloud price was not updated.");
    await client.query(
      `select app_private.enqueue_command(
        'price_change',
        jsonb_build_object(
          'representation', 'versioned_patch',
          'payload_version', 1,
          'product_id', $1::uuid,
          'old_centavos', 2500,
          'new_centavos', 3000,
          'base_version', $2::bigint,
          'record_version', $2::bigint + 1
        ),
        $2::bigint,
        1
      )`,
      [productId, version],
    );
    await client.query("commit");
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByText("0 events are waiting to sync.").first()).toBeVisible();
    await page.goto(`${kioskUrl}/inventory/details/?id=${productId}`);
    await capture(page, "remote-price", async () => {
      await expect(page.getByRole("heading", { name: "Sync crackers" })).toBeVisible();
      await expect(page.getByText("₱30.00", { exact: true })).toBeVisible();
    });
    expect(localVersion()).toBe(version + 1);

    await client.query(
      `select app_private.enqueue_command(
        'price_change',
        jsonb_build_object(
          'representation', 'versioned_patch',
          'payload_version', 1,
          'product_id', $1::uuid,
          'old_centavos', 3000,
          'new_centavos', 1800,
          'base_version', 99,
          'record_version', 100
        ),
        99,
        1
      )`,
      [productId],
    );
    await page.goto(`${kioskUrl}/sync/`);
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await capture(page, "conflict-held", async () => {
      await expect(page.getByText("A conflict is waiting.").first()).toBeVisible();
      await expect(page.getByText("Sync crackers").first()).toBeVisible();
      await expect(page.getByText(/Selling price/).first()).toBeVisible();
      await expect(page.getByText("This conflict stays held until the local records and the cloud sequence agree.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Reverse the local records for this void" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Correct the local record and retry" })).toBeDisabled();
    });
    expect(localVersion()).toBe(version + 1);
    await page.getByLabel("Reason").fill("Use the remote shelf price");
    await page.getByRole("button", { name: "Apply the remote record" }).click();
    await capture(page, "reconciliation-success", async () => {
      await expect(page.getByText("The remote record was applied.")).toBeVisible();
    });

    await page.goto(`${kioskUrl}/stock/receive/`);
    await page.getByLabel("Find a stock product").fill("Sync crackers");
    await page.getByRole("button", { name: /Sync crackers/ }).click();
    await page.getByLabel("Quantity received").fill("1");
    await page.getByLabel("Note").fill("Voided delivery");
    await page.getByRole("button", { name: "Post receipt" }).click();
    await page.getByRole("dialog", { name: "Post this receipt?" }).getByRole("button", { name: "Post receipt" }).click();
    await expect(page.getByLabel("Quantity received")).toHaveValue("");
    const posted = new Database(path.join(dataDir, "sylvia.sqlite"));
    const pendingReceipt = posted.prepare(`select stock_movements.id as movement_id, outbox.event_id as event_id, outbox.device_seq as device_seq
      from stock_movements join outbox on outbox.event_id = stock_movements.event_id
      where outbox.event_type = 'stock_receipt' and outbox.status = 'pending' and stock_movements.product_id = ?
      order by outbox.device_seq desc limit 1`).get(productId) as { movement_id: string; event_id: string; device_seq: number };
    const generation = (posted.prepare("select generation from device_state where id = 1").get() as { generation: number }).generation;
    posted.close();
    await client.query("begin");
    await client.query("select set_config('app.stock_write', 'on', true)");
    await client.query(
      "insert into public.stock_movements (id, product_id, event_id, movement_type, quantity, direction, affects_balance) values ($1, $2, $3, 'note', 0, 'note', false)",
      [pendingReceipt.movement_id, productId, crypto.randomUUID()],
    );
    await client.query("commit");
    await page.goto(`${kioskUrl}/sync/`);
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await expect.poll(() => {
      const probe = new Database(path.join(dataDir, "sylvia.sqlite"));
      const row = probe.prepare("select status from outbox where event_id = ?").get(pendingReceipt.event_id) as { status: string } | undefined;
      probe.close();
      return row?.status;
    }).toBe("rejected");
    const api = localApi();
    const adminEmail = process.env.SYLVIA_SYNC_ADMIN_EMAIL ?? "";
    const tokenResponse = await fetch(`${api.API_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: api.ANON_KEY, authorization: `Bearer ${api.ANON_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password }),
    });
    const access = ((await tokenResponse.json()) as { access_token?: string }).access_token ?? "";
    const voided = await fetch(`${api.API_URL}/rest/v1/rpc/admin_void_sequence`, {
      method: "POST",
      headers: { apikey: api.ANON_KEY, authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({ p_device_id: deviceId, p_generation: generation, p_seq: pendingReceipt.device_seq, p_reason: "The screenshot delivery collided." }),
    });
    const voidBody = await voided.json() as { ok?: boolean };
    expect(voidBody.ok).toBe(true);
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await capture(page, "void-held", async () => {
      await expect(page.getByText("The cloud voided this event. The local stock change stays until you reverse it.")).toBeVisible();
      await expect(page.getByLabel("Replacement quantity")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Correct the local record and retry" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Apply the remote record" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Reverse the local records for this void" })).toBeDisabled();
      await expect(page.getByLabel("Reason")).toHaveValue("");
    });
    await page.getByLabel("Reason").fill("The delivery was voided");
    await expect(page.getByRole("button", { name: "Reverse the local records for this void" })).toBeEnabled();
    await page.getByRole("button", { name: "Reverse the local records for this void" }).click();
    await capture(page, "void-reversed", async () => {
      await expect(page.getByText("The local records were reversed.")).toBeVisible();
    });

    await client.query(
      `select app_private.enqueue_command(
        'attendance_correction',
        jsonb_build_object('shift_id', gen_random_uuid(), 'reason', 'Synthetic held correction'),
        null,
        2
      )`,
    );
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await capture(page, "reconciliation-held", async () => {
      await expect(page.getByText("This attendance change is not reversed from this screen. It stays held.")).toBeVisible();
      await expect(page.getByLabel("Reason")).toHaveValue("");
      await expect(page.getByRole("button", { name: "Apply the remote record" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Reverse the local records for this void" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Correct the local record and retry" })).toBeDisabled();
      await expect(page.getByText("The remote record was applied.")).toHaveCount(0);
    });
    await capture(page, "conflict-form", async () => {
      await expect(page.getByText("This attendance change is not reversed from this screen. It stays held.")).toBeVisible();
      await expect(page.getByLabel("Reason")).toHaveValue("");
      await expect(page.getByText("Use the remote shelf price")).toHaveCount(0);
      await expect(page.getByText("The delivery was voided")).toHaveCount(0);
    });

    const priceDb = new Database(path.join(dataDir, "sylvia.sqlite"));
    const priceSeq = (priceDb.prepare("select coalesce(max(device_seq), 0) + 1 as n from outbox").get() as { n: number }).n;
    priceDb.prepare("insert into outbox (event_id, operation_id, device_seq, event_type, payload_version, payload, created_at, status) values ('zero-price-shot', 'zero-price-shot', ?, 'price_change', 2, ?, '2026-12-19T00:00:00.000Z', 'rejected')").run(priceSeq, JSON.stringify({ event_id: "zero-price-shot", type: "price_change", device_seq: priceSeq, payload: { product_id: productId, centavos: 2500, confirm_zero: false } }));
    priceDb.prepare("insert into sync_conflicts (id, event_id, record_id, reason, local_value, status, created_at) values ('zero-price-shot', 'zero-price-shot', ?, 'version', '{}', 'open', '2026-12-19T00:00:00.000Z')").run(productId);
    priceDb.close();
    await page.goto(`${kioskUrl}/sync/`);
    const priceCard = page.locator("div.border-t").filter({ hasText: "Replacement selling price in centavos" });
    await priceCard.getByLabel("Replacement selling price in centavos").fill("0");
    await priceCard.getByRole("checkbox", { name: "Confirm a zero selling price" }).check();
    await capture(page, "zero-price", async () => {
      await expect(priceCard.getByRole("checkbox", { name: "Confirm a zero selling price" })).toBeChecked();
    });
    await priceCard.getByLabel("Replacement selling price in centavos").fill("2500");
    await expect(priceCard.getByRole("checkbox", { name: "Confirm a zero selling price" })).toHaveCount(0);
    await priceCard.getByLabel("Replacement selling price in centavos").fill("0");
    await expect(priceCard.getByRole("checkbox", { name: "Confirm a zero selling price" })).not.toBeChecked();
    await priceCard.getByLabel("Reason").fill("Confirm the displayed price");
    await priceCard.getByLabel("Replacement selling price in centavos").fill("10000000000");
    await expect(priceCard.getByRole("button", { name: "Correct the local record and retry" })).toBeDisabled();
    await priceCard.getByLabel("Replacement selling price in centavos").fill("1000000000");
    await expect(priceCard.getByRole("button", { name: "Correct the local record and retry" })).toBeEnabled();
    const removePrice = new Database(path.join(dataDir, "sylvia.sqlite"));
    removePrice.prepare("delete from sync_conflicts where id = 'zero-price-shot'").run();
    removePrice.prepare("delete from outbox where event_id = 'zero-price-shot'").run();
    removePrice.close();
    await page.goto(`${kioskUrl}/sync/`);
    await expect(page.getByLabel("Replacement selling price in centavos")).toHaveCount(0);

    await client.query("update public.kiosk_devices set generation = generation + 1 where id = $1", [deviceId]);
    await page.locator("main").getByRole("button", { name: "Sync now" }).click();
    await capture(page, "fencing-hold", async () => {
      await expect(page.getByText("This kiosk is in a fencing hold. Pending events stay here until they are reconciled.").first()).toBeVisible();
    });
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
});
