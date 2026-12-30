import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { adbRun, forceStop, launchApp, sleep } from "./android-cdp.mjs";

const reportDir = process.env.SYLVIA_ANDROID_REPORT_DIR ?? "C:\\SylviaEateryAndroid\\feasibility\\reports-auth";
const email = process.env.SYLVIA_ANDROID_AUTH_EMAIL ?? "";
const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
const results = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`${status.toUpperCase()}: ${name} — ${detail}`);
}

async function signOut(page) {
  const visible = page.getByRole("button", { name: /Sign out/ }).first();
  if (!(await visible.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "Account and presentation" }).click();
    await page.getByRole("dialog", { name: "Account and presentation" }).waitFor();
  }
  await page.getByRole("button", { name: /Sign out/ }).first().click();
}

async function main() {
  mkdirSync(reportDir, { recursive: true });
  if (!email || !password) throw new Error("Set SYLVIA_ANDROID_AUTH_EMAIL and SYLVIA_PROVISION_PASSWORD. Do not compile the password into the APK.");

  adbRun(["reverse", "tcp:54321", "tcp:54321"]);
  forceStop();
  let session = await launchApp();
  let launched = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  if (launched.signedIn) {
    await signOut(session.page);
    await sleep(1500);
  }
  await session.browser.close();
  forceStop();
  session = await launchApp();
  launched = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  const configured = await session.page.evaluate(() => window.__sylviaFeasibility.authConfigured());
  if (configured && launched.sessionStatus === "unauthenticated" && !launched.signedIn) {
    record("auth-launch", "passed", "The debug auth build required synthetic administrator sign-in.");
  } else {
    record("auth-launch", "failed", JSON.stringify({ configured, sessionStatus: launched.sessionStatus, signedIn: launched.signedIn }));
  }

  await session.page.evaluate(
    ({ email: nextEmail, password: nextPassword }) => window.__sylviaFeasibility.signInDebug(nextEmail, nextPassword),
    { email, password },
  );
  await sleep(1500);
  const signedIn = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  const leaked = await session.page.evaluate(() => window.__sylviaFeasibility.webViewHasAuthMaterial());
  if (signedIn.signedIn && signedIn.sessionStatus === "ready" && !leaked) {
    record("auth-signin", "passed", "Synthetic administrator signed in. Session tokens were absent from WebView storage.");
  } else {
    record("auth-signin", "failed", JSON.stringify({ signedIn: signedIn.signedIn, sessionStatus: signedIn.sessionStatus, notice: signedIn.notice, leaked }));
  }

  await session.browser.close();
  forceStop();
  session = await launchApp();
  const restarted = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  const restartLeak = await session.page.evaluate(() => window.__sylviaFeasibility.webViewHasAuthMaterial());
  if (restarted.signedIn && restarted.sessionStatus === "ready" && !restartLeak) {
    record("auth-restart", "passed", "The Keystore-backed session survived process restart.");
  } else {
    record("auth-restart", "failed", JSON.stringify({ signedIn: restarted.signedIn, sessionStatus: restarted.sessionStatus, notice: restarted.notice, restartLeak }));
  }

  await signOut(session.page);
  await sleep(1500);
  const signedOut = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  const afterSignOutLeak = await session.page.evaluate(() => window.__sylviaFeasibility.webViewHasAuthMaterial());
  if (!signedOut.signedIn && signedOut.sessionStatus === "unauthenticated" && !afterSignOutLeak) {
    record("auth-signout", "passed", "Sign-out cleared the synthetic session from Keystore-backed storage.");
  } else {
    record("auth-signout", "failed", JSON.stringify({ signedIn: signedOut.signedIn, sessionStatus: signedOut.sessionStatus, afterSignOutLeak }));
  }

  await session.page.evaluate(
    ({ email: nextEmail, password: nextPassword }) => window.__sylviaFeasibility.signInDebug(nextEmail, nextPassword),
    { email, password },
  );
  await sleep(1000);
  await session.page.evaluate(() => window.__sylviaFeasibility.corruptStoredSession());
  await session.browser.close();
  forceStop();
  session = await launchApp();
  const invalid = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  if (!invalid.signedIn && (invalid.sessionStatus === "unauthenticated" || invalid.sessionStatus === "unavailable" || invalid.sessionStatus === "unauthorized")) {
    record("auth-invalid-session", "passed", `A corrupted stored session did not restore administrator access. Status: ${invalid.sessionStatus}.`);
  } else {
    record("auth-invalid-session", "failed", JSON.stringify({ signedIn: invalid.signedIn, sessionStatus: invalid.sessionStatus, notice: invalid.notice }));
  }

  await session.browser.close();
  adbRun(["reverse", "--remove", "tcp:54321"], { allowFail: true });
  forceStop();
  session = await launchApp();
  await session.page.evaluate(
    ({ email: nextEmail, password: nextPassword }) => window.__sylviaFeasibility.signInDebug(nextEmail, nextPassword),
    { email, password },
  );
  await sleep(2000);
  const unavailable = await session.page.evaluate(() => window.__sylviaFeasibility.state());
  if (!unavailable.signedIn) {
    record("auth-unavailable", "passed", `Sign-in failed while the local authentication service was unreachable. Status: ${unavailable.sessionStatus}.`);
  } else {
    record("auth-unavailable", "failed", "Sign-in succeeded without ADB reverse.");
  }

  await session.browser.close();
  adbRun(["reverse", "tcp:54321", "tcp:54321"]);
  writeFileSync(path.join(reportDir, "auth-acceptance.json"), JSON.stringify({ results }, null, 2));
  if (results.some((item) => item.status === "failed")) process.exit(1);
}

main().catch((error) => {
  record("auth-runner", "failed", error instanceof Error ? error.message : "Auth acceptance failed.");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(reportDir, "auth-acceptance.json"), JSON.stringify({ results }, null, 2));
  console.error(error instanceof Error ? error.message : "Auth acceptance failed.");
  process.exit(1);
});
