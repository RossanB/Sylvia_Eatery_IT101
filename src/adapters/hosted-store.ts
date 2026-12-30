import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { pesosToCentavos, productSchema } from "@/domain/schemas";
import type { AppMode, AttendanceEvent, ClosingState, DeviceRecord, DeviceRegistrationRecord, Movement, PreviewState, Product, ProductInput, StocktakeStatus } from "@/domain/types";
import { hostedSessionDecision } from "@/domain/app-mode";
import type { Repository, StoreResult } from "./types";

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

const kioskOnly = (): { ok: false; error: string } => ({ ok: false, error: "Only at the kiosk." });

function movementType(value: string): Movement["type"] {
  if (value === "stock_receipt" || value === "stock_production") return "receipt";
  if (value === "stock_damage") return "damage";
  if (value === "stock_spoilage") return "spoilage";
  if (value === "stock_supplier_return") return "supplier_return";
  if (value === "stock_manual_removal") return "manual_removal";
  if (value === "stock_opening") return "opening";
  if (value === "stock_count_adjustment" || value === "stock_reversal") return "adjustment";
  return "verification";
}

function manilaDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
}

export function createHostedStore(mode: Exclude<AppMode, "preview" | "kiosk" | "android" | "android-admin">): Repository {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  let state: PreviewState = {
    signedIn: false,
    role: "admin",
    displayName: "",
    sessionStatus: url && key ? "loading" : "unavailable",
    mode,
    people: [],
    openShiftId: null,
    openShiftCount: 0,
    products: [],
    movements: [],
    inventoryRevision: 0,
    stocktakes: [],
    posTasks: [],
    attendance: { events: [] },
    closing: emptyClosing(),
    restockChecked: {},
    notice: url && key ? null : "The database configuration is missing. Preview mode is not used.",
  };
  const listeners = new Set<() => void>();
  let refreshToken = 0;
  let openShiftClockIn: string | null = null;
  let openShiftVersion: number | null = null;

  function confidential(patch: Partial<PreviewState>): Partial<PreviewState> {
    openShiftClockIn = null;
    openShiftVersion = null;
    return {
      signedIn: false,
      displayName: "",
      role: "admin",
      products: [],
      movements: [],
      people: [],
      openShiftId: null,
      openShiftCount: 0,
      inventoryRevision: 0,
      stocktakes: [],
      posTasks: [],
      attendance: { events: [] },
      closing: emptyClosing(),
      restockChecked: {},
      ...patch,
    };
  }
  const supabase: SupabaseClient | null = url && key
    ? createClient(url, key, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          storage: typeof window === "undefined" ? undefined : window.localStorage,
        },
      })
    : null;

  function set(patch: Partial<PreviewState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  function waitForSession() {
    if (state.sessionStatus !== "loading") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const listener = () => {
        if (state.sessionStatus === "loading") return;
        listeners.delete(listener);
        resolve();
      };
      listeners.add(listener);
    });
  }

  async function refresh() {
    const token = ++refreshToken;
    const commit = (patch: Partial<PreviewState>) => {
      if (token !== refreshToken) return;
      set(patch);
    };
    if (!supabase) {
      commit(confidential({ sessionStatus: "unavailable", notice: "The database configuration is missing. Preview mode is not used." }));
      return;
    }
    const sessionResult = await supabase.auth.getSession();
    if (token !== refreshToken) return;
    if (sessionResult.error) {
      commit(confidential({ sessionStatus: "unavailable", notice: "The database is unavailable." }));
      return;
    }
    const session = sessionResult.data.session;
    if (!session) {
      commit(confidential({ sessionStatus: "unauthenticated", notice: null }));
      return;
    }
    const profileResult = await supabase
      .from("profiles")
      .select("id, role, display_name, disabled_at")
      .eq("auth_user_id", session.user.id)
      .maybeSingle();
    if (token !== refreshToken) return;
    if (profileResult.error) {
      commit(confidential({ sessionStatus: "error", notice: "The account could not be read." }));
      return;
    }
    const sessionStatus = await supabase.rpc("hosted_session_status");
    if (token !== refreshToken) return;
    const decision = hostedSessionDecision(profileResult.data);
    if (decision !== "ready" || !profileResult.data || sessionStatus.error || sessionStatus.data?.ok !== true) {
      commit(confidential({
        sessionStatus: "unauthorized",
        notice: profileResult.data?.role === "staff"
          ? "Staff use the registered kiosk. This hosted app is for an administrator."
          : "This account cannot use the hosted app.",
      }));
      return;
    }
    const [products, categories, balances, batches, movements, tasks, history, people, employees, shifts, events, confirmations, closingRow, restock, submissions, importJobs, importRows] = await Promise.all([
      supabase.from("products").select("id, sku, status, source_label, name, review_note, selling_price_centavos, base_unit, track_stock, record_version, category_id"),
      supabase.from("categories").select("id, name"),
      supabase.from("stock_balances").select("product_id, quantity, inventory_revision"),
      supabase.from("stock_batches").select("id, product_id, quantity, expires_on, received_at"),
      supabase.from("stock_movements").select("id, product_id, movement_type, quantity, note, created_at, affects_balance, event_id"),
      supabase.from("pos_update_tasks").select("id, product_id, price_event_id, status"),
      supabase.from("price_history").select("event_id, product_id, old_centavos, new_centavos"),
      supabase.from("profiles").select("id, display_name, disabled_at, role"),
      supabase.from("employees").select("id, profile_id"),
      supabase.from("attendance_shifts").select("id, employee_id, clock_in_at, clock_out_at, record_version").order("clock_in_at", { ascending: false }),
      supabase.from("attendance_events").select("id, employee_id, shift_id, event_type, occurred_at").order("occurred_at", { ascending: false }),
      supabase.from("attendance_confirmations").select("id, shift_id, employee_id, shift_record_version, confirmed_by, confirmed_at, invalidated_at").is("invalidated_at", null),
      supabase.from("closing_days").select("day_status, sync_status, checklist").eq("business_date", manilaDate()).maybeSingle(),
      supabase.from("restock_lines").select("product_id, purchased, target_quantity"),
      supabase.from("count_submissions").select("id, product_id, counted, inventory_revision, status, created_at"),
      supabase.from("import_jobs").select("id, source_name, status"),
      supabase.from("import_rows").select("id, job_id, row_number, raw, review_status, record_version"),
    ]);
    if ([products, categories, balances, batches, movements, tasks, history, people, employees, shifts, events, confirmations, closingRow, restock, submissions, importJobs, importRows].some((result) => result.error)) {
      commit({ sessionStatus: "error", notice: "The shop records could not be loaded." });
      return;
    }
    const categoryName = new Map((categories.data ?? []).map((row) => [row.id, row.name]));
    const balanceByProduct = new Map((balances.data ?? []).map((row) => [row.product_id, row]));
    const mappedProducts: Product[] = (products.data ?? []).map((row) => ({
      id: row.id,
      sourceLabel: row.source_label ?? row.name,
      name: row.name,
      category: row.category_id ? categoryName.get(row.category_id) ?? null : null,
      status: row.status,
      reviewStatus: row.status === "draft" ? "needs_review" : null,
      reviewNote: row.review_note,
      reviewHistory: [],
      sellingPriceCentavos: row.selling_price_centavos,
      onHand: balanceByProduct.get(row.id)?.quantity ?? null,
      trackingEnabled: row.track_stock,
      restockTarget: (restock.data ?? []).find((line) => line.product_id === row.id)?.target_quantity ?? null,
      batches: (batches.data ?? [])
        .filter((batch) => batch.product_id === row.id)
        .map((batch) => ({ id: batch.id, quantityBase: batch.quantity, expiryOn: batch.expires_on, receivedAt: batch.received_at })),
      baseUnit: row.base_unit,
      origin: "database",
      recordVersion: row.record_version,
    }));
    const historyByEvent = new Map((history.data ?? []).map((row) => [row.event_id, row]));
    const productName = new Map(mappedProducts.map((product) => [product.id, product.name]));
    const openShifts = (shifts.data ?? []).filter((shift) => shift.clock_out_at === null);
    const openShift = openShifts.length === 1 ? openShifts[0] : null;
    const kindMap: Record<string, AttendanceEvent["kind"]> = {
      attendance_clock_in: "in",
      attendance_clock_out: "out",
      attendance_break_start: "break-start",
      attendance_break_end: "break-end",
    };
    const profileName = new Map((people.data ?? []).map((person) => [person.id, person.display_name]));
    const employeeName = new Map((employees.data ?? []).map((row) => [row.id, profileName.get(row.profile_id) ?? "Employee"]));
    const checklist = (closingRow.data?.checklist ?? {}) as Partial<ClosingState>;
    if (token !== refreshToken) return;
    openShiftClockIn = openShift?.clock_in_at ?? null;
    openShiftVersion = openShift ? Number(openShift.record_version) : null;
    set({
      signedIn: true,
      role: "admin",
      displayName: profileResult.data.display_name,
      sessionStatus: "ready",
      people: (people.data ?? []).map((person) => ({
        profileId: person.id,
        displayName: person.display_name,
        disabled: person.disabled_at !== null,
        role: person.role === "staff" ? "staff" : "admin",
      })),
      openShiftId: openShift?.id ?? null,
      openShiftCount: openShifts.length,
      products: mappedProducts,
      movements: (movements.data ?? []).map((row) => ({
        id: row.id,
        productId: row.product_id,
        type: movementType(row.movement_type),
        quantityBase: row.quantity,
        note: row.note ?? row.movement_type,
        at: row.created_at,
        appliesToOnHand: row.affects_balance,
        submissionId: row.event_id,
      })) satisfies Movement[],
      inventoryRevision: (balances.data ?? []).reduce((max, row) => Math.max(max, Number(row.inventory_revision)), 0),
      stocktakes: (submissions.data ?? []).map((row) => {
        const onHand = balanceByProduct.get(row.product_id)?.quantity ?? 0;
        const counted = Number(row.counted);
        return {
          id: row.id,
          productId: row.product_id,
          productName: productName.get(row.product_id) ?? "Product",
          recordedQuantity: onHand,
          submittedQuantity: counted,
          difference: counted - onHand,
          at: row.created_at,
          revision: Number(row.inventory_revision),
          status: row.status as StocktakeStatus,
        };
      }),
      posTasks: (tasks.data ?? []).map((task) => {
        const price = historyByEvent.get(task.price_event_id);
        return {
          id: task.id,
          productId: task.product_id,
          productName: productName.get(task.product_id) ?? "Product",
          oldPriceCentavos: price?.old_centavos ?? null,
          newPriceCentavos: price?.new_centavos ?? null,
          done: task.status === "done",
        };
      }),
      attendance: {
        events: (events.data ?? []).flatMap((event) => {
          const kind = kindMap[event.event_type];
          const name = employeeName.get(event.employee_id) ?? "Employee";
          const confirmed = (confirmations.data ?? []).some((row) => row.shift_id === event.shift_id);
          return kind ? [{ id: event.id, kind, at: event.occurred_at, shiftId: event.shift_id, reason: `${name} · ${confirmed ? "Confirmed" : "Awaiting confirmation"}` }] : [];
        }),
        shifts: (shifts.data ?? []).map((shift) => {
          const confirmation = (confirmations.data ?? []).find((row) => row.shift_id === shift.id);
          return {
            id: shift.id,
            employeeId: shift.employee_id,
            employeeName: employeeName.get(shift.employee_id) ?? "Employee",
            clockIn: shift.clock_in_at,
            clockOut: shift.clock_out_at,
            recordVersion: Number(shift.record_version ?? 1),
            confirmed: Boolean(confirmation),
            confirmedAt: confirmation?.confirmed_at ?? null,
          };
        }),
      },
      closing: { ...emptyClosing(), ...checklist, dayClosed: closingRow.data?.day_status === "closed" },
      restockChecked: Object.fromEntries((restock.data ?? []).map((line) => [line.product_id, line.purchased])),
      imports: (importJobs.data ?? []).map((job) => ({
        id: job.id,
        import_type: "catalog",
        source_name: job.source_name,
        file_name: job.source_name,
        status: job.status,
        row_count: (importRows.data ?? []).filter((row) => row.job_id === job.id).length,
        rows: (importRows.data ?? []).filter((row) => row.job_id === job.id).map((row) => {
          const raw = (row.raw ?? {}) as { original_name?: string | null; draft_id?: string | null; match_status?: string | null; code?: string | null; barcode?: string | null };
          const name = raw.original_name || (raw.code ? `Incomplete: ${raw.code}` : raw.barcode ? `Incomplete: ${raw.barcode}` : "");
          return {
            id: row.id,
            rowNumber: row.row_number,
            name,
            matchStatus: raw.match_status ?? "unmatched",
            reviewStatus: row.review_status,
            note: job.status === "cancelled" ? "cancelled" : null,
            draftId: raw.draft_id ?? null,
            recordVersion: Number(row.record_version),
          };
        }),
      })),
      notice: null,
    });
  }

  if (supabase && typeof window !== "undefined") {
    void refresh();
    supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        refreshToken += 1;
        openShiftClockIn = null;
        openShiftVersion = null;
        set(confidential({ sessionStatus: "unauthenticated", notice: null }));
        return;
      }
      setTimeout(() => {
        void refresh();
      }, 0);
    });
  }

  async function rpc(name: string, args: Record<string, unknown>): Promise<StoreResult & { id?: string }> {
    await waitForSession();
    if (!supabase || state.sessionStatus !== "ready") {
      return { ok: false, error: state.notice ?? "Sign in as an administrator before saving." };
    }
    const { data, error } = await supabase.rpc(name, args);
    if (error) return { ok: false, error: "The database refused that change." };
    const body = data as { ok?: boolean; error?: string; id?: string } | null;
    if (!body?.ok) return { ok: false, error: body?.error ?? "The database refused that change." };
    await refresh();
    return { ok: true, id: body.id };
  }

  async function deviceRpc(name: string, args: Record<string, unknown>): Promise<StoreResult & { id?: string }> {
    const result = await rpc(name, args);
    if (!result.ok) return { ok: false, error: deviceError(result.error) };
    return result;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signIn(email, password) {
      if (!supabase) return;
      if (!password) {
        set({ sessionStatus: "unauthenticated", signedIn: false, notice: "Enter the account email and password." });
        return;
      }
      set({ sessionStatus: "loading", notice: null });
      void supabase.auth.signInWithPassword({ email, password }).then(async (result) => {
        if (result.error) {
          set(confidential({ sessionStatus: "unauthenticated", notice: "Sign-in failed." }));
          return;
        }
        await refresh();
      }).catch(() => {
        set(confidential({ sessionStatus: "unavailable", notice: "The database is unavailable." }));
      });
    },
    signOut() {
      refreshToken += 1;
      const token = refreshToken;
      openShiftClockIn = null;
      openShiftVersion = null;
      const finish = () => {
        if (token !== refreshToken) return;
        set(confidential({ sessionStatus: "unauthenticated", notice: null }));
      };
      const pending = supabase?.auth.signOut();
      if (pending) void pending.then(finish, finish);
      else finish();
    },
    setRole() {
      set({ notice: "This session does not use the preview role selector." });
    },
    changePassword(password) {
      if (!supabase || state.sessionStatus !== "ready") return;
      void supabase.auth.updateUser({ password }).then(async (result) => {
        if (result.error) {
          set({ notice: "The password was not changed." });
          return;
        }
        const rotation = await supabase.rpc("record_credential_rotation");
        set({ notice: rotation.error ? "The password changed. Sign in again with the new password." : "Password changed. Sign in again with the new password." });
        await supabase.auth.signOut();
        await refresh();
      });
    },
    async saveProduct(input: ProductInput, existingId?: string) {
      const parsed = productSchema.safeParse(input);
      if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0]?.message ?? "Check the product." };
      const price = pesosToCentavos(parsed.data.sellingPrice);
      if (price === "invalid") return { ok: false as const, error: "That price is not a valid peso amount." };
      if (price === 0 && !input.confirmZeroPrice) return { ok: false as const, error: "Confirm that the selling price is really zero." };
      if (!existingId) {
        const created = await rpc("admin_create_product", {
          p_name: parsed.data.name,
          p_category: parsed.data.category,
          p_review_note: parsed.data.reviewNote,
          p_price_centavos: price,
          p_confirm_zero: Boolean(input.confirmZeroPrice),
          p_base_unit: "piece",
        });
        if (!created.ok || !created.id) return { ok: false as const, error: created.ok ? "The product was not created." : created.error };
        set({ notice: "Saved in the local database. The POS is unchanged." });
        return { ok: true as const, id: created.id };
      }
      const previous = state.products.find((product) => product.id === existingId);
      if (!previous) return { ok: false as const, error: "That product is not in the database." };
      const updated = await rpc("admin_save_product", {
        p_product_id: existingId,
        p_name: parsed.data.name,
        p_category: parsed.data.category,
        p_review_note: parsed.data.reviewNote,
        p_base_version: previous.recordVersion ?? 1,
        p_price_centavos: price,
        p_confirm_zero: Boolean(input.confirmZeroPrice),
      });
      if (!updated.ok) return updated;
      set({ notice: "Saved in the local database. The POS is unchanged." });
      return { ok: true as const, id: existingId };
    },
    approveProduct(id) {
      return rpc("admin_approve_draft", { p_product_id: id }).then((result) => {
        if (result.ok) set({ notice: "Approved in the database. Missing price and count stay unknown." });
        return result;
      });
    },
    postMovement() {
      return kioskOnly();
    },
    countProduct() {
      return { ok: false as const, error: "Only at the kiosk." };
    },
    reviewStocktake(id, decision) {
      return rpc("admin_decide_count", {
        p_submission_id: id,
        p_approve: decision === "approved",
        p_batch_id: null,
        p_reason: decision === "rejected" ? "Rejected from the count screen." : null,
      }).then((result) => {
        if (result.ok) {
          set({
            notice: decision === "approved"
              ? "Count approved in the database."
              : "Count rejected. Stock is unchanged.",
          });
        }
        return result;
      });
    },
    clock() {
      return kioskOnly();
    },
    toggleBreak() {
      return kioskOnly();
    },
    async correctShift(reason: string, at?: string, resolveBreakAt?: string) {
      const trimmed = reason.trim();
      if (!trimmed) return { ok: false as const, error: "Add the reason for this correction." };
      if (!state.openShiftId || !openShiftClockIn || openShiftVersion === null) {
        return { ok: false as const, error: "There is no single open shift to correct." };
      }
      const result = await rpc("admin_correct_attendance", {
        p_shift_id: state.openShiftId,
        p_clock_in: openShiftClockIn,
        p_clock_out: at ?? new Date().toISOString(),
        p_reason: trimmed,
        p_base_version: openShiftVersion,
        p_break_end: resolveBreakAt ?? null,
      });
      if (result.ok) set({ notice: "Correction saved in the database. The original clock events remain." });
      return result;
    },
    async confirmAttendance(shiftId: string, recordVersion: number) {
      const result = await rpc("confirm_attendance_shift", { p_shift_id: shiftId, p_record_version: recordVersion });
      if (result.ok) set({ notice: "Attendance confirmed." });
      return result;
    },
    async setClosing(patch) {
      const closing = { ...state.closing, ...patch, dayClosed: false };
      const result = await rpc("admin_save_closing", {
        p_business_date: manilaDate(),
        p_checklist: closing,
        p_day_status: "open",
      });
      if (result.ok) set({ closing, notice: "Checklist saved in the local database. Sync is still unsynced." });
      return result;
    },
    async finishClosing() {
      const result = await rpc("admin_save_closing", {
        p_business_date: manilaDate(),
        p_checklist: state.closing,
        p_day_status: "closed",
      });
      if (result.ok) set({ notice: "Day closed in the local database. Sync is still unsynced." });
      return result;
    },
    async reopenClosing() {
      const result = await rpc("admin_save_closing", {
        p_business_date: manilaDate(),
        p_checklist: { ...state.closing, dayClosed: false },
        p_day_status: "open",
      });
      return result;
    },
    setRestockTarget() {
      return { ok: false as const, error: "Set the reorder target on the kiosk." };
    },
    stageImport() {
      return { ok: false as const, error: "Choose the file on the kiosk. This computer reviews the staged rows." };
    },
    cancelImport() {
      return { ok: false as const, error: "Cancel the import on the kiosk. A cancelled job is not reviewed here." };
    },
    reselectImport() {
      return { ok: false as const, error: "Select the same file again on the kiosk." };
    },
    async reviewImport(rowId, action, productId, expectedVersion) {
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return { ok: false as const, error: "The review version is missing." };
      if (action === "approve" && !productId) return { ok: false as const, error: "The draft for this approval is missing." };
      const result = await rpc("admin_review_import_row", { p_row_id: rowId, p_action: action, p_product_id: productId ?? null, p_expected_version: expectedVersion });
      if (result.ok) set({ notice: "The review is saved. It does not change stock or the selling price." });
      return result;
    },
    async toggleRestock(id) {
      const purchased = !state.restockChecked[id];
      const result = await rpc("admin_restock_checkoff", { p_product_id: id, p_purchased: purchased });
      if (result.ok) set({ notice: "Marked purchased in the database. Stock is unchanged until a kiosk receipt." });
      return result;
    },
    async completePosTask(id) {
      const result = await rpc("admin_complete_pos_task", { p_task_id: id });
      if (result.ok) set({ notice: "Marked done in the database. The POS is unchanged." });
      return result;
    },
    setTracking(productId, enabled) {
      return rpc("admin_set_tracking", { p_product_id: productId, p_enabled: enabled });
    },
    disableEmployee(profileId) {
      return rpc("admin_disable_employee", { p_profile_id: profileId }).then((result) => {
        if (result.ok) set({ notice: "Account disabled. The credential epoch advanced. No clock-out was invented." });
        return result;
      });
    },
    async listDevices() {
      if (!supabase || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before reading devices." };
      const { data, error } = await supabase.rpc("admin_list_devices");
      if (error || !Array.isArray(data)) return { ok: false as const, error: "The device list could not be read." };
      return { ok: true as const, devices: data.map(mapDevice) };
    },
    async listDeviceRegistrations() {
      if (!supabase || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before reading registrations." };
      const { data, error } = await supabase.rpc("admin_list_device_registrations");
      if (error || !Array.isArray(data)) return { ok: false as const, error: "The registration list could not be read." };
      return { ok: true as const, requests: data.map(mapRegistration) };
    },
    async createDeviceRegistration(profileId, deviceClass, label) {
      if (!supabase || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before creating a registration." };
      const { data, error } = await supabase.rpc("admin_create_device_registration", {
        p_profile_id: profileId,
        p_device_class: deviceClass,
        p_label: label,
      });
      const body = data as { ok?: boolean; error?: string; pairing_code?: string; request_id?: string } | null;
      if (error || !body?.ok || !body.pairing_code || !body.request_id) {
        return { ok: false as const, error: deviceError(body?.error) };
      }
      return { ok: true as const, pairingCode: body.pairing_code, requestId: body.request_id };
    },
    approveDeviceRegistration(requestId, deviceClass, profileId) {
      return deviceRpc("admin_approve_device_registration", {
        p_request_id: requestId,
        p_device_class: deviceClass,
        p_profile_id: profileId,
      });
    },
    cancelDeviceRegistration(requestId) {
      return deviceRpc("admin_cancel_device_registration", { p_request_id: requestId });
    },
    refuseDeviceRegistration(requestId) {
      return deviceRpc("admin_refuse_device_registration", { p_request_id: requestId });
    },
    disableDevice(deviceId) {
      return deviceRpc("admin_disable_device", { p_device_id: deviceId });
    },
    revokeDevice(deviceId) {
      return deviceRpc("admin_revoke_device", { p_device_id: deviceId });
    },
    async replaceDevice(deviceId, label) {
      if (!supabase || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before replacing a device." };
      const { data, error } = await supabase.rpc("admin_replace_device", { p_device_id: deviceId, p_label: label });
      const body = data as { ok?: boolean; error?: string; pairing_code?: string; request_id?: string; revoked_device_id?: string } | null;
      if (error || !body?.ok || !body.pairing_code || !body.request_id) {
        return {
          ok: false as const,
          error: deviceError(body?.error),
          revokedDeviceId: typeof body?.revoked_device_id === "string" ? body.revoked_device_id : undefined,
        };
      }
      return { ok: true as const, pairingCode: body.pairing_code, requestId: body.request_id, revokedDeviceId: body.revoked_device_id };
    },
  };
}

function mapDevice(row: Record<string, unknown>): DeviceRecord {
  return {
    id: String(row.id ?? ""),
    label: String(row.label ?? "Unnamed device"),
    deviceClass: String(row.device_class ?? "unclassified"),
    activationState: String(row.activation_state ?? "pending"),
    originEnabled: row.origin_enabled === true,
    boundProfileId: typeof row.bound_profile_id === "string" ? row.bound_profile_id : null,
    boundDisplayName: typeof row.bound_display_name === "string" ? row.bound_display_name : null,
    boundRole: typeof row.bound_role === "string" ? row.bound_role : null,
    generation: Number(row.generation ?? 1),
    revoked: row.revoked === true,
    createdAt: String(row.created_at ?? ""),
  };
}

function mapRegistration(row: Record<string, unknown>): DeviceRegistrationRecord {
  return {
    id: String(row.id ?? ""),
    requestOrigin: String(row.request_origin ?? ""),
    status: String(row.status ?? ""),
    label: String(row.label ?? "Unnamed request"),
    requestedClass: typeof row.requested_class === "string" ? row.requested_class : null,
    intendedProfileId: typeof row.intended_profile_id === "string" ? row.intended_profile_id : null,
    intendedDisplayName: typeof row.intended_display_name === "string" ? row.intended_display_name : null,
    deviceId: typeof row.device_id === "string" ? row.device_id : null,
    claimed: row.claimed === true,
    createdAt: String(row.created_at ?? ""),
    pairingExpiresAt: typeof row.pairing_expires_at === "string" ? row.pairing_expires_at : null,
    approvalExpiresAt: typeof row.approval_expires_at === "string" ? row.approval_expires_at : null,
  };
}

function deviceError(code: string | undefined) {
  if (code === "binding_mismatch") return "That person does not match the chosen phone class.";
  if (code === "profile_unavailable") return "That account is missing or disabled.";
  if (code === "label_required") return "Enter a device name.";
  if (code === "class_not_allowed") return "Choose an administrator phone or a staff phone.";
  if (code === "device_unclaimed") return "The phone has not claimed this registration yet.";
  if (code === "approval_incomplete") return "Choose the person and the phone class before approving.";
  if (code === "replacement_not_allowed") return "Only an approved Android phone can be replaced here.";
  if (code === "missing_device") return "That device is no longer listed.";
  if (code === "request_not_pending") return "That registration is no longer waiting.";
  if (code === "request_expired") return "That registration expired. Create a new one if the phone still needs access.";
  if (code === "pairing_expired") return "That pairing code expired. Create a new registration.";
  if (code === "device_unavailable") return "That phone is no longer waiting for approval.";
  if (code === "replacement_incomplete") return "The old phone was revoked, but the replacement registration was not created. Create a new registration for that person.";
  return "The database refused that device change.";
}
