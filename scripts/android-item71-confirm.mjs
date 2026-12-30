import { spawnSync } from "node:child_process";
import { bodyText, launch, shot, signIn, sleep } from "./android-item7-cdp.mjs";

const shotDir = "C:\\SylviaEateryAndroid\\admin\\screens-item71";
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

const before = sql(`
  select shifts.id || '|' || shifts.record_version
  from public.attendance_shifts shifts
  join public.employees employees on employees.id = shifts.employee_id
  join public.profiles profiles on profiles.id = employees.profile_id
  where profiles.display_name = 'Marites Santos'
    and shifts.clock_out_at is not null
  order by shifts.clock_in_at desc
  limit 1;
`);

let text = "";
let shift = "";
if (process.env.SYLVIA_ITEM71_EMPLOYEE_REFRESH === "1" && process.env.SYLVIA_ITEM71_ADMIN !== "1") {
  const refreshed = await launch();
  await signIn(refreshed.page, "item7-employee@example.test");
  await sleep(4500);
  text = await settleHome(refreshed.page);
  record("employee-confirmed-home", /Confirmed/.test(text) && !/Awaiting confirmation/.test(text), text.split("\n").slice(0, 14).join(" | "));
  await shot(shotDir, "employee-confirmed");
  await clickNav(refreshed.page, "Attendance");
  text = await bodyText(refreshed.page);
  record("employee-confirmed-history", /Confirmed/.test(text) && !/Confirm this shift/.test(text), text.split("\n").slice(0, 16).join(" | "));
  await shot(shotDir, "employee-history");
  await refreshed.browser.close();
  const failedRefresh = results.filter((row) => !row.ok);
  console.log(`${results.length - failedRefresh.length}/${results.length} employee confirmation refresh checks passed.`);
  if (failedRefresh.length) process.exit(1);
  process.exit(0);
}
if (process.env.SYLVIA_ITEM71_ADMIN === "1" && process.env.SYLVIA_ITEM71_EMPLOYEE_ONLY !== "1") {
  console.log("Administrator confirmation continues on the administrator emulator.");
  shift = sql(`
    select shifts.id || '|' || shifts.record_version
    from public.attendance_shifts shifts
    join public.employees employees on employees.id = shifts.employee_id
    join public.profiles profiles on profiles.id = employees.profile_id
    where profiles.display_name = 'Marites Santos'
      and shifts.clock_out_at is not null
    order by shifts.clock_in_at desc
    limit 1;
  `);
  record("completed-shift-ready", Boolean(shift) && shift.includes("|"), `shift ${shift || "missing"}`);
} else {
const employee = await launch();
await signIn(employee.page, "item7-employee@example.test");
await sleep(3500);
text = await settleHome(employee.page);
if (await employee.page.getByRole("button", { name: "Clock in" }).count()) {
  await employee.page.getByRole("button", { name: "Clock in" }).click();
  await sleep(3000);
  if (await employee.page.getByRole("button", { name: "Start break" }).count()) {
    await employee.page.getByRole("button", { name: "Start break" }).click();
    await sleep(2500);
  }
  if (await employee.page.getByRole("button", { name: "End break" }).count()) {
    await employee.page.getByRole("button", { name: "End break" }).click();
    await sleep(2500);
  }
  if (await employee.page.getByRole("button", { name: "Clock out" }).count()) {
    await employee.page.getByRole("button", { name: "Clock out" }).click();
    await sleep(4000);
  }
}
text = await settleHome(employee.page);
record("employee-awaiting", /Awaiting confirmation|Waiting to sync/.test(text) && !/\bConfirmed\b/.test(text), text.split("\n").slice(0, 14).join(" | "));
await shot(shotDir, "employee-awaiting");
await clickNav(employee.page, "Attendance");
text = await bodyText(employee.page);
record("employee-history-awaiting", /Awaiting confirmation|Waiting to sync/.test(text) && !/\bConfirmed\b/.test(text), text.split("\n").slice(0, 16).join(" | "));
await employee.browser.close();

shift = sql(`
  select shifts.id || '|' || shifts.record_version
  from public.attendance_shifts shifts
  join public.employees employees on employees.id = shifts.employee_id
  join public.profiles profiles on profiles.id = employees.profile_id
  where profiles.display_name = 'Marites Santos'
    and shifts.clock_out_at is not null
  order by shifts.clock_in_at desc
  limit 1;
`);
record("completed-shift-ready", Boolean(shift) && shift.includes("|") && (shift !== before || Boolean(before) === false), `shift ${shift || "missing"}; previous ${before || "none"}`);

console.log("Switch to the administrator emulator before continuing confirmation.");
if (process.env.SYLVIA_ITEM71_ADMIN !== "1") {
  const failed = results.filter((row) => !row.ok);
  console.log(`${results.length - failed.length}/${results.length} employee confirmation prep checks passed.`);
  if (failed.length) process.exit(1);
  process.exit(0);
}
}

const admin = await launch();
await signIn(admin.page, "item6-admin@example.test");
await sleep(4000);
text = await settleHome(admin.page);
record("admin-home", /Sylvia|Good /.test(text) && /Attendance to confirm|Need care|Products/.test(text), text.split("\n").slice(0, 16).join(" | "));
await shot(shotDir, "admin-home");
await clickNav(admin.page, "More");
await admin.page.getByRole("link", { name: "Confirm attendance" }).click();
await sleep(3500);
text = await bodyText(admin.page);
record("admin-review", /Marites Santos/.test(text) && /Confirm this shift/.test(text) && /Awaiting confirmation/.test(text), text.split("\n").slice(0, 18).join(" | "));
await shot(shotDir, "admin-confirm");
await admin.page.getByRole("button", { name: "Confirm this shift" }).first().click();
await sleep(4000);
text = await bodyText(admin.page);
const confirmed = sql(`
  select count(*) from public.attendance_confirmations confirmations
  join public.attendance_shifts shifts on shifts.id = confirmations.shift_id
  join public.employees employees on employees.id = shifts.employee_id
  join public.profiles staff on staff.id = employees.profile_id
  join public.profiles admin on admin.id = confirmations.confirmed_by
  where staff.display_name = 'Marites Santos'
    and admin.role = 'admin'
    and confirmations.invalidated_at is null
    and shifts.id = '${shift.split("|")[0]}'
    and confirmations.shift_record_version = ${Number(shift.split("|")[1] || 1)};
`);
record("admin-confirmed", Number(confirmed) === 1 && /Confirmed/.test(text), `active confirmations ${confirmed}; ${text.split("\n").slice(0, 14).join(" | ")}`);
await shot(shotDir, "admin-confirmed");
await admin.browser.close();

console.log("Switch back to the employee emulator before checking the confirmed shift.");
if (process.env.SYLVIA_ITEM71_EMPLOYEE_REFRESH === "1") {
  const refreshed = await launch();
  await signIn(refreshed.page, "item7-employee@example.test");
  await sleep(4500);
  text = await settleHome(refreshed.page);
  record("employee-confirmed-home", /Confirmed/.test(text) && !/Awaiting confirmation/.test(text), text.split("\n").slice(0, 14).join(" | "));
  await shot(shotDir, "employee-confirmed");
  await clickNav(refreshed.page, "Attendance");
  text = await bodyText(refreshed.page);
  record("employee-confirmed-history", /Confirmed/.test(text), text.split("\n").slice(0, 16).join(" | "));
  await refreshed.browser.close();
}

const failed = results.filter((row) => !row.ok);
console.log(`${results.length - failed.length}/${results.length} confirmation checks passed.`);
if (failed.length) process.exit(1);
