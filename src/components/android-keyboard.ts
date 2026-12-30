let closedViewportHeight = 0;

export function isTextEntry(node: EventTarget | null): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  const tag = node.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function keyboardLikelyVisibleFromMetrics({
  innerHeight,
  visualHeight,
  closedHeight,
}: {
  innerHeight: number;
  visualHeight: number;
  closedHeight: number;
}): boolean {
  if (innerHeight < closedHeight - 80) return true;
  if (closedHeight - visualHeight > 80) return true;
  return visualHeight < closedHeight * 0.75;
}

export function keyboardLikelyVisibleFromState({
  innerHeight,
  visualHeight,
  closedHeight,
  textEntryFocused,
}: {
  innerHeight: number;
  visualHeight: number;
  closedHeight: number;
  textEntryFocused: boolean;
}): boolean {
  if (textEntryFocused) return true;
  return keyboardLikelyVisibleFromMetrics({ innerHeight, visualHeight, closedHeight });
}

function viewportMetrics() {
  const viewport = window.visualViewport;
  const innerHeight = window.innerHeight;
  const visualHeight = viewport?.height ?? innerHeight;
  if (closedViewportHeight === 0) closedViewportHeight = Math.max(innerHeight, visualHeight);
  const focused = isTextEntry(document.activeElement);
  if (!focused && innerHeight >= closedViewportHeight - 8 && visualHeight >= closedViewportHeight - 8) {
    closedViewportHeight = Math.max(innerHeight, visualHeight);
  }
  return { innerHeight, visualHeight, closedHeight: closedViewportHeight, focused };
}

export function keyboardMetricsVisible(): boolean {
  const metrics = viewportMetrics();
  return keyboardLikelyVisibleFromMetrics(metrics);
}

function nativeImeOpen(): boolean | null {
  const value = document.documentElement.getAttribute("data-sylvia-ime");
  if (value === "open") return true;
  if (value === "closed") return false;
  return null;
}

export function chromeKeyboardLikelyVisible(): boolean {
  const native = nativeImeOpen();
  if (native === true) return true;
  if (native === false) return false;
  return keyboardMetricsVisible();
}

export function keyboardLikelyVisible(): boolean {
  const native = nativeImeOpen();
  if (native === true) return true;
  if (native === false) return false;
  const metrics = viewportMetrics();
  return keyboardLikelyVisibleFromState({
    innerHeight: metrics.innerHeight,
    visualHeight: metrics.visualHeight,
    closedHeight: metrics.closedHeight,
    textEntryFocused: metrics.focused,
  });
}

export function subscribeAndroidKeyboard(
  listener: (open: boolean) => void,
  detect: () => boolean = keyboardLikelyVisible,
): () => void {
  let open = false;
  let closeTimer = 0;
  const update = () => {
    const next = detect();
    if (next) {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
      if (!open) {
        open = true;
        listener(true);
      }
      return;
    }
    if (!open || closeTimer) return;
    const native = document.documentElement.getAttribute("data-sylvia-ime");
    const delay = native === "closed" ? 80 : 400;
    closeTimer = window.setTimeout(() => {
      closeTimer = 0;
      if (detect()) return;
      open = false;
      listener(false);
    }, delay);
  };
  update();
  const poll = window.setInterval(update, 200);
  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  window.addEventListener("focusin", update);
  window.addEventListener("focusout", update);
  window.addEventListener("orientationchange", update);
  window.addEventListener("sylvia-ime", update);
  return () => {
    window.clearInterval(poll);
    window.clearTimeout(closeTimer);
    window.visualViewport?.removeEventListener("resize", update);
    window.visualViewport?.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
    window.removeEventListener("focusin", update);
    window.removeEventListener("focusout", update);
    window.removeEventListener("orientationchange", update);
    window.removeEventListener("sylvia-ime", update);
  };
}

function safeTop() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--sylvia-safe-top");
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function visualPan() {
  return Math.max(0, window.visualViewport?.offsetTop ?? 0);
}

function visibleBounds() {
  const pan = visualPan();
  return { top: pan + safeTop() + 8, bottom: pan + window.innerHeight - 8 };
}

function fullyVisible(node: HTMLElement) {
  const bounds = visibleBounds();
  const rect = node.getBoundingClientRect();
  return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
}

function shellScroller() {
  const shell = document.querySelector(".sylvia-android-shell");
  return shell instanceof HTMLElement ? shell : null;
}

function submitIsVisible() {
  const submit = document.querySelector<HTMLElement>("form button[type='submit']");
  if (!submit) return true;
  return submit.getBoundingClientRect().bottom <= visibleBounds().bottom;
}

export function restoreShellScroll(): void {
  const shell = shellScroller();
  if (shell) shell.scrollTop = 0;
}

export function keepTopClear(): void {
  const bounds = visibleBounds();
  const shell = shellScroller();
  const nodes = [
    document.querySelector("main h1"),
    document.activeElement instanceof HTMLElement ? (document.activeElement.closest("label") ?? document.activeElement) : null,
  ];
  const before = shell?.scrollTop ?? 0;
  for (const node of nodes) {
    if (!(node instanceof HTMLElement) || !shell) continue;
    const top = node.getBoundingClientRect().top;
    if (top < bounds.top) shell.scrollBy(0, top - bounds.top);
  }
  if (shell && !submitIsVisible()) shell.scrollTop = before;
}

export function scrollFocusedControlIntoView(): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !isTextEntry(active)) return;
  const labeled = active.closest("label") ?? active.parentElement ?? active;
  if (!fullyVisible(active) || labeled.getBoundingClientRect().top < visibleBounds().top) {
    labeled.scrollIntoView({ block: "center", inline: "nearest" });
  }
  const form = active.closest("form");
  const submit = form?.querySelector<HTMLElement>("button[type='submit']");
  if (submit && fullyVisible(active)) {
    const overflow = submit.getBoundingClientRect().bottom - visibleBounds().bottom;
    if (overflow > 0) {
      const scroller = labeled.closest(".sylvia-android-shell");
      if (scroller instanceof HTMLElement) scroller.scrollBy(0, overflow + 16);
      else submit.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  const labelTop = labeled.getBoundingClientRect().top;
  const minTop = Math.max(visibleBounds().top, visualPan() + safeTop() + 16);
  if (labelTop < minTop || !fullyVisible(active)) {
    labeled.scrollIntoView({ block: "start", inline: "nearest" });
    const scroller = labeled.closest(".sylvia-android-shell");
    const nextTop = labeled.getBoundingClientRect().top;
    if (scroller instanceof HTMLElement && nextTop < minTop) scroller.scrollBy(0, nextTop - minTop);
  }
  keepTopClear();
}

export function keepSubmitVisible(): void {
  const submit = document.querySelector<HTMLElement>("form button[type='submit']");
  const shell = document.querySelector<HTMLElement>(".sylvia-android-shell");
  if (!submit || !shell) return;
  const overflow = submit.getBoundingClientRect().bottom - visibleBounds().bottom;
  if (overflow > 0) shell.scrollBy(0, overflow);
  keepTopClear();
}

export function syncVisualViewportPan(): void {
  const offset = Math.max(0, window.visualViewport?.offsetTop ?? 0);
  document.documentElement.style.setProperty("--sylvia-visual-pan", `${offset}px`);
}

export function dismissKeyboard(): boolean {
  const active = document.activeElement;
  if (!isTextEntry(active) && !keyboardLikelyVisible()) return false;
  if (active instanceof HTMLElement) active.blur();
  return true;
}
