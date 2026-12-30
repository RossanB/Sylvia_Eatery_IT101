import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";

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

function localStatus() {
  const parsed = JSON.parse(execFileSync("npx", ["supabase", "status", "-o", "json"], { encoding: "utf8", shell: true })) as {
    API_URL?: string;
    ANON_KEY?: string;
    SERVICE_ROLE_KEY?: string;
    DB_URL?: string;
  };
  if (!parsed.API_URL || !parsed.ANON_KEY || !parsed.SERVICE_ROLE_KEY || !parsed.DB_URL) {
    throw new Error("Local Supabase is not running.");
  }
  if (!parsed.API_URL.includes("127.0.0.1") && !parsed.API_URL.includes("localhost")) {
    throw new Error("Refusing a non-local API.");
  }
  return parsed as { API_URL: string; ANON_KEY: string; SERVICE_ROLE_KEY: string; DB_URL: string };
}

async function provision(kind: "staff" | "pending_device", label: string) {
  const env = localStatus();
  const email = `item51-browser-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomUUID();
  const created = await fetch(`${env.API_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: env.SERVICE_ROLE_KEY,
      authorization: `Bearer ${env.SERVICE_ROLE_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const body = await created.json() as { id?: string };
  if (!created.ok || !body.id) throw new Error("Synthetic browser identity was not created.");
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  try {
    if (kind === "staff") {
      const profile = await client.query(
        "insert into public.profiles (auth_user_id, role, display_name) values ($1, 'staff', $2) returning id",
        [body.id, label],
      );
      await client.query("insert into public.employees (profile_id) values ($1)", [profile.rows[0].id]);
      return { email, password, authUserId: body.id, profileId: profile.rows[0].id as string, deviceId: null as string | null };
    }
    const device = await client.query(
      "insert into public.kiosk_devices (auth_user_id, label, device_class, activation_state, origin_enabled) values ($1, $2, 'unclassified', 'pending', false) returning id",
      [body.id, label],
    );
    return { email, password, authUserId: body.id, profileId: null as string | null, deviceId: device.rows[0].id as string };
  } finally {
    await client.end();
  }
}

async function signIn(email: string, password: string) {
  const env = localStatus();
  const response = await fetch(`${env.API_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: env.ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json() as { access_token?: string };
  if (!response.ok || !body.access_token) throw new Error("Synthetic device sign-in failed.");
  return body.access_token;
}

async function rpc(token: string, name: string, body: Record<string, unknown>) {
  const env = localStatus();
  const response = await fetch(`${env.API_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: env.ANON_KEY,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function db<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
  const env = localStatus();
  const client = new pg.Client({ connectionString: env.DB_URL });
  await client.connect();
  try {
    const result = await client.query(sql, params);
    return result.rows as T[];
  } finally {
    await client.end();
  }
}

async function signInPage(page: Page, email: string, password: string) {
  await page.goto("/login/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Shop day" })).toBeVisible();
}

function createPanel(page: Page) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: "Create a registration" }) });
}

async function createRegistration(page: Page, label: string, profileId: string, deviceClass?: string) {
  const form = createPanel(page);
  await form.getByLabel("Device name").fill(label);
  await form.getByLabel("Person").selectOption(profileId);
  if (deviceClass) await form.getByLabel("Phone class").selectOption(deviceClass);
  await form.getByRole("button", { name: "Create registration" }).click();
}

const { email, password } = browserAccount();

test("hosted administrator registration lifecycle and mobile reachability", async ({ page }, testInfo) => {
  test.setTimeout(180000);
  test.skip(process.env.SYLVIA_LOCAL_E2E !== "1" || !email || !password, "Local integration runs only against the local export.");
  test.skip(testInfo.project.name !== "desktop", "The desktop project walks the device lifecycle.");

  const staff = await provision("staff", "Browser cashier");
  const phone = await provision("pending_device", "Browser pending phone");
  await signInPage(page, email, password);
  await page.goto("/devices/");
  await expect(page.getByRole("heading", { name: "Devices", exact: true })).toBeVisible();

  await createRegistration(page, "Browser staff phone", staff.profileId!, "staff_android");
  await expect(page.getByText("Registration created. The phone still needs to claim the pairing code within 15 minutes.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Pairing code" })).toBeVisible();
  const created = await db<{ id: string; status: string; pairing_code_hash: string | null }>(
    "select id, status, pairing_code_hash from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser staff phone"],
  );
  expect(created[0]?.status).toBe("pending");
  expect(created[0]?.pairing_code_hash).toBeTruthy();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  await expect(page.getByRole("heading", { name: "Pairing code" })).toHaveCount(0);
  await expect(page.getByText("Browser staff phone")).toBeVisible();
  await expect(page.getByText("The phone has not claimed this registration yet.")).toBeVisible();
  await expect(page.getByText(/Pairing code expires/)).toBeVisible();

  await createRegistration(page, "Browser claimed phone", staff.profileId!);
  await expect(page.getByRole("heading", { name: "Pairing code" })).toBeVisible();
  const claimedRequest = await db<{ id: string }>(
    "select id from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser claimed phone"],
  );
  const codeRow = await page.locator("p.font-display.text-3xl").innerText();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const phoneToken = await signIn(phone.email, phone.password);
  const claimed = await rpc(phoneToken, "claim_device_registration", { p_pairing_code: codeRow.trim() });
  expect(claimed.ok).toBe(true);
  await page.reload();
  await expect(page.getByText("Browser claimed phone")).toBeVisible();
  await expect(page.getByText("The phone has claimed this registration.")).toBeVisible();
  const claimedCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser claimed phone" });
  await claimedCard.getByRole("button", { name: "Approve phone" }).click();
  await page.getByRole("button", { name: "Approve phone" }).last().click();
  await expect(page.getByText("Browser claimed phone is approved. This staff phone can record authorized employee work after it reconnects.")).toBeVisible();
  const approved = await db<{ status: string; activation_state: string; origin_enabled: boolean }>(
    `select requests.status, devices.activation_state, devices.origin_enabled
     from public.device_registration_requests requests
     join public.kiosk_devices devices on devices.id = requests.device_id
     where requests.id = $1`,
    [claimedRequest[0].id],
  );
  expect(approved[0]?.status).toBe("approved");
  expect(approved[0]?.activation_state).toBe("active");
  expect(approved[0]?.origin_enabled).toBe(true);

  await createRegistration(page, "Browser cancel phone", staff.profileId!);
  await expect(page.getByText("Browser cancel phone")).toBeVisible();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const cancelCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser cancel phone" });
  await cancelCard.getByRole("button", { name: "Cancel registration" }).click();
  await page.getByRole("button", { name: "Cancel registration" }).last().click();
  await expect(page.getByText("Browser cancel phone was cancelled. That pairing code cannot be used again.")).toBeVisible();
  const cancelled = await db<{ status: string }>(
    "select status from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser cancel phone"],
  );
  expect(cancelled[0]?.status).toBe("cancelled");

  await createRegistration(page, "Browser refuse phone", staff.profileId!);
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const refuseCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser refuse phone" });
  await refuseCard.getByRole("button", { name: "Refuse registration" }).click();
  await page.getByRole("button", { name: "Refuse registration" }).last().click();
  await expect(page.getByText("Browser refuse phone was refused. That pairing code cannot be used again.")).toBeVisible();
  const refused = await db<{ status: string }>(
    "select status from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser refuse phone"],
  );
  expect(refused[0]?.status).toBe("refused");

  const deviceCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser claimed phone" });
  await deviceCard.getByRole("button", { name: "Disable" }).click();
  await page.getByRole("button", { name: "Disable phone" }).click();
  await expect(page.getByText("Browser claimed phone is disabled. It cannot load shop records.")).toBeVisible();
  const disabled = await db<{ activation_state: string }>(
    "select activation_state from public.kiosk_devices where id = $1",
    [phone.deviceId],
  );
  expect(disabled[0]?.activation_state).toBe("disabled");

  await createRegistration(page, "Browser revoke phone", staff.profileId!);
  const revokeCode = await page.locator("p.font-display.text-3xl").innerText();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const revokePhone = await provision("pending_device", "Browser revoke pending");
  const revokeToken = await signIn(revokePhone.email, revokePhone.password);
  expect((await rpc(revokeToken, "claim_device_registration", { p_pairing_code: revokeCode.trim() })).ok).toBe(true);
  await page.reload();
  const revokePending = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser revoke phone" });
  await revokePending.getByRole("button", { name: "Approve phone" }).click();
  await page.getByRole("button", { name: "Approve phone" }).last().click();
  await expect(page.getByText("Browser revoke phone is approved. This staff phone can record authorized employee work after it reconnects.")).toBeVisible();
  const revokeCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser revoke phone" });
  await revokeCard.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke device" }).click();
  await expect(page.getByText("Browser revoke phone is revoked.")).toBeVisible();
  const revoked = await db<{ revoked_at: string | null; activation_state: string }>(
    "select revoked_at, activation_state from public.kiosk_devices where id = $1",
    [revokePhone.deviceId],
  );
  expect(revoked[0]?.revoked_at).toBeTruthy();
  expect(revoked[0]?.activation_state).toBe("disabled");

  await createRegistration(page, "Browser replace phone", staff.profileId!);
  const replaceCode = await page.locator("p.font-display.text-3xl").innerText();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const replacePhone = await provision("pending_device", "Browser replace pending");
  const replaceToken = await signIn(replacePhone.email, replacePhone.password);
  expect((await rpc(replaceToken, "claim_device_registration", { p_pairing_code: replaceCode.trim() })).ok).toBe(true);
  await page.reload();
  const replacePending = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser replace phone" });
  await replacePending.getByRole("button", { name: "Approve phone" }).click();
  await page.getByRole("button", { name: "Approve phone" }).last().click();
  await expect(page.getByText("Browser replace phone is approved. This staff phone can record authorized employee work after it reconnects.")).toBeVisible();
  const replaceCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser replace phone" });
  await replaceCard.getByLabel("Replacement name").fill("Browser replacement phone");
  await replaceCard.getByRole("button", { name: "Replace phone" }).click();
  await page.getByRole("button", { name: "Replace phone" }).last().click();
  await expect(page.getByText("Browser replace phone is revoked. Give the pairing code to the replacement phone.")).toBeVisible();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const replaced = await db<{ revoked_at: string | null }>(
    "select revoked_at from public.kiosk_devices where id = $1",
    [replacePhone.deviceId],
  );
  expect(replaced[0]?.revoked_at).toBeTruthy();
  const replacement = await db<{ status: string }>(
    "select status from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser replacement phone"],
  );
  expect(replacement[0]?.status).toBe("pending");

  await createRegistration(page, "Browser mobile approve phone", staff.profileId!);
  const mobileApproveCode = await page.locator("p.font-display.text-3xl").innerText();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const mobileApprovePhone = await provision("pending_device", "Browser mobile approve pending");
  const mobileApproveToken = await signIn(mobileApprovePhone.email, mobileApprovePhone.password);
  expect((await rpc(mobileApproveToken, "claim_device_registration", { p_pairing_code: mobileApproveCode.trim() })).ok).toBe(true);

  await createRegistration(page, "Browser mobile cancel phone", staff.profileId!);
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  await createRegistration(page, "Browser mobile refuse phone", staff.profileId!);
  await page.getByRole("button", { name: "Hide pairing code" }).click();

  await createRegistration(page, "Browser mobile active phone", staff.profileId!);
  const mobileActiveCode = await page.locator("p.font-display.text-3xl").innerText();
  await page.getByRole("button", { name: "Hide pairing code" }).click();
  const mobileActivePhone = await provision("pending_device", "Browser mobile active pending");
  const mobileActiveToken = await signIn(mobileActivePhone.email, mobileActivePhone.password);
  expect((await rpc(mobileActiveToken, "claim_device_registration", { p_pairing_code: mobileActiveCode.trim() })).ok).toBe(true);
  const mobileActiveRequest = await db<{ id: string }>(
    "select id from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser mobile active phone"],
  );
  expect((await rpc(await signIn(email, password), "admin_approve_device_registration", {
    p_request_id: mobileActiveRequest[0].id,
    p_device_class: "staff_android",
    p_profile_id: staff.profileId,
  })).ok).toBe(true);

  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/devices/");
  const nav = page.getByRole("navigation", { name: "Mobile" });
  await expect(nav).toBeVisible();
  const requiredControls = [
    { name: "Create registration", locator: page.getByRole("button", { name: "Create registration" }) },
    { name: "Approve phone", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile approve phone" }).getByRole("button", { name: "Approve phone" }) },
    { name: "Cancel registration", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile cancel phone" }).getByRole("button", { name: "Cancel registration" }) },
    { name: "Refuse registration", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile refuse phone" }).getByRole("button", { name: "Refuse registration" }) },
    { name: "Disable", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile active phone" }).getByRole("button", { name: "Disable" }) },
    { name: "Revoke", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile active phone" }).getByRole("button", { name: "Revoke" }) },
    { name: "Replace phone", locator: page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile active phone" }).getByRole("button", { name: "Replace phone" }) },
  ];
  for (const control of requiredControls) {
    await expect(control.locator, `${control.name} is missing at 360px`).toHaveCount(1);
    await control.locator.scrollIntoViewIfNeeded();
    await expect(control.locator).toBeVisible();
    const box = await control.locator.boundingBox();
    const navBox = await nav.boundingBox();
    expect(box && navBox && box.y + box.height <= navBox.y + 1, `${control.name} is covered by the mobile navigation`).toBeTruthy();
  }

  const mobileCancelCard = page.locator("div.grid.gap-2.border-t").filter({ hasText: "Browser mobile cancel phone" });
  await mobileCancelCard.getByRole("button", { name: "Cancel registration" }).click();
  await page.getByRole("button", { name: "Cancel registration" }).last().click();
  await expect(page.getByText("Browser mobile cancel phone was cancelled. That pairing code cannot be used again.")).toBeVisible();
  const cancelledMobile = await db<{ status: string }>(
    "select status from public.device_registration_requests where label = $1 order by created_at desc limit 1",
    ["Browser mobile cancel phone"],
  );
  expect(cancelledMobile[0]?.status).toBe("cancelled");
});
