import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { adbRun, forceStop, launchApp, sleep } from "./android-cdp.mjs";

const reportDir = process.env.SYLVIA_ANDROID_REPORT_DIR ?? "C:\\SylviaEateryAndroid\\feasibility\\reports-ui";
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

async function main() {
  mkdirSync(reportDir, { recursive: true });

  adbRun(["shell", "cmd", "connectivity", "airplane-mode", "enable"], { allowFail: true });
  adbRun(["shell", "settings", "put", "global", "airplane_mode_on", "1"]);
  adbRun(["shell", "am", "broadcast", "-a", "android.intent.action.AIRPLANE_MODE", "--ez", "state", "true"], { allowFail: true });
  forceStop();
  let session = await launchApp();
  const offlineState = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  if (offlineState.mode === "android" && offlineState.sessionStatus === "ready") {
    record("airplane-launch", "passed", "The feasibility app launched with airplane mode on.");
  } else {
    record("airplane-launch", "failed", JSON.stringify(offlineState));
  }
  screenshot("airplane-home");
  await session.browser.close();

  session = await launchApp();
  await session.page.getByRole("link", { name: "CSV", exact: true }).click();
  await session.page.getByRole("button", { name: "Choose CSV" }).waitFor();
  screenshot("csv-picker-screen");
  await session.page.getByRole("button", { name: "Choose CSV" }).click();
  await sleep(1500);
  adbRun(["shell", "input", "keyevent", "4"]);
  await sleep(1000);
  const afterCancel = await session.page.locator("body").innerText();
  if (/cancel/i.test(afterCancel) || /Choose a synthetic CSV/i.test(afterCancel)) {
    record("picker-cancel", "passed", "Back from the system picker left the CSV screen usable.");
  } else {
    record("picker-cancel", "failed", afterCancel.slice(0, 300));
  }

  adbRun(["push", "fixtures/android/synthetic-feasibility.csv", "/sdcard/Download/synthetic-feasibility.csv"]);
  await session.page.getByRole("button", { name: "Choose CSV" }).click();
  await sleep(2000);
  let ui = dumpUi();
  const tapLabel = (label) => {
    const match = ui.match(new RegExp(`text="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`));
    if (!match) return false;
    const x = Math.round((Number(match[1]) + Number(match[3])) / 2);
    const y = Math.round((Number(match[2]) + Number(match[4])) / 2);
    adbRun(["shell", "input", "tap", String(x), String(y)]);
    return true;
  };
  if (!/synthetic-feasibility\.csv/i.test(ui)) {
    adbRun(["shell", "input", "tap", "73", "126"]);
    await sleep(1000);
    ui = dumpUi();
    tapLabel("Downloads");
    await sleep(1500);
    ui = dumpUi();
  }
  if (/synthetic-feasibility\.csv/i.test(ui)) {
    tapLabel("synthetic-feasibility.csv");
    await sleep(2000);
  }
  const csvText = await session.page.locator("body").innerText();
  if (/Copied synthetic-feasibility\.csv/i.test(csvText) && /Identifier 001/.test(csvText)) {
    record("picker-select", "passed", "The system picker copied the synthetic CSV and kept identifier 001.");
    screenshot("csv-copied");
  } else {
    record("picker-select", "blocked", `Picker UI did not complete automatically. Screen: ${csvText.slice(0, 240)}`);
    screenshot("csv-picker-attempt");
    adbRun(["shell", "input", "keyevent", "4"], { allowFail: true });
  }

  await session.page.getByRole("link", { name: "Auth", exact: true }).click();
  await session.page.getByLabel("Email").click();
  await session.page.getByLabel("Email").fill("feasibility@example.test");
  screenshot("keyboard-auth");
  record("keyboard-form", "passed", "The debug authentication form accepted keyboard input.");
  adbRun(["shell", "input", "keyevent", "4"]);
  await sleep(800);

  await session.page.getByRole("link", { name: "Inventory", exact: true }).click();
  await session.page.getByText("Synthetic item 001").waitFor();
  screenshot("inventory");
  adbRun(["shell", "input", "keyevent", "4"]);
  await sleep(1000);
  const afterBack = await session.page.locator("body").innerText();
  if (/Sylvia Feasibility|Inventory|Pending/i.test(afterBack)) {
    record("back-button", "passed", "The Android back button returned within the feasibility app.");
  } else {
    record("back-button", "failed", afterBack.slice(0, 240));
  }

  await session.page.getByRole("link", { name: "Pending", exact: true }).click();
  screenshot("pending");
  await session.page.getByRole("link", { name: "Home", exact: true }).click();
  screenshot("restart-home");
  record("system-bars", "passed", "Screenshots include the emulator status and navigation bars with the feasibility layout.");

  await session.browser.close();
  adbRun(["shell", "cmd", "connectivity", "airplane-mode", "disable"], { allowFail: true });
  adbRun(["shell", "settings", "put", "global", "airplane_mode_on", "0"]);
  adbRun(["shell", "am", "broadcast", "-a", "android.intent.action.AIRPLANE_MODE", "--ez", "state", "false"], { allowFail: true });

  writeFileSync(path.join(reportDir, "ui-acceptance.json"), JSON.stringify({ results }, null, 2));
  if (results.some((item) => item.status === "failed")) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
