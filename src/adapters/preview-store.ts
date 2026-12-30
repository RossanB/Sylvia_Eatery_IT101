import { shiftState } from "@/domain/catalog";
import { MAX_QUANTITY, pesosToCentavos, productSchema } from "@/domain/schemas";
import type {
  AttendanceEvent,
  ClosingState,
  Movement,
  MovementType,
  PreviewState,
  Product,
  ProductInput,
  Role,
  StocktakeSubmission,
} from "@/domain/types";

const emptyClosing = (): ClosingState => ({
  posImported: false,
  importSkipped: false,
  skipReason: "",
  pendingProductsNoted: false,
  spoilageNoted: false,
  shiftsChecked: false,
  shiftException: false,
  shiftExceptionReason: "",
  backupNoted: false,
  note: "",
  dayClosed: false,
});

function stamp() {
  return new Date().toISOString();
}

function nextId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function needAdmin(role: Role) {
  return role === "admin" ? null : "You need an admin to do that.";
}

const postableMovements = new Set<MovementType>(["receipt", "damage", "spoilage", "supplier_return", "manual_removal"]);

function quantityError(quantity: number, allowZero: boolean) {
  if (!Number.isSafeInteger(quantity) || quantity >= MAX_QUANTITY) return "That quantity is too large.";
  if (quantity < 0 || (!allowZero && quantity === 0)) return "Enter a whole number greater than zero.";
  return null;
}

function expiryError(value: string | undefined) {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return "Use an expiry date like 2026-12-31, or leave it blank.";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return "That expiry date is not a real calendar date.";
  }
  return null;
}

function eventTime(at: string) {
  if (typeof at !== "string" || at.trim().length === 0) return null;
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? null : parsed;
}

function stockEligible(product: Product | undefined) {
  if (!product) return "Choose a product.";
  if (product.status === "archived") return "Archived products are not part of new stock actions.";
  if (!product.trackingEnabled) return "Stock tracking is off for this product.";
  return null;
}

export function createPreviewStore(products: Product[]) {
  let state: PreviewState = {
    signedIn: false,
    role: "admin",
    displayName: "",
    sessionStatus: "ready",
    mode: "preview",
    people: [
      { profileId: "sample-admin", displayName: "Sample administrator", disabled: false, role: "admin" },
      { profileId: "sample-staff", displayName: "Sample cashier", disabled: false, role: "staff" },
    ],
    openShiftId: null,
    openShiftCount: 0,
    products: products.map((product) => ({ ...product, batches: [...product.batches] })),
    movements: [],
    inventoryRevision: 0,
    stocktakes: [],
    posTasks: [],
    attendance: { events: [] },
    closing: emptyClosing(),
    restockChecked: {},
    notice: null,
  };
  const listeners = new Set<() => void>();
  const seenSubmissions = new Set<string>();

  function applyAdjustment(productId: string, counted: number, note: string) {
    const denied = needAdmin(state.role);
    if (denied) return { ok: false as const, error: denied };
    const product = state.products.find((item) => item.id === productId);
    const eligible = stockEligible(product);
    if (eligible || !product) return { ok: false as const, error: eligible ?? "Choose a product." };
    const error = quantityError(counted, true);
    if (error) return { ok: false as const, error };
    if (product.onHand === null) return { ok: false as const, error: "Count this product first." };
    const trimmed = note.trim();
    if (!trimmed) return { ok: false as const, error: "Add a short note." };
    const movement: Movement = {
      id: nextId("mov"),
      productId,
      type: "adjustment",
      quantityBase: counted - product.onHand,
      note: trimmed,
      at: stamp(),
      appliesToOnHand: true,
      submissionId: null,
    };
    set((current) => ({
      ...current,
      inventoryRevision: current.inventoryRevision + 1,
      products: current.products.map((item) => (item.id === productId ? { ...item, onHand: counted } : item)),
      movements: [movement, ...current.movements],
      notice: "Admin count applied in this preview.",
    }));
    return { ok: true as const };
  }

  const emit = () => listeners.forEach((listener) => listener());
  const set = (recipe: (current: PreviewState) => PreviewState) => {
    state = recipe(state);
    emit();
  };

  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signIn(displayName: string) {
      set((current) => ({ ...current, signedIn: true, displayName, notice: null }));
    },
    signOut() {
      set((current) => ({ ...current, signedIn: false, displayName: "", notice: null }));
    },
    setRole(role: Role) {
      set((current) => ({ ...current, role }));
    },
    changePassword() {
      set((current) => ({ ...current, notice: "Password changes are not part of this preview." }));
    },
    disableEmployee() {
      return { ok: false as const, error: "Adding and disabling accounts is not part of this preview." };
    },
    async listDevices() {
      return {
        ok: true as const,
        devices: [
          {
            id: "sample-kiosk",
            label: "Sample shop kiosk",
            deviceClass: "windows_kiosk",
            activationState: "active",
            originEnabled: true,
            boundProfileId: null,
            boundDisplayName: null,
            boundRole: null,
            generation: 1,
            revoked: false,
            createdAt: "2026-12-22T00:00:00.000Z",
          },
          {
            id: "sample-admin-phone",
            label: "Sample administrator phone",
            deviceClass: "admin_android",
            activationState: "active",
            originEnabled: false,
            boundProfileId: "sample-admin",
            boundDisplayName: "Sample administrator",
            boundRole: "admin",
            generation: 1,
            revoked: false,
            createdAt: "2026-12-22T00:00:00.000Z",
          },
        ],
      };
    },
    async listDeviceRegistrations() {
      return {
        ok: true as const,
        requests: [
          {
            id: "sample-pending",
            requestOrigin: "device",
            status: "pending",
            label: "Sample pending phone",
            requestedClass: null,
            intendedProfileId: null,
            intendedDisplayName: null,
            deviceId: "sample-pending-device",
            claimed: true,
            createdAt: "2026-12-22T00:00:00.000Z",
            pairingExpiresAt: "2026-12-22T00:15:00.000Z",
            approvalExpiresAt: "2026-12-23T00:00:00.000Z",
          },
        ],
      };
    },
    async createDeviceRegistration() {
      return { ok: false as const, error: "Device registration is not saved in this preview." };
    },
    async approveDeviceRegistration() {
      return { ok: false as const, error: "Device approval is not saved in this preview." };
    },
    async cancelDeviceRegistration() {
      return { ok: false as const, error: "Device registration cancellation is not saved in this preview." };
    },
    async refuseDeviceRegistration() {
      return { ok: false as const, error: "Device registration refusal is not saved in this preview." };
    },
    async disableDevice() {
      return { ok: false as const, error: "Device disablement is not saved in this preview." };
    },
    async revokeDevice() {
      return { ok: false as const, error: "Device revocation is not saved in this preview." };
    },
    async replaceDevice() {
      return { ok: false as const, error: "Device replacement is not saved in this preview." };
    },
    clearNotice() {
      set((current) => ({ ...current, notice: null }));
    },
    saveProduct(input: ProductInput, existingId?: string) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const parsed = productSchema.safeParse(input);
      if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0]?.message ?? "Check the product." };
      const price = pesosToCentavos(parsed.data.sellingPrice);
      if (price === "invalid") return { ok: false as const, error: "That price is not a valid peso amount." };
      if (price === 0 && !input.confirmZeroPrice) {
        return { ok: false as const, error: "Confirm that the selling price is really zero." };
      }
      if (existingId) {
        const previous = state.products.find((product) => product.id === existingId);
        if (!previous) return { ok: false as const, error: "That product is not in this preview." };
        const nextNote = parsed.data.reviewNote || null;
        const history = previous.reviewNote && previous.reviewNote !== nextNote
          ? [...previous.reviewHistory, { at: stamp(), note: previous.reviewNote }]
          : previous.reviewHistory;
        set((current) => ({
          ...current,
          products: current.products.map((product) =>
            product.id === existingId
              ? {
                  ...product,
                  name: parsed.data.name,
                  sourceLabel: product.origin === "session" ? parsed.data.name : product.sourceLabel,
                  category: parsed.data.category || null,
                  reviewNote: nextNote,
                  reviewHistory: history,
                  sellingPriceCentavos: price,
                }
              : product,
          ),
          posTasks:
            previous.sellingPriceCentavos === price
              ? current.posTasks
              : [
                  {
                    id: nextId("pos"),
                    productId: previous.id,
                    productName: parsed.data.name,
                    oldPriceCentavos: previous.sellingPriceCentavos,
                    newPriceCentavos: price,
                    done: false,
                  },
                  ...current.posTasks,
                ],
          notice: "Saved in this preview only. Reload clears it. The POS is unchanged.",
        }));
        return { ok: true as const, id: existingId };
      }
      const id = nextId("session");
      const product: Product = {
        id,
        sourceLabel: parsed.data.name,
        name: parsed.data.name,
        category: parsed.data.category || null,
        status: "active",
        reviewStatus: null,
        reviewNote: parsed.data.reviewNote || null,
        reviewHistory: [],
        sellingPriceCentavos: price,
        onHand: null,
        trackingEnabled: true,
        restockTarget: null,
        batches: [],
        baseUnit: "piece",
        origin: "session",
      };
      set((current) => ({
        ...current,
        products: [product, ...current.products],
        posTasks:
          price === null
            ? current.posTasks
            : [
                {
                  id: nextId("pos"),
                  productId: id,
                  productName: parsed.data.name,
                  oldPriceCentavos: null,
                  newPriceCentavos: price,
                  done: false,
                },
                ...current.posTasks,
              ],
        notice: "Added in this preview only. Reload clears it.",
      }));
      return { ok: true as const, id };
    },
    postMovement(input: { productId: string; type: MovementType; quantity: number; note: string; expiryOn?: string; submissionId?: string }) {
      if (input.submissionId && seenSubmissions.has(input.submissionId)) return { ok: true as const, duplicate: true };
      if (!postableMovements.has(input.type)) return { ok: false as const, error: "That stock action is not available here." };
      const product = state.products.find((item) => item.id === input.productId);
      const eligible = stockEligible(product);
      if (eligible || !product) return { ok: false as const, error: eligible ?? "Choose a product." };
      if (state.role === "staff" && input.type !== "receipt" && input.type !== "damage" && input.type !== "spoilage") {
        return { ok: false as const, error: "You need an admin to do that." };
      }
      const note = input.note.trim();
      if (!note) return { ok: false as const, error: "Add a short note." };
      const dated = expiryError(input.type === "receipt" ? input.expiryOn : undefined);
      if (dated) return { ok: false as const, error: dated };
      const error = quantityError(input.quantity, false);
      if (error) return { ok: false as const, error };
      const adding = input.type === "receipt";
      const signed = adding ? input.quantity : -input.quantity;
      const counted = product.onHand !== null;
      if (!counted && !adding && input.type !== "damage" && input.type !== "spoilage") {
        return { ok: false as const, error: "Count this product before using that stock action." };
      }
      if (counted && product.onHand! + signed < 0) {
        return { ok: false as const, error: "That would take the quantity below zero." };
      }
      if (counted && product.onHand! + signed >= MAX_QUANTITY) {
        return { ok: false as const, error: "That quantity is too large." };
      }
      const movement: Movement = {
        id: nextId("mov"),
        productId: product.id,
        type: input.type,
        quantityBase: signed,
        note,
        at: stamp(),
        appliesToOnHand: counted,
        submissionId: input.submissionId ?? null,
      };
      if (input.submissionId) seenSubmissions.add(input.submissionId);
      set((current) => ({
        ...current,
        inventoryRevision: current.inventoryRevision + 1,
        movements: [movement, ...current.movements],
        products: current.products.map((item) => {
          if (item.id !== product.id) return item;
          const batches = adding
            ? [{ id: nextId("batch"), quantityBase: input.quantity, expiryOn: input.expiryOn?.trim() || null, receivedAt: movement.at }, ...item.batches]
            : item.batches;
          return { ...item, batches, onHand: counted ? item.onHand! + signed : item.onHand };
        }),
        notice: counted ? "Stock updated in this preview only." : "Recorded. On hand stays Not counted until someone counts the shelf.",
      }));
      return { ok: true as const, duplicate: false };
    },
    countProduct(productId: string, counted: number, options?: { confirmZero?: boolean }) {
      const product = state.products.find((item) => item.id === productId);
      const eligible = stockEligible(product);
      if (eligible || !product) return { ok: false as const, error: eligible ?? "Choose a product." };
      const error = quantityError(counted, true);
      if (error) return { ok: false as const, error };
      if (counted === 0 && !options?.confirmZero) return { ok: false as const, error: "Confirm that the count is really zero." };
      if (product.onHand === null) {
        const movement: Movement = {
          id: nextId("mov"),
          productId,
          type: "opening",
          quantityBase: counted,
          note: "First count",
          at: stamp(),
          appliesToOnHand: true,
          submissionId: null,
        };
        set((current) => ({
          ...current,
          inventoryRevision: current.inventoryRevision + 1,
          products: current.products.map((item) => (item.id === productId ? { ...item, onHand: counted } : item)),
          movements: [movement, ...current.movements],
          notice: counted === 0 ? "Counted as in stock: 0. This is not the same as Not counted." : "First count saved in this preview.",
        }));
        return { ok: true as const, pending: false };
      }
      if (product.onHand === counted) {
        const movement: Movement = {
          id: nextId("mov"),
          productId,
          type: "verification",
          quantityBase: 0,
          note: "Count matches",
          at: stamp(),
          appliesToOnHand: false,
          submissionId: null,
        };
        set((current) => ({
          ...current,
          movements: [movement, ...current.movements],
          notice: "Count matches. No quantity change.",
        }));
        return { ok: true as const, pending: false };
      }
      if (state.role !== "admin") {
        const submission: StocktakeSubmission = {
          id: nextId("count"),
          productId,
          productName: product.name,
          recordedQuantity: product.onHand,
          submittedQuantity: counted,
          difference: counted - product.onHand,
          at: stamp(),
          revision: state.inventoryRevision,
          status: "pending",
        };
        set((current) => ({
          ...current,
          stocktakes: [submission, ...current.stocktakes],
          notice: "Count saved as waiting for an admin. The quantity is unchanged.",
        }));
        return { ok: true as const, pending: true };
      }
      const applied = applyAdjustment(productId, counted, "Admin count adjustment");
      if (!applied.ok) return applied;
      return { ok: true as const, pending: false };
    },
    reviewStocktake(id: string, decision: "approved" | "rejected") {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const submission = state.stocktakes.find((item) => item.id === id);
      if (!submission || submission.status !== "pending") return { ok: false as const, error: "That count is not waiting." };
      if (decision === "rejected") {
        set((current) => ({
          ...current,
          stocktakes: current.stocktakes.map((item) => (item.id === id ? { ...item, status: "rejected" } : item)),
          notice: "Count rejected. Stock is unchanged.",
        }));
        return { ok: true as const };
      }
      const product = state.products.find((item) => item.id === submission.productId);
      const eligible = stockEligible(product);
      if (eligible) return { ok: false as const, error: eligible };
      if (submission.revision !== state.inventoryRevision) {
        set((current) => ({
          ...current,
          stocktakes: current.stocktakes.map((item) => (item.id === id ? { ...item, status: "stale" } : item)),
          notice: "Stock changed after this count. It was not applied.",
        }));
        return { ok: false as const, error: "Stock changed after this count. It was not applied." };
      }
      const applied = applyAdjustment(submission.productId, submission.submittedQuantity, "Approved count");
      if (!applied.ok) return applied;
      set((current) => ({
        ...current,
        stocktakes: current.stocktakes.map((item) => (item.id === id ? { ...item, status: "approved" } : item)),
      }));
      return { ok: true as const };
    },
    clock(kind: "in" | "out", at = stamp()) {
      const when = eventTime(at);
      if (when === null) return { ok: false as const, error: "That attendance time is not valid." };
      const current = shiftState(state.attendance.events);
      const last = state.attendance.events[0];
      const previous = last ? eventTime(last.at) : null;
      if (previous !== null && when < previous) return { ok: false as const, error: "That time is before the previous attendance event." };
      if (kind === "in" && current !== "off") return { ok: false as const, error: "Already clocked in." };
      if (kind === "out" && current === "off") return { ok: false as const, error: "Clock in first." };
      if (kind === "out" && current === "break") return { ok: false as const, error: "End the break first." };
      const event: AttendanceEvent = { id: nextId("att"), kind, at, reason: null };
      set((preview) => ({ ...preview, attendance: { events: [event, ...preview.attendance.events] }, notice: null }));
      return { ok: true as const };
    },
    toggleBreak(at = stamp()) {
      const when = eventTime(at);
      if (when === null) return { ok: false as const, error: "That attendance time is not valid." };
      const current = shiftState(state.attendance.events);
      const last = state.attendance.events[0];
      const previous = last ? eventTime(last.at) : null;
      if (previous !== null && when < previous) return { ok: false as const, error: "That time is before the previous attendance event." };
      if (current === "off") return { ok: false as const, error: "Clock in first." };
      const starting = current === "on";
      const event: AttendanceEvent = { id: nextId("att"), kind: starting ? "break-start" : "break-end", at, reason: null };
      set((preview) => ({ ...preview, attendance: { events: [event, ...preview.attendance.events] } }));
      return { ok: true as const };
    },
    correctShift(reason: string, at = stamp(), resolveBreakAt?: string) {
      void resolveBreakAt;
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const trimmed = reason.trim();
      if (!trimmed) return { ok: false as const, error: "Add the reason for this correction." };
      const when = eventTime(at);
      if (when === null) return { ok: false as const, error: "That attendance time is not valid." };
      const current = shiftState(state.attendance.events);
      if (current === "off") return { ok: false as const, error: "There is no open shift to correct." };
      const last = state.attendance.events[0];
      const previous = last ? eventTime(last.at) : null;
      if (previous !== null && when < previous) return { ok: false as const, error: "That time is before the previous attendance event." };
      const additions: AttendanceEvent[] = [];
      if (current === "break") additions.push({ id: nextId("att"), kind: "break-end", at, reason: trimmed });
      additions.push({ id: nextId("att"), kind: "out", at, reason: trimmed });
      additions.push({ id: nextId("att"), kind: "correction", at, reason: trimmed });
      set((preview) => ({
        ...preview,
        attendance: { events: [...additions.reverse(), ...preview.attendance.events] },
        notice: "Correction saved. The original clock events are still in the history.",
      }));
      return { ok: true as const };
    },
    setClosing(patch: Partial<ClosingState>) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      if (state.closing.dayClosed) return { ok: false as const, error: "Reopen the day before changing the checklist." };
      set((current) => ({ ...current, closing: { ...current.closing, ...patch, dayClosed: false } }));
      return { ok: true as const };
    },
    finishClosing() {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const { closing, attendance } = state;
      if (closing.dayClosed) return { ok: false as const, error: "This day is already closed." };
      const importReady = closing.posImported !== closing.importSkipped && (!closing.importSkipped || closing.skipReason.trim().length > 0);
      const open = shiftState(attendance.events) !== "off";
      const shiftReady = !open || (closing.shiftException && closing.shiftExceptionReason.trim().length > 0);
      if (!importReady || !closing.pendingProductsNoted || !closing.spoilageNoted || !closing.shiftsChecked || !closing.backupNoted || !shiftReady) {
        return { ok: false as const, error: "Finish the required reviews before closing the day." };
      }
      set((current) => ({
        ...current,
        closing: { ...current.closing, dayClosed: true },
        notice: "Day closed in this preview. Sync is still not connected.",
      }));
      return { ok: true as const };
    },
    reopenClosing() {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      set((current) => ({
        ...current,
        closing: { ...current.closing, dayClosed: false },
        notice: "Day reopened in this preview. Nothing was uploaded.",
      }));
      return { ok: true as const };
    },
    setRestockTarget() {
      return { ok: false as const, error: "Reorder targets stay on the kiosk." };
    },
    stageImport() {
      return { ok: false as const, error: "Import stays on the kiosk." };
    },
    cancelImport() {
      return { ok: false as const, error: "Import stays on the kiosk." };
    },
    reselectImport() {
      return { ok: false as const, error: "Import stays on the kiosk." };
    },
    reviewImport() {
      return { ok: false as const, error: "Import review stays on the kiosk." };
    },
    toggleRestock(id: string) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const product = state.products.find((item) => item.id === id);
      if (!product?.restockTarget) return { ok: false as const, error: "This sample has no fictional restock target." };
      if (product.onHand === null) return { ok: false as const, error: "Count stock first." };
      set((current) => ({
        ...current,
        restockChecked: { ...current.restockChecked, [id]: !current.restockChecked[id] },
        notice: "Marked purchased in this preview. Stock is unchanged until a receipt is posted.",
      }));
      return { ok: true as const };
    },
    completePosTask(id: string) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      set((current) => ({
        ...current,
        posTasks: current.posTasks.map((task) => (task.id === id ? { ...task, done: true } : task)),
        notice: "Marked done in this preview. Sylvia's Eatery did not change the POS.",
      }));
      return { ok: true as const };
    },
    approveProduct(id: string) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      const product = state.products.find((item) => item.id === id);
      if (!product) return { ok: false as const, error: "That product is not in this preview." };
      if (product.status === "archived") return { ok: false as const, error: "Archived products stay out of the price checker." };
      if (product.status !== "draft") return { ok: false as const, error: "This product is already approved." };
      set((current) => ({
        ...current,
        products: current.products.map((item) =>
          item.id === id
            ? {
                ...item,
                status: "active",
                sourceLabel: item.sourceLabel,
                reviewNote: item.reviewNote,
                reviewStatus: item.reviewStatus,
                reviewHistory: [...item.reviewHistory, { at: stamp(), note: "Approved in this preview." }],
                sellingPriceCentavos: item.sellingPriceCentavos,
                onHand: item.onHand,
              }
            : item,
        ),
        notice: "Approved in this preview. Missing price and count stay unknown.",
      }));
      return { ok: true as const };
    },
    setTracking(productId: string, enabled: boolean) {
      const denied = needAdmin(state.role);
      if (denied) return { ok: false as const, error: denied };
      set((current) => ({
        ...current,
        products: current.products.map((product) => (product.id === productId ? { ...product, trackingEnabled: enabled } : product)),
      }));
      return { ok: true as const };
    },
  };
}

export type PreviewStore = ReturnType<typeof createPreviewStore>;
