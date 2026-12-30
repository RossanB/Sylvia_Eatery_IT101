"use client";

import type { ClosingState, PreviewState, ProductInput } from "@/domain/types";
import type { Repository } from "@/adapters/types";
import { createRetryMap, mutationOutcome, type RetryMemory } from "@/adapters/operation-retry";

const empty: PreviewState = {
  signedIn: false,
  role: "staff",
  displayName: "",
  sessionStatus: "loading",
  mode: "kiosk",
  people: [],
  openShiftId: null,
  openShiftCount: 0,
  products: [],
  movements: [],
  inventoryRevision: 0,
  stocktakes: [],
  posTasks: [],
  attendance: { events: [] },
  closing: {
    posImported: false, importSkipped: false, skipReason: "", pendingProductsNoted: false, spoilageNoted: false,
    shiftsChecked: false, shiftException: false, shiftExceptionReason: "", backupNoted: false, note: "", dayClosed: false,
  },
  restockChecked: {},
  notice: null,
};

function browserMemory(): RetryMemory {
  const key = "sylvia-operations";
  return {
    read() {
      if (typeof sessionStorage === "undefined") return {};
      try {
        const parsed = JSON.parse(sessionStorage.getItem(key) ?? "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const records: Record<string, { id: string; fingerprint: string }> = {};
        for (const [intent, item] of Object.entries(parsed)) {
          if (!item || typeof item !== "object") continue;
          const row = item as { id?: unknown; fingerprint?: unknown };
          if (typeof row.id === "string" && typeof row.fingerprint === "string") records[intent] = { id: row.id, fingerprint: row.fingerprint };
        }
        return records;
      } catch {
        return {};
      }
    },
    write(value) {
      if (typeof sessionStorage !== "undefined") sessionStorage.setItem(key, JSON.stringify(value));
    },
  };
}

export function createKioskStore(): Repository {
  let state: PreviewState = empty;
  let generation = 0;
  const listeners = new Set<() => void>();
  const retries = createRetryMap(browserMemory(), () => crypto.randomUUID());
  const publish = (next: PreviewState) => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const request = async (path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const stamp = generation;
    const response = await fetch(path, {
      method: body ? "POST" : "GET",
      credentials: "include",
      headers: { "content-type": "application/json", "x-sylvia-request": "1" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await response.json() as Record<string, unknown>;
    const outcome = mutationOutcome(response.status, payload, stamp === generation);
    if (!outcome.ok) {
      if ((outcome.session === "locked" || outcome.session === "unauthenticated") && stamp === generation) {
        generation += 1;
        publish({ ...empty, sessionStatus: outcome.session === "locked" ? "locked" : "unauthenticated" });
      }
      throw new Error(outcome.error);
    }
    if (stamp !== generation) throw new Error("That session is no longer active.");
    return payload;
  };
  const refresh = async () => {
    const stamp = generation;
    try {
      const payload = await request("/api/state");
      if (stamp !== generation) return;
      publish({ ...empty, ...payload, mode: "kiosk", sessionStatus: "ready" });
    } catch {
      if (stamp === generation && state.sessionStatus !== "locked" && state.sessionStatus !== "unauthenticated") {
        publish({ ...empty, sessionStatus: state.signedIn ? "error" : "unauthenticated" });
      }
    }
  };
  void refresh();
  const call = async (intent: string, path: string, body: unknown, fingerprintBody: unknown = body) => {
    const operationId = retries.idFor(intent, fingerprintBody);
    try {
      const payload = await request(path, { operationId, ...(body as object) });
      if (payload.ok !== true) return { ok: false as const, error: typeof payload.error === "string" ? payload.error : "The kiosk request failed." };
      retries.clear(intent);
      await refresh();
      return payload as Record<string, unknown> & { ok: true };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : "The kiosk request failed." };
    }
  };
  return {
    getState: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    signIn: (loginName, password) => { void request("/api/session/sign-in", { loginName, password }).then(() => refresh()).catch(() => publish({ ...empty, sessionStatus: "unauthenticated" })); },
    signOut: () => {
      generation += 1;
      retries.clearAll();
      if (typeof sessionStorage !== "undefined") for (const key of Object.keys(sessionStorage)) if (key.startsWith("sylvia-")) sessionStorage.removeItem(key);
      publish({ ...empty, sessionStatus: "unauthenticated" });
      void request("/api/session/sign-out", { operationId: crypto.randomUUID() }).catch(() => undefined);
    },
    lockSession: () => {
      generation += 1;
      publish({ ...empty, sessionStatus: "locked" });
      void request("/api/session/lock", { operationId: crypto.randomUUID() }).catch(() => undefined);
    },
    unlockSession: (password) => { void request("/api/session/unlock", { operationId: crypto.randomUUID(), password }).then(() => refresh()).catch(() => publish({ ...empty, sessionStatus: "locked" })); },
    syncNow: () => { void request("/api/sync", { operationId: crypto.randomUUID() }).then(() => refresh()).catch(() => refresh()); },
    reconcileConflict: async (conflictId, reason, action, replacement) => {
      try {
        const payload = await request("/api/sync/reconcile", { conflictId, reason, action, replacement });
        if (payload.ok !== true) return { ok: false as const, error: typeof payload.error === "string" ? payload.error : "The conflict stayed open." };
        await refresh();
        return { ok: true as const, held: payload.held === true };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The conflict stayed open." };
      }
    },
    setRole: () => undefined,
    changePassword: () => undefined,
    disableEmployee: () => ({ ok: false, error: "Employee changes stay in the cloud." }),
    saveProduct: async (input: ProductInput, existingId?: string) => {
      const cents = input.sellingPrice.trim() === "" ? undefined : Math.round(Number(input.sellingPrice) * 100);
      const business = {
        name: input.name, category: input.category, barcode: input.barcode ?? null, reviewNote: input.reviewNote ?? "",
        sellingPrice: input.sellingPrice, confirmZero: input.confirmZeroPrice === true,
      };
      const intent = existingId ? `product:${existingId}` : "product:new";
      const id = existingId ?? retries.idFor(intent, business);
      const saved = await call(intent, "/api/products", {
        productId: id, name: input.name, sourceLabel: input.name, category: input.category, barcode: input.barcode,
        priceCentavos: Number.isFinite(cents) ? cents : undefined, confirmZero: input.confirmZeroPrice === true, reviewNote: input.reviewNote,
      }, business);
      return saved.ok ? { ok: true, id } : saved;
    },
    approveProduct: (id) => call(`approve:${id}`, "/api/products/active", { productId: id, name: state.products.find((product) => product.id === id)?.name ?? "", priceCentavos: null, category: state.products.find((product) => product.id === id)?.category ?? "" }),
    postMovement: (input) => {
      const intent = input.submissionId ?? crypto.randomUUID();
      return call(intent, input.type === "receipt" ? "/api/stock/receipt" : "/api/stock/removal", { ...input, expiresOn: input.expiryOn }).then((saved) => saved.ok ? { ok: true as const, duplicate: false } : saved);
    },
    postReceiptLines: (lines, submissionId) => call(submissionId, "/api/stock/receipt", { lines: lines.map((line) => ({ productId: line.productId, quantity: line.quantity, note: line.note, expiresOn: line.expiryOn })) }).then((saved) => saved.ok ? { ok: true as const, duplicate: false } : saved),
    postProduction: (lines, submissionId) => call(submissionId, "/api/stock/production", { lines }),
    setCost: (productId, costCentavos, confirmZero) => call(`cost:${productId}`, "/api/products/cost", { productId, costCentavos, confirmZero: confirmZero === true }),
    addAlias: (productId, alias) => call(`alias:${productId}`, "/api/products/alias", { productId, alias }),
    setUnit: (productId, packFactor) => call(`unit:${productId}`, "/api/products/unit", { productId, packFactor }),
    lookupBarcode: async (barcode) => {
      try {
        const payload = await request("/api/products/barcode", { operationId: crypto.randomUUID(), barcode });
        if (payload.ok !== true || typeof payload.id !== "string") return { ok: false as const, error: "No product uses that barcode." };
        return { ok: true as const, id: payload.id, name: typeof payload.name === "string" ? payload.name : "" };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "No product uses that barcode." };
      }
    },
    countProduct: async (productId, counted, options) => {
      const business = { productId, counted, confirmZero: options?.confirmZero === true };
      const submissionId = retries.idFor(`count:${productId}`, business);
      const saved = await call(`count:${productId}`, "/api/stock/count", { ...business, submissionId }, business);
      return saved.ok ? { ok: true as const, pending: saved.pending === true } : saved;
    },
    reviewStocktake: (id, decision) => call(`decision:${id}:${decision}`, "/api/stock/decision", { submissionId: id, decision }),
    clock: (kind) => call(`clock:${kind}`, "/api/attendance/clock", { kind }),
    toggleBreak: () => call("break", "/api/attendance/break", {}),
    correctShift: (reason, at, resolveBreakAt, shiftId, clockOut) => call(`correct:${shiftId ?? state.openShiftId ?? "shift"}`, "/api/attendance/correction", {
      shiftId: shiftId ?? state.openShiftId, reason, clockIn: at, clockOut: clockOut ?? null, breakEnd: resolveBreakAt ?? null,
    }),
    setClosing: (patch: Partial<ClosingState>) => call("closing-open", "/api/closing", { dayStatus: "open", checklist: { ...state.closing, ...patch } }),
    finishClosing: () => call("closing-finish", "/api/closing", { dayStatus: "closed", checklist: state.closing }),
    reopenClosing: (reason?: string) => call("closing-reopen", "/api/closing", { dayStatus: "open", checklist: state.closing, reason: reason ?? "" }),
    toggleRestock: (id) => call(`restock:${id}`, "/api/restock", { id }),
    setRestockTarget: (id, target) => call(`restock-target:${id}`, "/api/restock-target", { id, target }),
    stageImport: (input) => call(`import:${input.fileName}:${input.text.length}`, "/api/imports/stage", input),
    cancelImport: (jobId) => call(`import-cancel:${jobId}`, "/api/imports/cancel", { jobId }),
    reselectImport: (jobId, text) => call(`import-reselect:${jobId}`, "/api/imports/reselect", { jobId, text }),
    reviewImport: (rowId, action, productId, expectedVersion) => call(`import-review:${rowId}:${action}:${productId ?? ""}:${expectedVersion}`, "/api/imports/review", { rowId, action, productId, expectedVersion }),
    completePosTask: (id) => call(`pos:${id}`, "/api/pos-task", { id }),
    setTracking: (productId, enabled) => call(`track:${productId}`, "/api/tracking", { productId, enabled }),
  };
}
