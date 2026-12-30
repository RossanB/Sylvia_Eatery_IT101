import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { forceStop, launchApp } from "./android-cdp.mjs";
import { adbRun } from "./android-cdp.mjs";

const shotDir = process.env.SYLVIA_ANDROID_SHOT_DIR ?? path.join(process.cwd(), "review", "screenshots", "android");

function shoot(name) {
  mkdirSync(shotDir, { recursive: true });
  const dest = path.join(shotDir, `${name}.png`);
  const png = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" });
  writeFileSync(dest, png.stdout);
}

async function main() {
  forceStop();
  const session = await launchApp();
  await session.page.getByRole("heading", { name: "Sylvia Feasibility" }).waitFor({ timeout: 15000 });
  shoot("home");
  await session.page.getByRole("link", { name: "Inventory", exact: true }).click();
  await session.page.getByText("Synthetic item 001").waitFor({ timeout: 15000 });
  shoot("inventory");
  await session.page.getByRole("link", { name: "Pending", exact: true }).click();
  await session.page.getByRole("heading", { name: "Pending operation" }).waitFor({ timeout: 15000 });
  shoot("pending");
  await session.page.getByRole("link", { name: "CSV", exact: true }).click();
  await session.page.getByRole("button", { name: "Choose CSV" }).waitFor({ timeout: 15000 });
  shoot("csv");
  await session.page.getByRole("link", { name: "Auth", exact: true }).click();
  await session.page.getByRole("heading", { name: "Synthetic sign-in" }).waitFor({ timeout: 15000 });
  shoot("auth");
  await session.page.getByLabel("Email").click();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  shoot("auth-keyboard");
  adbRun(["shell", "input", "keyevent", "4"]);
  await new Promise((resolve) => setTimeout(resolve, 800));
  await session.page.getByRole("button", { name: "Account and presentation" }).click();
  await session.page.getByRole("dialog", { name: "Account and presentation" }).waitFor({ timeout: 15000 });
  shoot("profile-admin");
  await session.page.getByLabel("Development preview role").selectOption("staff");
  shoot("profile-staff");
  await session.browser.close();
  console.log(`Wrote Android screenshots to ${shotDir}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Android screenshots failed.");
  process.exit(1);
});
