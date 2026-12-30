import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { adbRun, forceStop, launchApp, sleep } from "./android-cdp.mjs";

const reportDir = process.env.SYLVIA_ANDROID_REPORT_DIR ?? "C:\\SylviaEateryAndroid\\feasibility\\reports-remaining";
const shotDir = process.env.SYLVIA_ANDROID_SHOT_DIR ?? path.join(reportDir, "screens");
const results = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`${status.toUpperCase()}: ${name} — ${detail}`);
}

function screenshot(name) {
  mkdirSync(shotDir, { recursive: true });
  const dest = path.join(shotDir, `${name}.png`);
  const png = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" });
  writeFileSync(dest, png.stdout);
  return dest;
}

function dumpUi() {
  adbRun(["shell", "uiautomator", "dump", "/sdcard/sylvia-ui.xml"]);
  return adbRun(["shell", "cat", "/sdcard/sylvia-ui.xml"]).stdout;
}

function tapLabel(ui, label) {
  const match = ui.match(new RegExp(`text="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
  if (!match) return false;
  const x = Math.round((Number(match[1]) + Number(match[3])) / 2);
  const y = Math.round((Number(match[2]) + Number(match[4])) / 2);
  adbRun(["shell", "input", "tap", String(x), String(y)]);
  return true;
}

async function main() {
  mkdirSync(reportDir, { recursive: true });
  adbRun(["shell", "cmd", "connectivity", "airplane-mode", "disable"], { allowFail: true });
  adbRun(["shell", "settings", "put", "global", "airplane_mode_on", "0"]);
  adbRun(["push", "fixtures/android/synthetic-feasibility.csv", "/sdcard/Download/synthetic-feasibility.csv"]);

  forceStop();
  let session = await launchApp();
  await session.page.getByRole("link", { name: "CSV", exact: true }).click();
  await session.page.getByRole("button", { name: "Choose CSV" }).waitFor();
  screenshot("document-selection");
  await session.page.getByRole("button", { name: "Choose CSV" }).click();
  await sleep(2000);
  let ui = dumpUi();
  for (let attempt = 0; attempt < 4 && !/synthetic-feasibility\.csv/i.test(ui); attempt += 1) {
    adbRun(["shell", "input", "tap", "73", "126"]);
    await sleep(1000);
    ui = dumpUi();
    tapLabel(ui, "Downloads");
    await sleep(1500);
    ui = dumpUi();
  }
  if (/synthetic-feasibility\.csv/i.test(ui)) {
    tapLabel(ui, "synthetic-feasibility.csv");
    await sleep(2500);
  }
  try {
    await session.page.getByText(/Copied synthetic-feasibility\.csv/).waitFor({ timeout: 8000 });
  } catch {
    // The assertion below records the screen text if the picker did not complete.
  }
  const csvText = await session.page.locator("body").innerText();
  const snapshot = await session.page.evaluate(() => window.__sylviaFeasibility.snapshot());
  const copy = snapshot.csvCopies[0];
  if (/Copied synthetic-feasibility\.csv/i.test(csvText) && /Identifier 001/.test(csvText) && copy?.identifier === "001") {
    record("picker-select", "passed", `Copied ${copy.filename} (${copy.size} bytes). Identifier 001 stayed text.`);
    screenshot("csv-copied");
  } else {
    record("picker-select", "failed", csvText.slice(0, 300));
    screenshot("csv-picker-failed");
    adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  }

  adbRun(["shell", "rm", "-f", "/sdcard/Download/synthetic-feasibility.csv"]);
  const originalGone = adbRun(["shell", "ls", "/sdcard/Download/synthetic-feasibility.csv"], { allowFail: true });
  if ((originalGone.status ?? 1) !== 0) {
    record("original-removed", "passed", "The original Downloads file was removed after the private copy.");
  } else {
    record("original-removed", "failed", originalGone.stdout || originalGone.stderr);
  }

  await session.browser.close();
  forceStop();
  session = await launchApp();
  const restarted = await session.page.evaluate(() => window.__sylviaFeasibility.snapshot());
  const kept = restarted.csvCopies[0];
  if (kept) {
    const text = await session.page.evaluate((privatePath) => window.__sylviaFeasibility.readCopy(privatePath), kept.privatePath);
    if (text.includes("001") && text.includes("Synthetic item 001")) {
      record("csv-restart-after-original-removed", "passed", "Restart read the private copy after the original file was deleted.");
    } else {
      record("csv-restart-after-original-removed", "failed", text);
    }
  } else {
    record("csv-restart-after-original-removed", "failed", "No private CSV copy remained after restart.");
  }

  await session.page.getByRole("link", { name: "Home", exact: true }).click();
  screenshot("restart-persistence");
  await session.page.getByRole("link", { name: "Inventory", exact: true }).click();
  await session.page.getByText("Synthetic item 001").waitFor({ timeout: 15000 });
  screenshot("inventory");
  await session.page.getByRole("link", { name: "Pending", exact: true }).click();
  await session.page.getByText("Pending operation").waitFor({ timeout: 15000 });
  screenshot("pending-status");
  await session.page.getByRole("link", { name: "CSV", exact: true }).click();
  screenshot("csv-after-restart");

  const copies = (await session.page.evaluate(() => window.__sylviaFeasibility.snapshot())).csvCopies;
  for (const copy of copies) {
    await session.page.evaluate((id) => window.__sylviaFeasibility.cleanupCopy(id), copy.id);
  }
  const cleaned = await session.page.evaluate(() => window.__sylviaFeasibility.snapshot());
  record("csv-cleanup", cleaned.csvCopies.length === 0 ? "passed" : "failed", `Remaining copies: ${cleaned.csvCopies.length}`);

  await session.browser.close();
  writeFileSync(path.join(reportDir, "remaining-acceptance.json"), JSON.stringify({ results }, null, 2));
  if (results.some((item) => item.status === "failed")) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
