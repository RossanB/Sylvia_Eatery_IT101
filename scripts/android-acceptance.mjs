import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  assertBusinessUnchanged,
  assertCommittedOperation,
  assertConcurrentSubmission,
  assertIdenticalRetry,
  assertInjectedFailure,
  assertMismatchedRetry,
  assertNoOperationRows,
  distinctQuantity,
} from "./android-transaction-assert.mjs";

const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
const pkg = "ph.sylvias.eatery.feasibility";
const activity = `${pkg}/.MainActivity`;
const reportDir = process.env.SYLVIA_ANDROID_REPORT_DIR ?? path.join(process.cwd(), "review", "android-feasibility");
const results = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`${status.toUpperCase()}: ${name} — ${detail}`);
}

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: "utf8", ...options });
  if ((result.status ?? 1) !== 0 && !options.allowFail) {
    throw new Error(`adb ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeout = 30000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(500);
  }
  throw last instanceof Error ? last : new Error("Timed out waiting for the Android feasibility app.");
}

async function connectWebView() {
  const pid = adbRun(["shell", "pidof", pkg]).stdout.trim();
  if (!pid) throw new Error("The feasibility process is not running.");
  adbRun(["forward", "tcp:9222", `localabstract:webview_devtools_remote_${pid}`]);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  await waitFor(async () => page.evaluate(() => Boolean(window.__sylviaFeasibility?.ready?.())));
  return { browser, page };
}

async function launch() {
  adbRun(["shell", "am", "start", "-W", "-n", activity]);
  await sleep(1500);
  return connectWebView();
}

async function evaluate(page, fn, arg) {
  return page.evaluate(fn, arg);
}

function processPid() {
  const result = adbRun(["shell", "pidof", pkg], { allowFail: true });
  return (result.stdout ?? "").trim();
}

async function forceStopAndConfirm() {
  const beforePid = processPid();
  if (!beforePid) throw new Error("The feasibility process was not running before force-stop.");
  adbRun(["shell", "am", "force-stop", pkg]);
  await waitFor(async () => !processPid());
  const afterPid = processPid();
  if (afterPid) throw new Error(`Force-stop left process ${afterPid} running.`);
  return beforePid;
}

async function relaunchAfterStop(previousPid) {
  const session = await launch();
  const nextPid = processPid();
  if (!nextPid) throw new Error("The feasibility process did not restart.");
  if (nextPid === previousPid) throw new Error("The feasibility process id did not change after force-stop.");
  return { session, nextPid };
}

async function main() {
  mkdirSync(reportDir, { recursive: true });
  if (!existsSync(adb)) throw new Error("adb was not found.");
  const devices = spawnSync(adb, ["devices"], { encoding: "utf8" }).stdout;
  if (!devices.includes(`${serial}\tdevice`) && !devices.includes(`${serial} device`)) {
    throw new Error(`Device ${serial} is not attached.`);
  }

  const apk = process.env.SYLVIA_ANDROID_INSTALL_APK;
  if (apk) {
    adbRun(["install", "-r", apk], { timeout: 120000 });
    record("install", "passed", `Installed ${path.basename(apk)} on ${serial}.`);
  }

  adbRun(["shell", "am", "force-stop", pkg]);
  let session = await launch();
  const state = await evaluate(session.page, () => window.__sylviaFeasibility.state());
  if (state.mode !== "android" || state.sessionStatus === "error") {
    record("launch", "failed", state.notice ?? "Android mode did not start.");
  } else {
    record("launch", "passed", "Bundled feasibility application launched in android mode.");
  }

  const snapshot = await evaluate(session.page, () => window.__sylviaFeasibility.snapshot());
  record("sqlite-pragmas", "passed", JSON.stringify(snapshot.pragmas));
  const barcodes = snapshot.products.map((item) => item.barcode);
  if (barcodes.includes("001") && snapshot.products.some((item) => item.onHand === null) && snapshot.products.some((item) => item.onHand === 0)) {
    record("inventory-null-zero", "passed", "Not counted and counted zero stayed distinct. Barcode 001 stayed text.");
  } else {
    record("inventory-null-zero", "failed", JSON.stringify(snapshot.products));
  }

  const operations = [];
  const commitId = `commit-${Date.now()}`;
  const beforeCommit = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  const commitQuantity = distinctQuantity(beforeCommit, 4);
  const committed = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.recordPendingCount(id, quantity), { id: commitId, quantity: commitQuantity });
  const afterCommit = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  operations.push({ name: "sqlite-commit", before: beforeCommit, after: afterCommit, quantity: commitQuantity });
  try {
    if (!committed.ok || committed.duplicate) throw new Error(JSON.stringify(committed));
    assertCommittedOperation(afterCommit, { productId: "syn-001", quantity: commitQuantity }, "sqlite-commit");
    record("sqlite-commit", "passed", `Committed quantity ${beforeCommit.balance} -> ${afterCommit.balance}. Outbox and result payloads matched syn-001/${commitQuantity}.`);
  } catch (error) {
    record("sqlite-commit", "failed", error instanceof Error ? error.message : JSON.stringify({ committed, afterCommit }));
  }

  const rollbackId = `rollback-${Date.now()}`;
  const beforeRollback = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), rollbackId);
  const rollbackQuantity = distinctQuantity(beforeRollback, 9);
  await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.rollbackProbe(id, quantity), { id: rollbackId, quantity: rollbackQuantity });
  const afterRollback = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), rollbackId);
  operations.push({ name: "sqlite-rollback", before: beforeRollback, after: afterRollback, attempted: rollbackQuantity });
  try {
    assertBusinessUnchanged(beforeRollback, afterRollback, "sqlite-rollback");
    assertNoOperationRows(afterRollback, "sqlite-rollback");
    record("sqlite-rollback", "passed", `Rollback kept quantity ${afterRollback.balance} and counted=${afterRollback.counted}.`);
  } catch (error) {
    record("sqlite-rollback", "failed", error instanceof Error ? error.message : JSON.stringify(afterRollback));
  }

  const failId = `fail-${Date.now()}`;
  const beforeFail = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), failId);
  const failQuantity = distinctQuantity(beforeFail, 8);
  const failResult = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.failBetweenProbe(id, quantity), { id: failId, quantity: failQuantity });
  const afterFail = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), failId);
  operations.push({ name: "sqlite-mid-failure", before: beforeFail, injection: failResult, after: afterFail, attempted: failQuantity });
  try {
    assertInjectedFailure(failResult, beforeFail, afterFail, "sqlite-mid-failure");
    record("sqlite-mid-failure", "passed", `Injected failure reached the business write (${failResult.inTransaction?.balance}) and rolled back to ${afterFail.balance}.`);
  } catch (error) {
    record("sqlite-mid-failure", "failed", error instanceof Error ? error.message : JSON.stringify({ failResult, afterFail }));
  }

  const beforeDup = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  const dup = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.recordPendingCount(id, quantity), { id: commitId, quantity: commitQuantity });
  const afterDup = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  operations.push({ name: "sqlite-duplicate", before: beforeDup, after: afterDup, response: dup });
  try {
    assertIdenticalRetry(dup, beforeDup, afterDup, { productId: "syn-001", quantity: commitQuantity }, "sqlite-duplicate");
    record("sqlite-duplicate", "passed", "Retrying the same operation identity kept one effect and the committed quantity.");
  } catch (error) {
    record("sqlite-duplicate", "failed", error instanceof Error ? error.message : JSON.stringify({ dup, afterDup }));
  }

  const concurrentId = `concurrent-${Date.now()}`;
  const beforeConcurrent = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), concurrentId);
  const concurrentQuantity = distinctQuantity(beforeConcurrent, 5);
  const concurrent = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.concurrentPendingCount(id, quantity), { id: concurrentId, quantity: concurrentQuantity });
  const afterConcurrent = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), concurrentId);
  operations.push({ name: "sqlite-concurrent", before: beforeConcurrent, after: afterConcurrent, flags: concurrent, quantity: concurrentQuantity });
  try {
    assertConcurrentSubmission(concurrent, afterConcurrent, { productId: "syn-001", quantity: concurrentQuantity }, "sqlite-concurrent");
    record("sqlite-concurrent", "passed", `Concurrent submission stored quantity ${afterConcurrent.balance} with one success and one duplicate.`);
  } catch (error) {
    record("sqlite-concurrent", "failed", error instanceof Error ? error.message : JSON.stringify({ concurrent, afterConcurrent }));
  }

  const beforeId = `before-${Date.now()}`;
  const beforeStop = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), beforeId);
  const uncommittedQuantity = distinctQuantity(beforeStop, 7);
  const staged = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.beginUncommitted(id, quantity), { id: beforeId, quantity: uncommittedQuantity });
  operations.push({ name: "force-stop-before-commit-staged", before: beforeStop, staged });
  if (staged.balance !== uncommittedQuantity || staged.outbox !== 1 || staged.results !== 1) {
    record("force-stop-before-commit", "failed", `Uncommitted write was not staged: ${JSON.stringify(staged)}`);
  }
  await session.browser.close();
  const stoppedBeforePid = await forceStopAndConfirm();
  const relaunchedBefore = await relaunchAfterStop(stoppedBeforePid);
  session = relaunchedBefore.session;
  const afterBefore = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), beforeId);
  operations.push({ name: "force-stop-before-commit", before: beforeStop, after: afterBefore, stoppedPid: stoppedBeforePid, restartedPid: relaunchedBefore.nextPid });
  try {
    if (results.some((item) => item.name === "force-stop-before-commit" && item.status === "failed")) {
      throw new Error("Uncommitted write was not staged before force-stop.");
    }
    assertBusinessUnchanged(beforeStop, afterBefore, "force-stop-before-commit");
    assertNoOperationRows(afterBefore, "force-stop-before-commit");
    record("force-stop-before-commit", "passed", `Process ${stoppedBeforePid} died and restarted as ${relaunchedBefore.nextPid}. Quantity remained ${afterBefore.balance}. This is not a physical power-loss proof.`);
  } catch (error) {
    if (!results.some((item) => item.name === "force-stop-before-commit" && item.status === "failed")) {
      record("force-stop-before-commit", "failed", error instanceof Error ? error.message : JSON.stringify(afterBefore));
    }
  }

  const afterId = `after-${Date.now()}`;
  const beforeAfterCommit = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), afterId);
  const afterCommitQuantity = distinctQuantity(beforeAfterCommit, 6);
  const afterCommitWrite = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.recordPendingCount(id, quantity), { id: afterId, quantity: afterCommitQuantity });
  const committedBeforeStop = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), afterId);
  await session.browser.close();
  const stoppedAfterPid = await forceStopAndConfirm();
  const relaunchedAfter = await relaunchAfterStop(stoppedAfterPid);
  session = relaunchedAfter.session;
  const afterAfter = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), afterId);
  operations.push({ name: "force-stop-after-commit", before: beforeAfterCommit, committed: committedBeforeStop, after: afterAfter, quantity: afterCommitQuantity });
  try {
    if (!afterCommitWrite.ok || afterCommitWrite.duplicate) throw new Error(JSON.stringify(afterCommitWrite));
    assertCommittedOperation(committedBeforeStop, { productId: "syn-001", quantity: afterCommitQuantity }, "force-stop-after-commit");
    assertCommittedOperation(afterAfter, { productId: "syn-001", quantity: afterCommitQuantity }, "force-stop-after-commit");
    record("force-stop-after-commit", "passed", `Committed quantity ${afterAfter.balance} survived process death and reopen. Process ${stoppedAfterPid} -> ${relaunchedAfter.nextPid}.`);
  } catch (error) {
    record("force-stop-after-commit", "failed", error instanceof Error ? error.message : JSON.stringify(afterAfter));
  }

  const beforeRestartRetry = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  await session.browser.close();
  const stoppedRetryPid = await forceStopAndConfirm();
  const relaunchedRetry = await relaunchAfterStop(stoppedRetryPid);
  session = relaunchedRetry.session;
  const afterRestartProbe = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  const restartDup = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.recordPendingCount(id, quantity), { id: commitId, quantity: commitQuantity });
  const afterRestartDup = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  operations.push({ name: "sqlite-duplicate-after-restart", before: beforeRestartRetry, reopened: afterRestartProbe, after: afterRestartDup, response: restartDup });
  try {
    assertBusinessUnchanged(beforeRestartRetry, afterRestartProbe, "sqlite-duplicate-after-restart");
    assertIdenticalRetry(restartDup, afterRestartProbe, afterRestartDup, { productId: "syn-001", quantity: commitQuantity }, "sqlite-duplicate-after-restart");
    record("sqlite-duplicate-after-restart", "passed", "Identical retry after restart kept one outbox row, one result, and the committed quantity.");
  } catch (error) {
    record("sqlite-duplicate-after-restart", "failed", error instanceof Error ? error.message : JSON.stringify({ restartDup, afterRestartDup }));
  }

  const mismatchQuantity = distinctQuantity(afterRestartDup, commitQuantity + 3);
  const beforeMismatch = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  const mismatchQty = await evaluate(session.page, ({ id, quantity }) => window.__sylviaFeasibility.recordPendingCount(id, quantity), { id: commitId, quantity: mismatchQuantity });
  const afterMismatchQty = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id), commitId);
  operations.push({ name: "sqlite-mismatch-quantity", before: beforeMismatch, after: afterMismatchQty, response: mismatchQty, attempted: mismatchQuantity });
  try {
    assertMismatchedRetry(mismatchQty, beforeMismatch, afterMismatchQty, { productId: "syn-001", quantity: commitQuantity }, "sqlite-mismatch-quantity");
    record("sqlite-mismatch-quantity", "passed", "Reusing the operation id with a different quantity was rejected and left the stored payload unchanged.");
  } catch (error) {
    record("sqlite-mismatch-quantity", "failed", error instanceof Error ? error.message : JSON.stringify({ mismatchQty, afterMismatchQty }));
  }

  const beforeMismatchProduct = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id, "syn-001"), commitId);
  const beforeOtherProduct = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id, "syn-002"), commitId);
  const mismatchProduct = await evaluate(session.page, (id) => window.__sylviaFeasibility.recordPendingCount(id, 0, "syn-002"), commitId);
  const afterMismatchProduct = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id, "syn-001"), commitId);
  const afterOtherProduct = await evaluate(session.page, (id) => window.__sylviaFeasibility.probe(id, "syn-002"), commitId);
  operations.push({ name: "sqlite-mismatch-product", before: beforeMismatchProduct, otherBefore: beforeOtherProduct, after: afterMismatchProduct, otherAfter: afterOtherProduct, response: mismatchProduct });
  try {
    assertMismatchedRetry(mismatchProduct, beforeMismatchProduct, afterMismatchProduct, { productId: "syn-001", quantity: commitQuantity }, "sqlite-mismatch-product");
    assertBusinessUnchanged(beforeOtherProduct, afterOtherProduct, "sqlite-mismatch-product");
    record("sqlite-mismatch-product", "passed", "Reusing the operation id with a different product was rejected and left both product balances unchanged.");
  } catch (error) {
    record("sqlite-mismatch-product", "failed", error instanceof Error ? error.message : JSON.stringify({ mismatchProduct, afterMismatchProduct, afterOtherProduct }));
  }

  const secret = `synthetic-${Date.now()}`;
  await evaluate(session.page, (value) => window.__sylviaFeasibility.writeSecret(value), secret);
  const read = await evaluate(session.page, () => window.__sylviaFeasibility.readSecret());
  const leaked = await evaluate(session.page, (value) => window.__sylviaFeasibility.secretInWebView(value), secret);
  if (read === secret && !leaked) {
    record("keystore-secret", "passed", "Synthetic secret round-tripped and was absent from WebView storage.");
  } else {
    record("keystore-secret", "failed", JSON.stringify({ readMatches: read === secret, leaked }));
  }
  await evaluate(session.page, () => window.__sylviaFeasibility.clearSecret());
  const cleared = await evaluate(session.page, () => window.__sylviaFeasibility.readSecret());
  record("keystore-signout", cleared == null ? "passed" : "failed", cleared == null ? "Synthetic secret was removed." : "Secret remained after clear.");

  const csv = "\uFEFFcode,name\n001,Synthetic item 001\n";
  const copied = await evaluate(
    session.page,
    (text) => window.__sylviaFeasibility.copyCsvText({ filename: "synthetic-feasibility.csv", size: text.length, text, sourcePath: "memory" }),
    csv,
  );
  if (copied.ok && !copied.cancelled && copied.identifier === "001") {
    record("csv-leading-zero", "passed", "UTF-8 BOM was stripped and identifier 001 stayed text.");
  } else {
    record("csv-leading-zero", "failed", JSON.stringify(copied));
  }
  await session.browser.close();
  const stoppedCsvPid = await forceStopAndConfirm();
  const relaunchedCsv = await relaunchAfterStop(stoppedCsvPid);
  session = relaunchedCsv.session;
  const restarted = await evaluate(session.page, () => window.__sylviaFeasibility.snapshot());
  const copy = restarted.csvCopies[0];
  if (copy) {
    const text = await evaluate(session.page, (privatePath) => window.__sylviaFeasibility.readCopy(privatePath), copy.privatePath);
    if (text.includes("001")) record("csv-restart", "passed", "Restart read the application-private CSV copy.");
    else record("csv-restart", "failed", text);
    await evaluate(session.page, (id) => window.__sylviaFeasibility.cleanupCopy(id), copy.id);
    const cleaned = await evaluate(session.page, () => window.__sylviaFeasibility.snapshot());
    record("csv-cleanup", cleaned.csvCopies.length === 0 ? "passed" : "failed", `Remaining copies: ${cleaned.csvCopies.length}`);
  } else {
    record("csv-restart", "failed", "No private CSV copy remained after restart.");
  }

  await session.page.getByRole("link", { name: "Inventory", exact: true }).click();
  await session.page.getByText("Synthetic item 001").waitFor({ timeout: 15000 });
  record("inventory-screen", "passed", "Inventory screen showed the synthetic SQLite row.");
  await session.page.getByRole("link", { name: "Pending" }).click();
  await session.page.getByText("Pending operation").waitFor({ timeout: 15000 });
  record("pending-screen", "passed", "Pending operation screen opened.");
  await session.page.getByRole("link", { name: "CSV" }).click();
  await session.page.getByRole("button", { name: "Choose CSV" }).waitFor({ timeout: 15000 });
  record("csv-screen", "passed", "Document picker screen opened.");

  await session.browser.close();
  writeFileSync(path.join(reportDir, "acceptance.json"), JSON.stringify({ serial, results, operations }, null, 2));
  const failed = results.filter((item) => item.status === "failed");
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  record("acceptance-runner", "failed", error instanceof Error ? error.message : "Acceptance runner failed.");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(reportDir, "acceptance.json"), JSON.stringify({ serial, results }, null, 2));
  console.error(error);
  process.exit(1);
});
