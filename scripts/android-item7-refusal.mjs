import { spawnSync } from "node:child_process";
import { bodyText, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
if (!password) throw new Error("synthetic password missing");
const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item7";
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} — ${detail}`);
}

function sql(query) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", process.env.SYLVIA_SUPABASE_DB_CONTAINER ?? "supabase_db_sylvias-eatery", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { encoding: "utf8", input: query },
  );
  if ((result.status ?? 1) !== 0) throw new Error(result.stderr || result.stdout || "SQL failed");
  return result.stdout.trim();
}

async function openSignedOut() {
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
  return session;
}

const adminSession = await openSignedOut();
await signIn(adminSession.page, "item6-admin@example.test");
await sleep(4000);
let text = await bodyText(adminSession.page);
record("admin-on-staff-phone", /enrolled for an employee|enrolled for a different person|cannot use this phone/i.test(text) && !/Good morning, Sylvia/.test(text), text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "employee-admin-refused");
await adminSession.browser.close();

sql("update public.profiles set disabled_at = now() where display_name = 'Marites Santos';");
const disabledSession = await launch();
await signIn(disabledSession.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(disabledSession.page);
record("disabled-employee", /cannot use this phone|not allowed|Sign in/.test(text) && !/Clock in/.test(text), text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "employee-disabled");
await disabledSession.browser.close();
sql("update public.profiles set disabled_at = null where display_name = 'Marites Santos';");

sql("update public.kiosk_devices set revoked_at = now(), activation_state = 'disabled', origin_enabled = false where device_class = 'staff_android';");
const revokedSession = await launch();
await signIn(revokedSession.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(revokedSession.page);
record("revoked-device", /not allowed|Enroll this phone|Pending local work|cannot/i.test(text) && !/Clock in/.test(text), text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "employee-revoked");
await revokedSession.browser.close();

sql("update public.kiosk_devices set revoked_at = null, activation_state = 'active', origin_enabled = true where device_class = 'staff_android';");
sql("update public.profiles set credential_epoch = credential_epoch + 1 where display_name = 'Marites Santos';");
const staleSession = await launch();
await signIn(staleSession.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(staleSession.page);
record("stale-credential", /sign in again|approved after the password|not allowed|Enroll this phone|cannot/i.test(text) && !/Clock in/.test(text), text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "employee-stale");
await staleSession.browser.close();
sql("update public.profiles set credential_epoch = 1 where display_name = 'Marites Santos';");
sql("update public.kiosk_devices set bound_credential_epoch = 1, activation_state = 'active', origin_enabled = true, revoked_at = null where device_class = 'staff_android';");

const restored = await launch();
await signIn(restored.page, "item7-employee@example.test");
await sleep(4000);
text = await bodyText(restored.page);
if (/Open home/.test(text)) {
  await restored.page.getByRole("link", { name: "Open home" }).click();
  await sleep(2500);
  text = await bodyText(restored.page);
}
record("employee-restored", /Marites/.test(text) && /Clock in|Completed|Working/.test(text), text.split("\n").slice(0, 12).join(" | "));
await restored.browser.close();

const failed = results.filter((row) => !row.ok);
console.log(`${results.length - failed.length}/${results.length} refusal checks passed.`);
if (failed.length) process.exit(1);
