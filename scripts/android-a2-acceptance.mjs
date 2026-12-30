import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { adbRun, forceStop, launchApp, sleep, waitFor } from "./android-cdp.mjs";
import { assertKeyboardDismissed, assertKeyboardOpen } from "./android-keyboard-assert.mjs";
import { CSS_WIDTH_TOLERANCE, achievedCssWidth, assertNoPageOverflow, densityForCssWidth } from "./android-overflow-assert.mjs";

const reportDir = process.env.SYLVIA_ANDROID_REPORT_DIR ?? "C:\\SylviaEateryAndroid\\feasibility\\reports-a2.1";
const shotDir = process.env.SYLVIA_ANDROID_SHOT_DIR ?? path.join(reportDir, "screens");
const results = [];
const observations = [];
const screens = [
  { name: "home", path: "/dashboard", heading: "Sylvia Feasibility", nav: "Home" },
  { name: "inventory", path: "/inventory", heading: "Inventory", nav: "Inventory" },
  { name: "pending", path: "/feasibility/proof", heading: "Pending operation", nav: "Pending" },
  { name: "csv", path: "/feasibility/csv", heading: "Synthetic CSV", nav: "CSV" },
  { name: "auth", path: "/feasibility/auth", heading: "Synthetic sign-in", nav: "Auth" },
];
function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`${status.toUpperCase()}: ${name} — ${detail}`);
}

let lastScreenshotHash = "";

function pngHash(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function screenshot(name, { changed = true } = {}) {
  mkdirSync(shotDir, { recursive: true });
  const dest = path.join(shotDir, `${name}.png`);
  const start = Date.now();
  while (Date.now() - start < 10000) {
    await sleep(300);
    const png = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout;
    const hash = pngHash(png);
    if (!changed || hash !== lastScreenshotHash) {
      await sleep(400);
      const settled = adbRun(["exec-out", "screencap", "-p"], { encoding: "buffer" }).stdout;
      writeFileSync(dest, settled);
      lastScreenshotHash = pngHash(settled);
      return dest;
    }
  }
  throw new Error(`Screenshot ${name} did not change from the previous frame`);
}

function imeState() {
  const input = adbRun(["shell", "dumpsys input_method | grep -E 'mInputShown|mIsInputViewShown'"], { allowFail: true });
  const windowDump = adbRun(["shell", "dumpsys window | grep type=ime"], { allowFail: true });
  const text = `${input.stdout}\n${input.stderr}`;
  const insets = `${windowDump.stdout}\n${windowDump.stderr}`;
  const frame = insets.match(/type=ime frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  return {
    imeShown: /mInputShown=true/.test(text) && /mIsInputViewShown=true/.test(text),
    imeInsetVisible: /type=ime[^\n]*visible=true/.test(insets),
    imeFrameTop: frame ? Number(frame[2]) : null,
  };
}

function readNavMode() {
  const overlays = adbRun(["shell", "cmd", "overlay", "list"]).stdout;
  const navigationMode = adbRun(["shell", "settings", "get", "secure", "navigation_mode"]).stdout.trim();
  const gestural = /\[x\]\s+com\.android\.internal\.systemui\.navbar\.gestural/.test(overlays);
  const threebutton = /\[x\]\s+com\.android\.internal\.systemui\.navbar\.threebutton/.test(overlays);
  const navbar = overlays.split(/\r?\n/).filter((line) => /navbar\.(gestural|threebutton|twobutton)/.test(line));
  return { navbar, navigationMode, gestural, threebutton };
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
    if (!actual.threebutton || actual.navigationMode !== "0") {
      throw new Error(`Three-button navigation was not active: ${JSON.stringify(actual)}`);
    }
  } else if (!actual.gestural || actual.navigationMode !== "2") {
    throw new Error(`Gesture navigation was not active: ${JSON.stringify(actual)}`);
  }
  return actual;
}

async function measure(page, requestedWidth) {
  return page.evaluate((requested) => {
    const root = document.documentElement;
    const body = document.body;
    const wanted = [
      ["Account", "Account and presentation"],
      ["Home", "Home"],
      ["Inventory", "Inventory"],
      ["Pending", "Pending"],
      ["CSV", "CSV"],
      ["Auth", "Auth"],
    ];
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
    const controls = wanted.flatMap(([name, label]) => {
      const node = [...document.querySelectorAll("a, button")].find((item) => shown(item) && (item.getAttribute("aria-label") === label || (item.textContent ?? "").trim() === label));
      if (!node) return [];
      const box = node.getBoundingClientRect();
      return [{ name, visible: true, left: box.left, right: box.right, width: box.width, height: box.height, top: box.top, bottom: box.bottom }];
    });
    const navLabels = [...document.querySelectorAll('nav[aria-label="Mobile"] a span')].map((node) => {
      const box = node.getBoundingClientRect();
      return {
        name: (node.textContent ?? "").trim(),
        left: box.left,
        right: box.right,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      };
    });
    const wrapping = [...document.querySelectorAll("p")].filter((node) => /Diagnostic operation /.test(node.textContent ?? "")).map((node, index) => {
      const box = node.getBoundingClientRect();
      return {
        name: `pending-id-${index + 1}`,
        left: box.left,
        right: box.right,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      };
    });
    return {
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      innerWidth: window.innerWidth,
      clientHeight: root.clientHeight,
      requestedWidth: requested ?? undefined,
      requiredControls: ["Account", "Home", "Inventory", "Pending", "CSV", "Auth"],
      controls,
      wrapping,
      navLabels,
      path: location.pathname,
    };
  }, requestedWidth);
}

async function tapVisible(page, label) {
  const target = await page.evaluate((wanted) => {
    const node = [...document.querySelectorAll("a, button, input, select")].find((item) => {
      const box = item.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      const style = getComputedStyle(item);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const fieldLabel = item.parentElement?.textContent ?? "";
      return item.getAttribute("aria-label") === wanted || (item.textContent ?? "").trim() === wanted || item.closest("label")?.textContent?.includes(wanted) || (item.tagName === "INPUT" && fieldLabel.includes(wanted));
    });
    if (!node) return null;
    const box = node.getBoundingClientRect();
    return {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      clientWidth: document.documentElement.clientWidth,
      clientHeight: document.documentElement.clientHeight,
    };
  }, label);
  if (!target) throw new Error(`${label} is missing`);
  if (target.left < -1 || target.right > target.clientWidth + 1) {
    throw new Error(`${label} requires horizontal scrolling (${target.left}-${target.right} of ${target.clientWidth})`);
  }
  if (target.top < -1 || target.bottom > target.clientHeight + 1) {
    await page.evaluate((delta) => window.scrollBy(0, delta), target.top < 0 ? target.top - 8 : target.bottom - target.clientHeight + 8);
  }
  const clicked = await page.evaluate((wanted) => {
    const node = [...document.querySelectorAll("a, button, input, select")].find((item) => {
      const box = item.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      const fieldLabel = item.parentElement?.textContent ?? "";
      return item.getAttribute("aria-label") === wanted || (item.textContent ?? "").trim() === wanted || item.closest("label")?.textContent?.includes(wanted) || (item.tagName === "INPUT" && fieldLabel.includes(wanted));
    });
    if (!node) return null;
    const box = node.getBoundingClientRect();
    if (box.left < -1 || box.right > document.documentElement.clientWidth + 1) {
      return { blocked: true, left: box.left, right: box.right, clientWidth: document.documentElement.clientWidth };
    }
    node.click();
    if (node instanceof HTMLElement) node.focus();
    return { blocked: false };
  }, label);
  if (!clicked) throw new Error(`${label} disappeared before the tap`);
  if (clicked.blocked) {
    throw new Error(`${label} still requires horizontal scrolling after vertical adjustment`);
  }
}

async function openScreen(page, screen) {
  await tapVisible(page, screen.nav);
  try {
    await page.getByRole("heading", { name: screen.heading }).waitFor({ timeout: 15000 });
  } catch {
    await tapVisible(page, screen.nav);
    await page.getByRole("heading", { name: screen.heading }).waitFor({ timeout: 15000 });
  }
  if (screen.name === "pending") {
    await page.getByText(/Pending rows: \d+/).waitFor({ timeout: 15000 });
    await page.waitForFunction(() => !document.body.innerText.includes("Reading saved changes on this device."));
  }
  if (screen.name === "home") await page.getByText(/Pending local operations: \d+/).waitFor({ timeout: 15000 });
  const pathName = await page.evaluate(() => location.pathname.replace(/\/$/, "") || "/");
  const expected = screen.path.replace(/\/$/, "");
  if (pathName !== expected && !pathName.endsWith(expected)) {
    throw new Error(`Navigation opened ${pathName} instead of ${screen.path}`);
  }
}

async function assertProfileMenu(page, label) {
  const metrics = await page.evaluate(() => {
    const dialog = document.querySelector("#android-profile-menu");
    const box = dialog?.getBoundingClientRect();
    const names = ["Development preview role", "Sign out", "Close"];
    // Auth also has a page-level Sign out below the fold. Measure the dialog controls only.
    const controls = names.flatMap((name) => {
      const node = [...(dialog?.querySelectorAll("select, button") ?? [])].find((item) => item.getAttribute("aria-label") === name || (item.textContent ?? "").trim() === name);
      if (!node) return [];
      const item = node.getBoundingClientRect();
      return [{ name, visible: item.width > 0 && item.height > 0, left: item.left, right: item.right, top: item.top, bottom: item.bottom, width: item.width, height: item.height }];
    });
    return {
      width: box?.width ?? 0,
      left: box?.left ?? -1,
      right: box?.right ?? -1,
      clientWidth: document.documentElement.clientWidth,
      clientHeight: document.documentElement.clientHeight,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      bodyClientWidth: document.body.clientWidth,
      requiredControls: ["Development preview role", "Sign out", "Close"],
      controls,
    };
  });
  if (metrics.scrollWidth > metrics.clientWidth || metrics.bodyScrollWidth > metrics.bodyClientWidth || metrics.left < 0 || metrics.right > metrics.clientWidth + 1) {
    throw new Error(`Profile menu overflowed at ${label}: ${JSON.stringify(metrics)}`);
  }
  assertNoPageOverflow({
    scrollWidth: metrics.scrollWidth,
    clientWidth: metrics.clientWidth,
    bodyScrollWidth: metrics.bodyScrollWidth,
    bodyClientWidth: metrics.bodyClientWidth,
    clientHeight: metrics.clientHeight,
    requiredControls: metrics.requiredControls,
    controls: metrics.controls,
  }, `profile-${label}`);
}

async function checkScreen(page, screen, suffix = "", requestedWidth) {
  await openScreen(page, screen);
  const metrics = await measure(page, requestedWidth);
  if (screen.name === "pending") {
    const rows = await page.evaluate(() => Number(document.body.innerText.match(/Pending rows: (\d+)/)?.[1] ?? "0"));
    if (rows > 0 && metrics.wrapping.length === 0) {
      throw new Error(`${screen.name}${suffix}: pending identifiers were not measured`);
    }
  }
  if ((metrics.navLabels ?? []).length !== 5) {
    throw new Error(`${screen.name}${suffix}: expected five navigation labels, found ${(metrics.navLabels ?? []).length}`);
  }
  assertNoPageOverflow(metrics, `${screen.name}${suffix}`);
  await screenshot(`${screen.name}${suffix}`);
  await tapVisible(page, "Account and presentation");
  await page.getByRole("dialog", { name: "Account and presentation" }).waitFor({ timeout: 15000 });
  await assertProfileMenu(page, `${screen.name}${suffix}`);
  await screenshot(`profile-${screen.name}${suffix}`);
  await tapVisible(page, "Close");
  await page.getByRole("dialog", { name: "Account and presentation" }).waitFor({ state: "hidden", timeout: 15000 });
  return metrics;
}

async function checkAllScreens(page, suffix, requestedWidth) {
  const collected = [];
  for (const screen of screens) {
    const metrics = await checkScreen(page, screen, suffix, requestedWidth);
    collected.push({ screen: screen.name, metrics });
  }
  return collected;
}

async function keyboardSnapshot(page, focusedName) {
  return page.evaluate((name) => {
    const nav = document.querySelector('nav[aria-label="Mobile"]');
    const navStyle = nav ? getComputedStyle(nav) : null;
    const navHidden = !nav || nav.hasAttribute("hidden") || navStyle?.display === "none" || navStyle?.visibility === "hidden";
    const visibleNav = ["Home", "Inventory", "Pending", "CSV", "Auth"].filter((label) => {
      const node = [...document.querySelectorAll('nav[aria-label="Mobile"] a')].find((item) => (item.textContent ?? "").trim() === label);
      if (!node || navHidden) return false;
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    const field = name === "Password"
      ? document.querySelector('input[type="password"]')
      : [...document.querySelectorAll("input")].find((item) => item.getAttribute("type") !== "password");
    const submit = [...document.querySelectorAll("button")].find((item) => /Sign in synthetic administrator/.test(item.textContent ?? ""));
    const boxOf = (node) => {
      if (!node) return { exists: false };
      const box = node.getBoundingClientRect();
      return { exists: true, left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    };
    const viewport = window.visualViewport;
    const main = document.querySelector("main");
    return {
      path: location.pathname,
      clientWidth: document.documentElement.clientWidth,
      innerHeight: window.innerHeight,
      visualViewportHeight: viewport?.height ?? window.innerHeight,
      visualViewportWidth: viewport?.width ?? window.innerWidth,
      visualViewportOffsetTop: viewport?.offsetTop ?? 0,
      visualViewportOffsetLeft: viewport?.offsetLeft ?? 0,
      navHidden,
      visibleNav,
      focusedName: name,
      activeField: document.activeElement === field ? name : (document.activeElement?.getAttribute("type") === "password" ? "Password" : document.activeElement?.tagName === "INPUT" ? "Email" : document.activeElement?.tagName ?? ""),
      focusedField: boxOf(field),
      submit: boxOf(submit),
      devicePixelRatio: window.devicePixelRatio,
      mainPaddingBottom: main ? Number.parseFloat(getComputedStyle(main).paddingBottom) : 0,
      navControls: ["Home", "Inventory", "Pending", "CSV", "Auth"].map((label) => {
        const node = [...document.querySelectorAll('nav[aria-label="Mobile"] a')].find((item) => (item.textContent ?? "").trim() === label);
        if (!node) return { name: label, visible: false, left: -1, right: -1 };
        const box = node.getBoundingClientRect();
        return { name: label, visible: box.width > 0 && box.height > 0 && !navHidden, left: box.left, right: box.right };
      }),
    };
  }, focusedName);
}

async function revealSubmitVertically(page) {
  await page.evaluate(() => {
    const submit = [...document.querySelectorAll("button")].find((item) => /Sign in synthetic administrator/.test(item.textContent ?? ""));
    if (!submit) return;
    const box = submit.getBoundingClientRect();
    const bottom = window.innerHeight;
    if (box.bottom > bottom) window.scrollBy(0, box.bottom - bottom + 8);
    if (box.top < 0) window.scrollBy(0, box.top - 8);
  });
}

async function keyboardState(page, fieldName, closedInnerHeight) {
  return { ...(await keyboardSnapshot(page, fieldName)), ...imeState(), closedInnerHeight };
}

async function exerciseKeyboard(page, fieldName) {
  const closedInnerHeight = await page.evaluate(() => window.innerHeight);
  await tapVisible(page, fieldName);
  await waitFor(async () => {
    const native = imeState();
    const viewport = await page.evaluate(() => ({
      innerHeight: window.innerHeight,
      visualViewportHeight: window.visualViewport?.height ?? window.innerHeight,
      navHidden: Boolean(document.querySelector('nav[aria-label="Mobile"]')?.hasAttribute("hidden")),
    }));
    return native.imeShown && native.imeInsetVisible && viewport.innerHeight < closedInnerHeight - 80 && viewport.visualViewportHeight < closedInnerHeight - 80 && viewport.navHidden;
  }, 12000);
  await screenshot(`auth-${fieldName.toLowerCase()}-keyboard`);
  let state = await keyboardState(page, fieldName, closedInnerHeight);
  if (state.submit.exists && (state.submit.bottom > state.innerHeight || state.submit.top < 0)) {
    await revealSubmitVertically(page);
    state = await keyboardState(page, fieldName, closedInnerHeight);
  }
  if (!imeState().imeShown) throw new Error(`${fieldName} keyboard closed before the reachability check`);
  assertKeyboardOpen(state, `${fieldName}-keyboard`);
  return state;
}

async function relaunch(session) {
  forceStop();
  if (session?.browser) await session.browser.close();
  lastScreenshotHash = "";
  return launchApp();
}

async function waitForAndroidReady() {
  await waitFor(() => {
    const boot = adbRun(["shell", "getprop", "sys.boot_completed"], { allowFail: true }).stdout.trim();
    const windowService = adbRun(["shell", "service", "check", "window"], { allowFail: true });
    const settings = adbRun(["shell", "service", "check", "settings"], { allowFail: true });
    return boot === "1" && /found/.test(`${windowService.stdout}`) && /found/.test(`${settings.stdout}`);
  }, 45000);
}

async function restoreEmulator(original) {
  await waitForAndroidReady();
  try {
    adbRun(["shell", "wm", "density", original.density]);
  } catch {
    adbRun(["shell", "wm", "density", "reset"], { allowFail: true });
  }
  adbRun(["shell", "settings", "put", "system", "font_scale", original.font], { allowFail: true });
  setNavMode(original.nav);
}

async function main() {
  mkdirSync(reportDir, { recursive: true });
  rmSync(shotDir, { recursive: true, force: true });
  mkdirSync(shotDir, { recursive: true });
  adbRun(["shell", "input", "keyevent", "KEYCODE_WAKEUP"], { allowFail: true });
  adbRun(["shell", "wm", "dismiss-keyguard"], { allowFail: true });
  adbRun(["shell", "svc", "power", "stayon", "true"], { allowFail: true });
  const original = {
    density: (adbRun(["shell", "wm", "density"]).stdout.match(/(\d+)\s*$/) ?? [])[1] ?? "420",
    font: (() => {
      const value = adbRun(["shell", "settings", "get", "system", "font_scale"]).stdout.trim();
      return value === "null" ? "1.0" : value;
    })(),
    nav: readNavMode().threebutton ? "threebutton" : "gestural",
  };
  const physicalWidth = Number((adbRun(["shell", "wm", "size"]).stdout.match(/(\d+)x(\d+)/) ?? [])[1] ?? 1080);
  let session;

  try {
    setNavMode("gestural");
    await sleep(800);
    const gestureMode = assertNavMode("gesture");
    session = await relaunch(session);
    await tapVisible(session.page, "Pending");
    await session.page.getByText(/Pending rows: \d+/).waitFor({ timeout: 15000 });
    const initialPending = await session.page.evaluate(() => document.body.innerText.match(/Pending rows: (\d+)/)?.[1] ?? "0");
    if (initialPending === "0") {
      await tapVisible(session.page, "Record pending synthetic count");
      await session.page.getByText(/Pending rows: [1-9]/).waitFor({ timeout: 15000 });
    }
    await tapVisible(session.page, "Home");
    const gestureScreens = await checkAllScreens(session.page, "-gesture");
    observations.push({ mode: "gesture", navigation: gestureMode, screens: gestureScreens });
    record("overflow-gesture", "passed", "All five primary screens fit the verified gesture-navigation viewport.");

    await tapVisible(session.page, "Account and presentation");
    await session.page.getByLabel("Development preview role").selectOption("staff");
    await tapVisible(session.page, "Close");
    await tapVisible(session.page, "Home");
    await session.page.getByText("Synthetic staff").first().waitFor();
    await screenshot("staff-home");
    await tapVisible(session.page, "Account and presentation");
    await session.page.getByLabel("Development preview role").selectOption("admin");
    await tapVisible(session.page, "Close");
    await screenshot("admin-home");
    record("profile-menu", "passed", "The compact profile menu stayed inside the viewport and switched synthetic presentation.");

    await tapVisible(session.page, "Pending");
    await session.page.getByText(/Pending rows: \d+/).waitFor({ timeout: 15000 });
    const pendingMetrics = await measure(session.page);
    assertNoPageOverflow(pendingMetrics, "pending-history");
    const pendingText = await session.page.locator("body").innerText();
    if (/No feasibility action has run yet/i.test(pendingText)) throw new Error("Pending screen still used the stale empty-action message.");
    if (!/saved on this device and (has|have) not been synchronized/i.test(pendingText) && !/No changes are saved on this device/i.test(pendingText)) {
      throw new Error(`Pending history copy was unexpected: ${pendingText.slice(0, 240)}`);
    }
    if (/waiting to sync|upload automatically|waiting to upload/i.test(pendingText)) {
      throw new Error("Pending screen claimed automatic upload or sync.");
    }
    await screenshot("pending-history");
    record("pending-copy", "passed", "Pending history described local unsynchronized changes and wrapped diagnostic identifiers.");

    await tapVisible(session.page, "Auth");
    await session.page.getByRole("heading", { name: "Synthetic sign-in" }).waitFor({ timeout: 15000 });
    const emailKeyboard = await exerciseKeyboard(session.page, "Email");
    observations.push({ check: "email-keyboard", state: emailKeyboard });
    record("keyboard-email", "passed", "Email focus opened the keyboard, hid navigation, and kept the field and submit action inside the rendered viewport.");

    adbRun(["shell", "input", "keyevent", "4"]);
    await waitFor(async () => {
      const native = imeState();
      const height = await session.page.evaluate(() => window.innerHeight);
      return !native.imeShown && !native.imeInsetVisible && height >= emailKeyboard.closedInnerHeight - 8;
    }, 8000);
    await sleep(400);
    const afterEmailBack = { ...(await keyboardState(session.page, "Email", emailKeyboard.closedInnerHeight)), keyboardPaddingActive: false };
    afterEmailBack.keyboardPaddingActive = afterEmailBack.navHidden || afterEmailBack.mainPaddingBottom < 40;
    await screenshot("auth-email-keyboard-dismissed");
    assertKeyboardDismissed(afterEmailBack, "email-back");
    observations.push({ check: "email-back", state: afterEmailBack });
    await tapVisible(session.page, "Home");
    await session.page.getByRole("heading", { name: "Sylvia Feasibility" }).waitFor({ timeout: 15000 });
    await tapVisible(session.page, "Auth");
    await session.page.getByRole("heading", { name: "Synthetic sign-in" }).waitFor({ timeout: 15000 });
    record("back-dismisses-email-keyboard", "passed", "Android Back dismissed the email keyboard, restored navigation, and left Auth usable.");

    const passwordKeyboard = await exerciseKeyboard(session.page, "Password");
    observations.push({ check: "password-keyboard", state: passwordKeyboard });
    record("keyboard-password", "passed", "Password focus opened the keyboard, hid navigation, and kept the field and submit action inside the rendered viewport.");

    adbRun(["shell", "input", "keyevent", "4"]);
    await waitFor(async () => {
      const native = imeState();
      const height = await session.page.evaluate(() => window.innerHeight);
      return !native.imeShown && !native.imeInsetVisible && height >= passwordKeyboard.closedInnerHeight - 8;
    }, 8000);
    await sleep(400);
    const afterPasswordBack = { ...(await keyboardState(session.page, "Password", passwordKeyboard.closedInnerHeight)), keyboardPaddingActive: false };
    afterPasswordBack.keyboardPaddingActive = afterPasswordBack.navHidden || afterPasswordBack.mainPaddingBottom < 40;
    await screenshot("auth-password-keyboard-dismissed");
    assertKeyboardDismissed(afterPasswordBack, "password-back");
    observations.push({ check: "password-back", state: afterPasswordBack });
    await tapVisible(session.page, "Inventory");
    await session.page.getByRole("heading", { name: "Inventory" }).waitFor({ timeout: 15000 });
    record("back-dismisses-password-keyboard", "passed", "Android Back dismissed the password keyboard, restored navigation, and allowed later navigation.");

    for (const screen of screens) {
      await tapVisible(session.page, screen.nav);
      await session.page.getByRole("heading", { name: screen.heading }).waitFor({ timeout: 15000 });
      const pathName = await session.page.evaluate(() => location.pathname.replace(/\/$/, "") || "/");
      const expected = screen.path.replace(/\/$/, "");
      if (pathName !== expected && !pathName.endsWith(expected)) {
        throw new Error(`Direct tap opened ${pathName} instead of ${screen.path}`);
      }
    }
    record("nav-taps", "passed", "Each bottom navigation destination opened from a direct tap without locator scrolling.");

    setNavMode("threebutton");
    await sleep(1000);
    const threeMode = assertNavMode("threebutton");
    session = await relaunch(session);
    const threeScreens = await checkAllScreens(session.page, "-threebutton");
    observations.push({ mode: "threebutton", navigation: threeMode, screens: threeScreens });
    record("overflow-threebutton", "passed", "All five primary screens fit the verified three-button viewport.");

    setNavMode("gestural");
    await sleep(800);
    const fontNav = assertNavMode("gesture");
    adbRun(["shell", "settings", "put", "system", "font_scale", "1.0"]);
    session = await relaunch(session);
    const normalFont = await checkAllScreens(session.page, "-font-1.0");
    observations.push({ mode: "font-1.0", navigation: fontNav, screens: normalFont });
    record("normal-text", "passed", "All five primary screens and the profile menu remained usable at font scale 1.0.");

    adbRun(["shell", "settings", "put", "system", "font_scale", "1.3"]);
    session = await relaunch(session);
    const enlarged = await checkAllScreens(session.page, "-font-1.3");
    observations.push({ mode: "font-1.3", navigation: assertNavMode("gesture"), screens: enlarged });
    record("enlarged-text", "passed", "All five primary screens and the profile menu remained usable at font scale 1.3.");
    adbRun(["shell", "settings", "put", "system", "font_scale", "1.0"]);

    const widthRecords = [];
    const widthNav = assertNavMode("gesture");
    for (const font of ["1.0", "1.3"]) {
      adbRun(["shell", "settings", "put", "system", "font_scale", font]);
      for (const cssWidth of [320, 360, 375, 390, 412]) {
        const density = densityForCssWidth(physicalWidth, cssWidth);
        const expected = achievedCssWidth(physicalWidth, density);
        adbRun(["shell", "wm", "density", String(density)]);
        await waitForAndroidReady();
        await sleep(800);
        session = await relaunch(session);
        const probe = await measure(session.page, cssWidth);
        if (Math.abs(probe.innerWidth - cssWidth) > CSS_WIDTH_TOLERANCE || Math.abs(probe.clientWidth - cssWidth) > CSS_WIDTH_TOLERANCE) {
          throw new Error(`Requested ${cssWidth} CSS px at density ${density} measured innerWidth ${probe.innerWidth} and clientWidth ${probe.clientWidth}; expected about ${expected}.`);
        }
        const screensAtWidth = await checkAllScreens(session.page, `-width-${cssWidth}-font-${font}`, cssWidth);
        widthRecords.push({
          requestedWidth: cssWidth,
          font,
          density,
          expectedCssWidth: expected,
          measuredInnerWidth: probe.innerWidth,
          measuredClientWidth: probe.clientWidth,
          tolerance: CSS_WIDTH_TOLERANCE,
          navigation: assertNavMode("gesture"),
          screens: screensAtWidth,
        });
      }
    }
    observations.push({ mode: "widths", navigation: widthNav, records: widthRecords });
    record("overflow-widths", "passed", "All five primary screens and the profile menu stayed usable at 320, 360, 375, 390, and 412 CSS pixels with normal and enlarged text.");

    await session.browser.close();
    writeFileSync(path.join(reportDir, "a2.1-acceptance.json"), JSON.stringify({ results, observations, original }, null, 2));
    if (results.some((item) => item.status === "failed")) process.exit(1);
  } finally {
    await restoreEmulator(original);
  }
}

main().catch((error) => {
  console.error(error);
  writeFileSync(path.join(reportDir, "a2.1-acceptance.json"), JSON.stringify({ results, observations, error: error instanceof Error ? error.message : String(error) }, null, 2));
  process.exit(1);
});
