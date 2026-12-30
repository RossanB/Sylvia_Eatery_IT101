import { chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CSS_WIDTH_TOLERANCE, achievedCssWidth, assertNoPageOverflow, densityForCssWidth } from "./android-overflow-assert.mjs";

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
const adb = path.join(sdk, "platform-tools", "adb.exe");
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const pkg = "ph.sylvias.eatery";
const shotDir = process.env.SYLVIA_ITEM6_SHOT_DIR ?? "C:\\SylviaEateryAndroid\\admin\\screens-item6-layout";
mkdirSync(shotDir, { recursive: true });

const screens = [
  { name: "home", nav: "Home", heading: /Good morning|Good afternoon|Good evening/ },
  { name: "stock", nav: "Products", heading: /Products/ },
  { name: "actions", nav: "Stock", heading: /Stock/ },
  { name: "price", nav: "Price", heading: /Price check/ },
  { name: "more", nav: "More", heading: /management/i },
];

function adbRun(args, options = {}) {
  const result = spawnSync(adb, ["-s", serial, ...args], { encoding: options.encoding ?? "utf8" });
  if ((result.status ?? 1) !== 0 && !options.allowFail) throw new Error(result.stderr || result.stdout || `adb ${args.join(" ")}`);
  return result;
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function shot(name) {
  writeFileSync(path.join(shotDir, `${name}.png`), adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout);
}

function readNavMode() {
  const overlays = adbRun(["shell", "cmd", "overlay", "list"]).stdout;
  const navigationMode = adbRun(["shell", "settings", "get", "secure", "navigation_mode"]).stdout.trim();
  return {
    navigationMode,
    gestural: /\[x\]\s+com\.android\.internal\.systemui\.navbar\.gestural/.test(overlays),
    threebutton: /\[x\]\s+com\.android\.internal\.systemui\.navbar\.threebutton/.test(overlays),
  };
}
function setNavMode(mode) {
  const overlay = mode === "threebutton"
    ? "com.android.internal.systemui.navbar.threebutton"
    : "com.android.internal.systemui.navbar.gestural";
  adbRun(["shell", "cmd", "overlay", "enable-exclusive", overlay], { allowFail: true });
}
function assertNavMode(expected) {
  const actual = readNavMode();
  if (expected === "threebutton") {
    if (!actual.threebutton || actual.navigationMode !== "0") throw new Error(`Three-button navigation was not active: ${JSON.stringify(actual)}`);
  } else if (!actual.gestural || actual.navigationMode !== "2") {
    throw new Error(`Gesture navigation was not active: ${JSON.stringify(actual)}`);
  }
  return actual;
}

async function connect() {
  const pid = adbRun(["shell", "pidof", pkg]).stdout.trim().split(/\s+/)[0];
  if (!pid) throw new Error("operational process is not running");
  adbRun(["forward", "--remove", "tcp:9223"], { allowFail: true });
  adbRun(["forward", "tcp:9223", `localabstract:webview_devtools_remote_${pid}`]);
  await sleep(700);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
  const page = browser.contexts()[0].pages()[0];
  return { browser, page };
}

async function launch() {
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
  adbRun(["shell", "am", "force-stop", pkg]);
  adbRun(["shell", "am", "start", "-W", "-n", `${pkg}/.MainActivity`]);
  await sleep(3200);
  const connected = await connect();
  const start = Date.now();
  while (Date.now() - start < 25000) {
    const text = await connected.page.evaluate(() => document.body?.innerText ?? "");
    if (/Good morning|Good afternoon|Good evening|Sign in/.test(text) && !/Opening this phone|Opening the shop/.test(text)) break;
    await sleep(400);
  }
  const text = await connected.page.evaluate(() => document.body?.innerText ?? "");
  if (/Sign in/.test(text) && /Email/.test(text)) {
    const password = process.env.SYLVIA_PROVISION_PASSWORD ?? "";
    if (!password) throw new Error("synthetic password missing");
    await connected.page.getByLabel("Email").fill("item6-admin@example.test");
    await connected.page.getByLabel("Password").fill(password);
    await connected.page.getByRole("button", { name: "Sign in" }).click({ force: true });
    await sleep(4000);
  }
  return connected;
}

async function measure(page, requestedWidth) {
  return page.evaluate((requested) => {
    const root = document.documentElement;
    const body = document.body;
    const wanted = ["Home", "Products", "Stock", "Price", "More"];
    const shown = (node) => {
      const box = node.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      let current = node;
      while (current) {
        const style = getComputedStyle(current);
        if (style.display === "none" || style.visibility === "hidden") return false;
        current = current.parentElement;
      }
      return true;
    };
    const controls = wanted.flatMap((name) => {
      const node = [...document.querySelectorAll("nav[aria-label='Mobile'] a")].find((item) => shown(item) && (item.textContent ?? "").trim() === name);
      if (!node) return [];
      const box = node.getBoundingClientRect();
      return [{ name, visible: true, left: box.left, right: box.right, width: box.width, height: box.height, top: box.top, bottom: box.bottom }];
    });
    const navLabels = [...document.querySelectorAll('nav[aria-label="Mobile"] a span')].map((node) => {
      const box = node.getBoundingClientRect();
      return { name: (node.textContent ?? "").trim(), left: box.left, right: box.right, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
    });
    const heading = document.querySelector("main h1");
    const wrapping = heading ? [{
      name: "heading",
      left: heading.getBoundingClientRect().left,
      right: heading.getBoundingClientRect().right,
      scrollWidth: heading.scrollWidth,
      clientWidth: heading.clientWidth,
    }] : [];
    return {
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      innerWidth: window.innerWidth,
      clientHeight: root.clientHeight,
      requestedWidth: requested ?? undefined,
      requiredControls: wanted,
      controls,
      wrapping,
      navLabels,
    };
  }, requestedWidth);
}

async function checkAllScreens(page, suffix, requestedWidth) {
  const records = [];
  for (const screen of screens) {
    await page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name: screen.nav, exact: true }).click();
    const readyStart = Date.now();
    let text = "";
    while (Date.now() - readyStart < 8000) {
      await sleep(400);
      text = await page.evaluate(() => document.body?.innerText ?? "");
      if (screen.heading.test(text) && !/Looking up the price|Loading the shelf|Reading the database/.test(text)) break;
    }
    if (!screen.heading.test(text) || /Looking up the price|Loading the shelf|Reading the database/.test(text)) {
      throw new Error(`${screen.name} did not open: ${text.split("\n").filter(Boolean).slice(0, 8).join(" | ")}`);
    }
    const metrics = await measure(page, requestedWidth);
    assertNoPageOverflow(metrics, `${screen.name}${suffix}`);
    shot(`${screen.name}${suffix}`);
    records.push({ name: screen.name, innerWidth: metrics.innerWidth, clientWidth: metrics.clientWidth });
  }
  return records;
}

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}: ${name} — ${detail}`);
}

const originalDensity = (adbRun(["shell", "wm", "density"]).stdout.match(/(\d+)\s*$/) ?? [])[1] ?? "420";
const originalFont = adbRun(["shell", "settings", "get", "system", "font_scale"]).stdout.trim() || "1.0";
const originalNav = readNavMode().threebutton ? "threebutton" : "gestural";
const physicalWidth = Number((adbRun(["shell", "wm", "size"]).stdout.match(/(\d+)x(\d+)/) ?? [])[1] ?? 1080);

try {
  setNavMode("gestural");
  await sleep(800);
  assertNavMode("gesture");
  adbRun(["shell", "settings", "put", "system", "font_scale", "1.0"]);
  adbRun(["shell", "wm", "density", originalDensity]);
  let session = await launch();
  await checkAllScreens(session.page, "-native-font-1.0");
  record("native-font-1.0", true, "All five primary screens fit the native gesture viewport at font scale 1.0.");
  await session.browser.close();

  adbRun(["shell", "settings", "put", "system", "font_scale", "1.3"]);
  session = await launch();
  await checkAllScreens(session.page, "-native-font-1.3");
  record("native-font-1.3", true, "All five primary screens fit the native gesture viewport at font scale 1.3.");
  await session.browser.close();

  setNavMode("threebutton");
  await sleep(1000);
  assertNavMode("threebutton");
  adbRun(["shell", "settings", "put", "system", "font_scale", "1.0"]);
  session = await launch();
  await checkAllScreens(session.page, "-threebutton");
  record("threebutton", true, "All five primary screens fit the verified three-button viewport.");
  await session.browser.close();

  setNavMode("gestural");
  await sleep(800);
  assertNavMode("gesture");
  for (const font of ["1.0", "1.3"]) {
    adbRun(["shell", "settings", "put", "system", "font_scale", font]);
    for (const cssWidth of [320, 360, 375, 390, 412]) {
      const density = densityForCssWidth(physicalWidth, cssWidth);
      adbRun(["shell", "wm", "density", String(density)]);
      await sleep(800);
      session = await launch();
      const probe = await measure(session.page, cssWidth);
      if (Math.abs(probe.innerWidth - cssWidth) > CSS_WIDTH_TOLERANCE || Math.abs(probe.clientWidth - cssWidth) > CSS_WIDTH_TOLERANCE) {
        throw new Error(`Requested ${cssWidth} CSS px at density ${density} measured innerWidth ${probe.innerWidth} and clientWidth ${probe.clientWidth}; expected about ${achievedCssWidth(physicalWidth, density)}.`);
      }
      await checkAllScreens(session.page, `-width-${cssWidth}-font-${font}`, cssWidth);
      record(`width-${cssWidth}-font-${font}`, true, `Measured ${probe.innerWidth} CSS px.`);
      await session.browser.close();
    }
  }
} catch (error) {
  record("layout", false, error instanceof Error ? error.message : String(error));
} finally {
  adbRun(["shell", "wm", "density", originalDensity], { allowFail: true });
  adbRun(["shell", "settings", "put", "system", "font_scale", originalFont], { allowFail: true });
  setNavMode(originalNav);
  adbRun(["reverse", "tcp:54321", "tcp:54321"], { allowFail: true });
  adbRun(["reverse", "tcp:54329", "tcp:54329"], { allowFail: true });
}

const failed = results.filter((row) => !row.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exit(1);
