import type { AttendanceEvent, Product, Role, ShiftState } from "@/domain/types";

export function catalogCounts(products: Product[]) {
  return {
    drafts: products.filter((product) => product.origin === "local-draft").length,
    samples: products.filter((product) => product.origin === "sample").length,
    session: products.filter((product) => product.origin === "session").length,
    missingPrice: products.filter((product) => product.sellingPriceCentavos === null && product.status !== "archived").length,
    notCounted: products.filter((product) => product.onHand === null && product.trackingEnabled && product.status !== "archived").length,
  };
}

export function visibleForPriceCheck(product: Product, role: Role) {
  if (product.status === "archived") return false;
  if (role === "staff" && product.status !== "active") return false;
  return true;
}

export function searchProducts(products: Product[], query: string, role: Role) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches = (product: Product) => [product.name, product.sku ?? "", product.barcode ?? "", ...(product.aliases ?? [])]
    .some((field) => field.toLowerCase().includes(needle));
  const rank = (product: Product) => {
    if (product.barcode?.toLowerCase() === needle) return 0;
    if (product.name.toLowerCase() === needle) return 1;
    return 2;
  };
  return products
    .filter((product) => visibleForPriceCheck(product, role) && matches(product))
    .sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
}

export function shiftState(events: AttendanceEvent[]): ShiftState {
  let state: ShiftState = "off";
  for (const event of [...events].reverse()) {
    if (event.kind === "in") state = "on";
    if (event.kind === "break-start") state = "break";
    if (event.kind === "break-end") state = "on";
    if (event.kind === "out") state = "off";
  }
  return state;
}

export function workedMinutes(events: AttendanceEvent[], now = Date.now()) {
  const ordered = [...events].reverse();
  let cursor: number | null = null;
  let onBreak = false;
  let minutes = 0;
  const closeSpan = (until: number) => {
    if (cursor !== null && !onBreak) minutes += Math.max(0, until - cursor) / 60000;
    cursor = until;
  };
  for (const event of ordered) {
    const at = Date.parse(event.at);
    if (Number.isNaN(at)) continue;
    if (event.kind === "in") cursor = at;
    if (event.kind === "break-start") {
      closeSpan(at);
      onBreak = true;
    }
    if (event.kind === "break-end") {
      cursor = at;
      onBreak = false;
    }
    if (event.kind === "out") {
      closeSpan(at);
      cursor = null;
      onBreak = false;
    }
  }
  if (cursor !== null && !onBreak && !Number.isNaN(now)) minutes += Math.max(0, now - cursor) / 60000;
  return Math.floor(minutes);
}

export function currentShiftMinutes(events: AttendanceEvent[], now = Date.now()) {
  if (shiftState(events) === "off") return 0;
  const chronological = [...events].reverse();
  let start = 0;
  chronological.forEach((event, index) => {
    if (event.kind === "in") start = index;
  });
  return workedMinutes([...chronological.slice(start)].reverse(), now);
}

export function formatManila(iso: string) {
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}
