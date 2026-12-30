import type { PreviewState, Product } from "@/domain/types";

export function personableFirstName(displayName: string): string | null {
  const trimmed = displayName.trim();
  if (!trimmed) return null;
  if (/^item(\s|$|-)/i.test(trimmed) || /item\s*\d/i.test(trimmed)) return null;
  if (/\badmin$/i.test(trimmed) && /(item|example|test|demo|\d)/i.test(trimmed)) return null;
  const first = trimmed.split(/\s+/)[0]?.replace(/[,.]/g, "") ?? "";
  if (!first || /^item\d*$/i.test(first)) return null;
  return first;
}

export function manilaDayPart(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "numeric", hourCycle: "h23" }).format(date));
  return hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
}

export function adminGreeting(displayName: string, dayPart = manilaDayPart()): string {
  const hello = `Good ${dayPart}`;
  const name = personableFirstName(displayName);
  return name ? `${hello}, ${name}` : hello;
}

function relativeMinutesAgo(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const minutes = Math.floor((Date.now() - parsed) / 60_000);
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours} hour${hours === 1 ? "" : "s"} ago`;
  return null;
}

export function adminStatusLine(state: PreviewState, online: boolean): string {
  const notice = state.notice ?? "";
  if (/offline/i.test(notice) || (!online && state.signedIn)) return "Offline";
  if (/waiting for administrator approval/i.test(notice)) return "Waiting for approval";
  if (/not allowed|password change|reconnect/i.test(notice)) return "Needs attention";
  if ((state.conflicts?.length ?? 0) > 0) return "Needs attention";
  const pending = state.pendingEvents?.length ?? 0;
  if (pending > 0) return `${pending} change${pending === 1 ? "" : "s"} pending`;
  const relative = relativeMinutesAgo(state.lastSyncedAt ?? extractSyncIso(state.syncBanner ?? ""));
  if (relative) return relative;
  if (state.syncBanner?.includes("Last confirmed")) return "Synced";
  if (state.sessionStatus === "loading") return "Loading shop records";
  if (state.syncBanner?.includes("not synchronized")) return "Not synced yet";
  if (!state.lastSyncedAt && !state.syncBanner?.includes("Last confirmed")) return "Loading shop records";
  return online ? "Synced" : "Offline";
}

function extractSyncIso(syncBanner: string): string | null {
  const match = syncBanner.match(/Last confirmed cloud update:\s*(.+)\./i);
  if (!match?.[1]) return null;
  const parsed = Date.parse(match[1]);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function stockAttentionLabel(product: Product): string | null {
  if (!product.trackingEnabled) return null;
  if (product.onHand === null) return "Not counted";
  if (product.onHand === 0) return "Out of stock";
  if (product.restockTarget !== null && product.onHand <= product.restockTarget) return "Running low";
  return null;
}

export function stockQuantityLabel(product: Product): string {
  if (!product.trackingEnabled) return "Tracking off";
  if (product.onHand === null) return "Not counted";
  return `On hand: ${formatStockCount(product.onHand, product.baseUnit)}`;
}

export function stockCardAttention(product: Product): string | null {
  const attention = stockAttentionLabel(product);
  if (!attention || attention === stockQuantityLabel(product)) return null;
  return attention;
}

export function stockAttentionTone(label: string | null): "honey" | "terracotta" | "line" {
  if (label === "Out of stock") return "terracotta";
  if (label === "Running low" || label === "Not counted") return "honey";
  return "line";
}

export function stockAttentionClass(label: string | null): string {
  if (label === "Out of stock") return "text-terracotta";
  if (label === "Running low" || label === "Expiring" || label === "Expiring batch") return "text-amber";
  if (label === "Not counted") return "text-ink";
  return "text-ink";
}

export function stockCountUnit(baseUnit: Product["baseUnit"], quantity: number): string {
  if (baseUnit === "gram") return "g";
  if (baseUnit === "milliliter") return "ml";
  return quantity === 1 ? "pc" : "pcs";
}

export function formatStockCount(quantity: number, baseUnit: Product["baseUnit"]): string {
  return `${quantity} ${stockCountUnit(baseUnit, quantity)}`;
}

export function isDurableAdminNotice(notice: string | null | undefined): boolean {
  if (!notice) return false;
  return /offline|reconnect|approval|not allowed|password|conflict|Synchronization|sequence|enroll|unavailable|failed|cannot|needs attention|waiting for|refused|rejected/i.test(notice);
}

export function screenActionNotice(notice: string | null | undefined): string | null {
  if (!notice || isDurableAdminNotice(notice)) return null;
  return notice;
}