import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { bodyText, hideKeyboard, launch, shot, signIn, sleep, adbRun } from "./android-item7-cdp.mjs";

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

function kopikoQty() {
  return sql("select coalesce(stock_balances.quantity::text, 'null') from public.products left join public.stock_balances on stock_balances.product_id = products.id where products.name = 'Kopiko Black 30g';");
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

async function clickNav(page, label) {
  await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: label, exact: true }).click();
  await sleep(900);
}

async function openReceive(page) {
  await clickNav(page, "Home");
  await page.getByRole("link", { name: "Receive stock" }).click();
  await sleep(1200);
}

async function openRemove(page) {
  await clickNav(page, "More");
  await page.getByRole("link", { name: "Damage or spoilage" }).click();
  await sleep(1200);
}

async function openCount(page) {
  await clickNav(page, "More");
  await page.getByRole("link", { name: "Count stock" }).click();
  await sleep(1200);
}

async function pickProduct(page, name) {
  await page.getByLabel("Find a stock product").fill(name);
  await hideKeyboard();
  await sleep(400);
  await page.getByRole("button", { name: new RegExp(name) }).first().click();
  await sleep(500);
}

async function confirm(page, label) {
  await page.getByRole("button", { name: label, exact: true }).last().click();
  await sleep(4500);
}

async function setOffline(page, offline) {
  const client = await page.context().newCDPSession(page);
  await client.send("Network.enable");
  await client.send("Network.emulateNetworkConditions", offline
    ? { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }
    : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await sleep(800);
}

function pullStaffDb() {
  mkdirSync("C:\\SylviaEateryAndroid\\admin", { recursive: true });
  const pulled = adbRun(["exec-out", "run-as", "ph.sylvias.eatery", "cat", "databases/sylvias_eatery_staffSQLite.db"], { encoding: "buffer" });
  const path = "C:\\SylviaEateryAndroid\\admin\\item7-staff-check.db";
  writeFileSync(path, pulled.stdout);
  return path;
}

function inspectStaffDb(path) {
  const python = spawnSync("python", ["-c", `
import sqlite3, json, sys
db = sqlite3.connect(sys.argv[1])
cur = db.cursor()
tables = [row[0] for row in cur.execute("select name from sqlite_master where type='table' order by name")]
cols = {}
for table in tables:
    cols[table] = [row[1] for row in cur.execute(f"pragma table_info({table})")]
products = cur.execute("select count(*) from products").fetchone()[0]
attendance = cur.execute("select count(*) from attendance_events").fetchone()[0]
employees = cur.execute("select distinct employee_id from attendance_events").fetchall()
categories = cur.execute("select count(*) from products where category is not null and category != ''").fetchone()[0] if "category" in cols.get("products", []) else 0
print(json.dumps({"tables": tables, "cols": cols, "products": products, "attendance": attendance, "employees": [row[0] for row in employees], "categories": categories}))
`, path], { encoding: "utf8" });
  if ((python.status ?? 1) !== 0) throw new Error(python.stderr || python.stdout || "SQLite inspection failed");
  return JSON.parse(python.stdout);
}

let offlineClockStarted = "";
const startQty = Number(kopikoQty());
const { browser, page } = await launch();
await signIn(page, "item7-employee@example.test");
await sleep(2500);
await settleHome(page);
if (await page.getByRole("button", { name: "End break" }).count()) {
  await page.getByRole("button", { name: "End break" }).click();
  await sleep(2500);
  await settleHome(page);
}
if (await page.getByRole("button", { name: "Clock out" }).count() && await page.getByRole("button", { name: "Clock out" }).isEnabled()) {
  await page.getByRole("button", { name: "Clock out" }).click();
  await sleep(3000);
  await settleHome(page);
}

await openReceive(page);
await pickProduct(page, "Kopiko Black 30g");
await page.getByLabel("Quantity to add").fill("1");
await page.getByLabel("Note").fill("Item 7 receive");
await hideKeyboard();
await page.getByRole("button", { name: "Receive stock" }).click();
await confirm(page, "Receive stock");
let text = await bodyText(page);
const afterReceive = Number(kopikoQty());
record("online-receive", afterReceive === startQty + 1 && /Stock received|On hand/.test(text), `qty ${startQty} -> ${afterReceive}; ${text.split("\n").slice(0, 10).join(" | ")}`);
await shot(shotDir, "employee-receive");

await openRemove(page);
await page.getByLabel("Reason").selectOption("damage");
await pickProduct(page, "Kopiko Black 30g");
await page.getByLabel("Quantity to remove").fill("1");
await page.getByLabel("Note").fill("Item 7 damage");
await hideKeyboard();
await page.getByRole("button", { name: "Save" }).click();
await confirm(page, "Save");
text = await bodyText(page);
const afterDamage = Number(kopikoQty());
record("online-damage", afterDamage === afterReceive - 1, `qty ${afterReceive} -> ${afterDamage}; ${text.split("\n").slice(0, 8).join(" | ")}`);
await shot(shotDir, "employee-damage");

await openRemove(page);
await page.getByLabel("Reason").selectOption("spoilage");
await pickProduct(page, "Kopiko Black 30g");
await page.getByLabel("Quantity to remove").fill("1");
await page.getByLabel("Note").fill("Item 7 spoilage");
await hideKeyboard();
await page.getByRole("button", { name: "Save" }).click();
await confirm(page, "Save");
text = await bodyText(page);
const afterSpoil = Number(kopikoQty());
record("online-spoilage", afterSpoil === afterDamage - 1, `qty ${afterDamage} -> ${afterSpoil}; ${text.split("\n").slice(0, 8).join(" | ")}`);

const countedWanted = afterSpoil + 3;
const countStarted = new Date().toISOString();
await openCount(page);
await pickProduct(page, "Kopiko Black 30g");
await page.getByLabel("Counted quantity").fill(String(countedWanted));
await hideKeyboard();
await page.getByRole("button", { name: "Count stock" }).click();
await confirm(page, "Count stock");
text = await bodyText(page);
const afterCount = Number(kopikoQty());
const pendingExact = sql(`
  select count(*) from public.count_submissions
  join public.products on products.id = count_submissions.product_id
  join public.profiles on profiles.id = count_submissions.submitter_profile_id
  join public.applied_events on applied_events.event_id = count_submissions.origin_event_id
  where products.name = 'Kopiko Black 30g'
    and count_submissions.status = 'pending'
    and count_submissions.counted = ${countedWanted}
    and profiles.display_name = 'Marites Santos'
    and count_submissions.created_at >= '${countStarted}'
    and applied_events.event_type = 'stock_count_adjustment';
`);
record("count-mismatch-pending", afterCount === afterSpoil && Number(pendingExact) === 1 && /waiting for an administrator|pending/i.test(text), `qty stayed ${afterCount}; exact pending ${pendingExact}; counted ${countedWanted}; ${text.split("\n").slice(0, 10).join(" | ")}`);
await shot(shotDir, "employee-count");

const devicesNav = await page.context().newCDPSession(page);
await devicesNav.send("Page.navigate", { url: "https://localhost/devices/index.html" });
await sleep(4000);
text = await bodyText(page);
record("no-device-management", /Not on this phone/.test(text) && !/Approve phone/.test(text), text.split("\n").slice(0, 8).join(" | "));
await devicesNav.send("Page.navigate", { url: "https://localhost/dashboard/index.html" });
await sleep(3000);
await settleHome(page);

try {
  await setOffline(page, true);
  await sleep(1500);
  await clickNav(page, "Home");
  await settleHome(page);
  await openReceive(page);
  await pickProduct(page, "Kopiko Black 30g");
  await page.getByLabel("Quantity to add").fill("1");
  await page.getByLabel("Note").fill("Item 7 offline receive");
  await hideKeyboard();
  await page.getByRole("button", { name: "Receive stock" }).click();
  await confirm(page, "Receive stock");
  text = await bodyText(page);
  const offlineQty = Number(kopikoQty());
  record("offline-receive-refused", offlineQty === afterSpoil && /connection|offline|Nothing was saved|not confirmed/i.test(text), `qty ${offlineQty}; ${text.split("\n").slice(0, 12).join(" | ")}`);
  await shot(shotDir, "employee-offline-receive");

  await clickNav(page, "Home");
  await settleHome(page);
  offlineClockStarted = new Date(Date.now() - 15000).toISOString();
  if (await page.getByRole("button", { name: "Clock in" }).count()) {
    await page.getByRole("button", { name: "Clock in" }).click();
    await sleep(2500);
  } else {
    record("offline-clock-in", false, "Clock in was not available for a new offline shift.");
  }
  text = await bodyText(page);
  if (!results.some((row) => row.name === "offline-clock-in")) {
    record("offline-clock-in", /Waiting to sync|Working/.test(text) && /Start break/.test(text), text.split("\n").slice(0, 14).join(" | "));
  }
  await shot(shotDir, "employee-offline-clock");
} finally {
  await setOffline(page, false);
  adbRun(["reverse", "tcp:54321", "tcp:54321"]);
  adbRun(["reverse", "tcp:54329", "tcp:54329"]);
  await sleep(1500);
}

await browser.close();
const restarted = await launch();
await signIn(restarted.page, "item7-employee@example.test");
await sleep(4000);
text = await settleHome(restarted.page);
record("restart-after-offline", /Working|Waiting to sync|On break/.test(text), text.split("\n").slice(0, 14).join(" | "));
if (await restarted.page.getByRole("button", { name: "End break" }).count()) {
  await restarted.page.getByRole("button", { name: "End break" }).click();
  await sleep(3000);
}
if (await restarted.page.getByRole("button", { name: "Clock out" }).count() && await restarted.page.getByRole("button", { name: "Clock out" }).isEnabled()) {
  await restarted.page.getByRole("button", { name: "Clock out" }).click();
  await sleep(4000);
}
text = await settleHome(restarted.page);
const offlineClockIn = sql(`
  select count(*) from public.attendance_events events
  join public.employees employees on employees.id = events.employee_id
  join public.profiles profiles on profiles.id = employees.profile_id
  join public.applied_events applied on applied.event_id = events.id
  where profiles.display_name = 'Marites Santos'
    and events.event_type = 'attendance_clock_in'
    and events.occurred_at >= '${offlineClockStarted || "1970-01-01T00:00:00Z"}'
    and applied.event_type = 'attendance_clock_in';
`);
const offlineClockOut = sql(`
  select count(*) from public.attendance_events events
  join public.employees employees on employees.id = events.employee_id
  join public.profiles profiles on profiles.id = employees.profile_id
  join public.applied_events applied on applied.event_id = events.id
  where profiles.display_name = 'Marites Santos'
    and events.event_type = 'attendance_clock_out'
    and events.occurred_at >= '${offlineClockStarted || "1970-01-01T00:00:00Z"}'
    and applied.event_type = 'attendance_clock_out';
`);
const offlineShift = sql(`
  select shifts.id from public.attendance_shifts shifts
  join public.employees employees on employees.id = shifts.employee_id
  join public.profiles profiles on profiles.id = employees.profile_id
  where profiles.display_name = 'Marites Santos'
    and shifts.clock_out_at is not null
  order by shifts.clock_in_at desc
  limit 1;
`);
const offlineShiftEvents = sql(`
  select count(distinct events.event_type) from public.attendance_events events
  join public.applied_events applied on applied.event_id = events.id
  where events.shift_id = '${offlineShift}'
    and events.event_type in ('attendance_clock_in', 'attendance_clock_out');
`);
record("offline-attendance-synced", Boolean(offlineClockStarted) && Boolean(offlineShift) && Number(offlineClockIn) === 1 && Number(offlineClockOut) === 1 && Number(offlineShiftEvents) === 2, `new Marites clock-in ${offlineClockIn}; clock-out ${offlineClockOut}; shift ${offlineShift}; types ${offlineShiftEvents}; started ${offlineClockStarted}; ${text.split("\n").slice(0, 10).join(" | ")}`);

const db = inspectStaffDb(pullStaffDb());
const forbidden = Object.values(db.cols).flat().filter((name) => /cost|photo_path|profit/i.test(name));
record("sqlite-confidential", db.tables.includes("products") && !db.tables.includes("product_costs") && forbidden.length === 0 && db.employees.length <= 1, JSON.stringify({ tables: db.tables, forbidden, employees: db.employees.length, products: db.products }));
record("sqlite-category", Array.isArray(db.cols.products) && db.cols.products.includes("category") && Number(db.categories) > 0, JSON.stringify({ categoryColumn: db.cols.products, categories: db.categories }));

await clickNav(restarted.page, "More");
await restarted.page.getByRole("button", { name: "Sign out" }).click();
await sleep(2500);
text = await bodyText(restarted.page);
record("sign-out", /Sign in/.test(text), text.split("\n").slice(0, 8).join(" | "));
await signIn(restarted.page, "item7-employee@example.test");
await sleep(3500);
text = await settleHome(restarted.page);
record("sign-in-again", /Marites/.test(text) && /Home/.test(text), text.split("\n").slice(0, 10).join(" | "));
await shot(shotDir, "employee-home-after-signin");

await restarted.browser.close();
const failed = results.filter((row) => !row.ok);
console.log(`${results.length - failed.length}/${results.length} employee operation checks passed.`);
if (failed.length) process.exit(1);
