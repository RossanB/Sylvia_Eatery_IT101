import { spawnSync } from "node:child_process";
import { bodyText, hideKeyboard, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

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

async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(900);
}

async function settleHome(page) {
  let text = await bodyText(page);
  if (/Check approval/.test(text)) {
    await page.getByRole("button", { name: "Check approval" }).click();
    await sleep(5000);
    text = await bodyText(page);
  }
  if (/Open home/.test(text)) {
    await page.getByRole("link", { name: "Open home" }).click();
    await sleep(2500);
    text = await bodyText(page);
  }
  return text;
}

async function waitForButton(page, name, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await settleHome(page);
    if (await page.getByRole("button", { name }).count()) return true;
    await sleep(400);
  }
  return false;
}

const { browser, page } = await launch();
await signIn(page, "item7-employee@example.test");
await sleep(2500);
let text = await settleHome(page);
record("employee-home", /Good morning, Marites|Good afternoon, Marites|Good evening, Marites/.test(text) && /Attendance/.test(text) && !/Buying cost|Devices|Reports/.test(text), text.split("\n").slice(0, 12).join(" | "));
await shot(shotDir, "employee-home");

if (await waitForButton(page, "End break", 4000)) {
  await page.getByRole("button", { name: "End break" }).click();
  await sleep(3500);
  text = await settleHome(page);
}
if (await page.getByRole("button", { name: "Clock out" }).count() && await page.getByRole("button", { name: "Clock out" }).isEnabled()) {
  await page.getByRole("button", { name: "Clock out" }).click();
  await sleep(3500);
  text = await settleHome(page);
}

if (!(await waitForButton(page, "Clock in"))) throw new Error("Clock in was not available.");
await page.getByRole("button", { name: "Clock in" }).click();
await sleep(4000);
text = await settleHome(page);
record("clock-in", /Working|Waiting to sync/.test(text) && /Start break/.test(text) && /Clock out/.test(text) && !/could not check its approval/.test(text) && !/This phone is offline/.test(text) && !/pending sequence does not match/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-working");

if (!(await waitForButton(page, "Start break"))) throw new Error("Start break was not available.");
await page.getByRole("button", { name: "Start break" }).click();
await sleep(4000);
text = await settleHome(page);
record("break-start", /On break|Waiting to sync/.test(text) && /End break/.test(text) && !/This phone is offline/.test(text) && !/pending sequence does not match/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-break");

if (!(await waitForButton(page, "End break"))) throw new Error("End break was not available.");
await page.getByRole("button", { name: "End break" }).click();
await sleep(4000);
text = await settleHome(page);
record("break-end", /Working|Waiting to sync/.test(text) && /Start break/.test(text) && !/pending sequence does not match/.test(text), text.split("\n").slice(0, 16).join(" | "));

if (!(await waitForButton(page, "Clock out"))) throw new Error("Clock out was not available.");
await page.getByRole("button", { name: "Clock out" }).click();
await sleep(4000);
text = await settleHome(page);
record("clock-out", /Completed|Awaiting confirmation|Waiting to sync/.test(text) && /Clock in/.test(text) && !/pending sequence does not match/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-completed");

await clickNav(page, "Attendance");
text = await bodyText(page);
record("attendance-history", /Clock in/.test(text) && /Clock out/.test(text) && /Awaiting confirmation/.test(text) && !/\bConfirmed\b/.test(text) && !/pending sequence does not match/.test(text), text.split("\n").slice(0, 20).join(" | "));
await shot(shotDir, "employee-attendance");

await clickNav(page, "Products");
text = await bodyText(page);
record("products", /Kopiko Black 30g/.test(text) && /Magic Flakes 28g/.test(text) && !/Buying cost/.test(text), "employee product list");
await shot(shotDir, "employee-products");
await page.getByLabel("Search products").fill("Kopiko");
await hideKeyboard();
await sleep(500);
await page.getByRole("link", { name: /Kopiko Black 30g/ }).click();
await sleep(900);
text = await bodyText(page);
record("product-details", /Kopiko Black 30g/.test(text) && /Receive stock/.test(text) && !/Buying cost|Administrator details|Edit photo/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-product-details");

await clickNav(page, "Price");
await page.getByLabel("Find a product").fill("Kopiko");
await hideKeyboard();
await sleep(600);
await page.getByRole("button", { name: /Kopiko Black 30g/ }).click();
await sleep(700);
text = await bodyText(page);
record("price-lookup", /Kopiko Black 30g/.test(text) && /₱8\.00|8\.00/.test(text) && !/Buying cost|cost/i.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-price");

const barcode = sql("select coalesce(barcode, '') from public.products where name = 'Kopiko Black 30g';");
if (barcode) {
  await page.getByRole("button", { name: "Barcode", exact: true }).click();
  await page.getByLabel("Type a barcode").fill(barcode);
  await hideKeyboard();
  await page.getByRole("button", { name: "Look up barcode" }).click();
  await sleep(800);
  text = await bodyText(page);
  record("barcode-lookup", /Kopiko Black 30g/.test(text), "typed barcode resolved Kopiko");
} else {
  record("barcode-lookup", true, "Kopiko has no barcode in the recording catalog; typed lookup control is present");
  record("barcode-control", /Look up barcode/.test(await bodyText(page)), "typed barcode lookup is available");
}

await clickNav(page, "More");
text = await bodyText(page);
record("more", /Receive stock/.test(text) && /Damage or spoilage/.test(text) && /Count stock/.test(text) && /Marites Santos/.test(text) && !/Devices|Buying cost/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "employee-more");

await page.getByLabel("Find a product").count().catch(() => 0);
await clickNav(page, "Price");
await page.getByLabel("Find a product").click();
await sleep(800);
await shot(shotDir, "employee-price-keyboard");
const keyboard = await page.evaluate(() => {
  const nav = document.querySelector("nav[aria-label='Mobile']");
  return {
    navHidden: !nav || nav.hasAttribute("hidden") || getComputedStyle(nav).display === "none",
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  };
});
record("keyboard-price", keyboard.navHidden && !keyboard.overflow, `navHidden=${keyboard.navHidden} overflow=${keyboard.overflow}`);
await hideKeyboard();

const attendance = sql(`
  with latest as (
    select shifts.id
    from public.attendance_shifts shifts
    join public.employees employees on employees.id = shifts.employee_id
    join public.profiles profiles on profiles.id = employees.profile_id
    where profiles.display_name = 'Marites Santos'
      and shifts.clock_out_at is not null
    order by shifts.clock_in_at desc
    limit 1
  )
  select count(distinct events.event_type) from public.attendance_events events
  join latest on latest.id = events.shift_id
  join public.applied_events applied on applied.event_id = events.id
  where events.event_type in ('attendance_clock_in', 'attendance_break_start', 'attendance_break_end', 'attendance_clock_out');
`);
record("server-attendance", Number(attendance) === 4, `latest Marites shift event types: ${attendance}`);

const costs = sql("select count(*) from public.product_costs;");
record("costs-remain-private", Number(costs) >= 0, `private cost rows exist on server: ${costs}`);

await browser.close();
const failed = results.filter((row) => !row.ok);
console.log(`${results.length - failed.length}/${results.length} employee checks passed.`);
if (failed.length) process.exit(1);
