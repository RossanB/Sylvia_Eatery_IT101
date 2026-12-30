"use client";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { pesosToCentavos, productSchema } from "@/domain/schemas";
import type { ClosingState, PreviewState, ProductInput } from "@/domain/types";
import { hostedSessionDecision } from "@/domain/app-mode";
import {
  bootstrapStaffDataset,
  enqueueStaffOnlineMovement,
  markStaffEvent,
  markStaffSynced,
  openStaffDatabase,
  pendingStaffEvents,
  postStaffBreak,
  postStaffClock,
  postStaffCount,
  readStaffSnapshot,
  staffWritesEnabled,
} from "./android-staff-sqlite";
import { assertAndroidNative } from "./android-native";
import {
  adminEventById,
  adminWritesEnabled,
  bindAdminProfile,
  bootstrapAdminDataset,
  listProductPhotoStates,
  markAdminEvent,
  markAdminSynced,
  nextAdminDeclarationSeq,
  openAdminDatabase,
  pendingAdminEvents,
  postAdminCount,
  postAdminReceipt,
  postAdminRemoval,
  postAdminReversal,
  readActiveProductPhotos,
  readAdminSnapshot,
  readProductPhotoIdentity,
  unresolvedAdminEvents,
} from "./android-admin-sqlite";
import {
  commitPendingProductPhoto,
  discardPendingProductPhoto,
  pickProductPhotoFromSystem,
  removePersistedProductPhoto,
  resolvePrivatePhotoUri,
} from "./android-admin-product-photo-files";
import { adminStatusLine, isDurableAdminNotice } from "@/domain/android-admin-ui";
import { demoProductPhoto } from "@/data/demo-product-photos";
import type { Product } from "@/domain/types";
import {
  BOUND_PROFILE_KEY,
  DEVICE_EMAIL_KEY,
  DEVICE_SECRET_KEY,
  BOUND_ROLE_KEY,
  DISPLAY_NAME_KEY,
  LAST_SYNC_KEY,
  clearPersonSecrets,
  createDeviceAuthStorage,
  createPersonAuthStorage,
  readAdminSecret,
  writeAdminSecret,
} from "./android-admin-secrets";
import type { Repository, StoreResult } from "./types";

const emptyClosing = (): ClosingState => ({
  posImported: false, importSkipped: false, skipReason: "", pendingProductsNoted: false, spoilageNoted: false,
  shiftsChecked: false, shiftException: false, shiftExceptionReason: "", backupNoted: false, note: "", dayClosed: false,
});

const later = (message: string): StoreResult => ({ ok: false, error: message });

function enrollUrl() {
  return process.env.NEXT_PUBLIC_SYLVIA_ENROLL_URL || "http://127.0.0.1:54329";
}

export function createAndroidAdminStore(): Repository {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  let state: PreviewState = {
    signedIn: false,
    role: "admin",
    displayName: "",
    sessionStatus: url && key ? "loading" : "unavailable",
    mode: "android-admin",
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
    notice: url && key ? null : "The local database configuration is missing.",
    syncBanner: "This phone has not synchronized yet.",
    adminStatusLine: "Loading shop records",
  };
  const listeners = new Set<() => void>();
  let profileId: string | null = null;
  let online = typeof navigator === "undefined" ? true : navigator.onLine;
  const staffExperience = () => state.role === "staff";

  const person: SupabaseClient | null = url && key
    ? createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: createPersonAuthStorage(), storageKey: "sylvia-admin-person" } })
    : null;
  const device: SupabaseClient | null = url && key
    ? createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: createDeviceAuthStorage(), storageKey: "sylvia-admin-device" } })
    : null;

  function set(patch: Partial<PreviewState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  async function attachProductPhotos(products: Product[], snapshot: Awaited<ReturnType<typeof readAdminSnapshot>>): Promise<Product[]> {
    const identity = snapshotIdentity(snapshot) ?? (profileId && snapshot.device?.deviceId ? { profileId, deviceId: snapshot.device.deviceId } : await readProductPhotoIdentity());
    if (!identity) {
      return products.map((product) => ({ ...product, photoUri: demoProductPhoto(product.name), photoRemoved: false }));
    }
    const active = await readActiveProductPhotos(identity.profileId, identity.deviceId);
    const byId = new Map(active.map((row) => [row.productId, row]));
    const states = await listProductPhotoStates(identity.profileId, identity.deviceId);
    return Promise.all(products.map(async (product) => {
      const record = byId.get(product.id);
      const state = states.get(product.id);
      if (record?.imagePath) {
        const bundled = demoProductPhoto(product.name);
        if (bundled && record.source === "recording-test") {
          return { ...product, photoUri: bundled, photoRemoved: false };
        }
        return { ...product, photoUri: await resolvePrivatePhotoUri(record.imagePath), photoRemoved: false };
      }
      if (state?.tombstone) {
        return { ...product, photoUri: null, photoRemoved: true };
      }
      return { ...product, photoUri: demoProductPhoto(product.name), photoRemoved: false };
    }));
  }

  function snapshotIdentity(snapshot: Awaited<ReturnType<typeof readAdminSnapshot>>) {
    const profileId = snapshot.device?.boundProfileId;
    const deviceId = snapshot.device?.deviceId;
    if (profileId && deviceId) return { profileId, deviceId };
    return null;
  }

  async function publishStaffLocal(notice?: string | null) {
    const snapshot = await readStaffSnapshot();
    const pending = snapshot.pending.length;
    const lastSync = snapshot.device?.lastSuccessfulSyncAt;
    const products = snapshot.products.map((product) => ({ ...product, photoUri: demoProductPhoto(product.name), photoRemoved: false, costCentavos: undefined }));
    const syncBanner = notice && /offline/i.test(notice)
      ? notice
      : pending > 0
      ? `${pending} ${pending === 1 ? "change is" : "changes are"} waiting to sync.`
      : lastSync
        ? `Last confirmed cloud update: ${new Date(lastSync).toLocaleString("en-PH")}.`
        : "This phone has not synchronized yet.";
    set({
      products,
      movements: [],
      stocktakes: snapshot.stocktakes,
      attendance: { events: snapshot.attendance, shifts: snapshot.shifts },
      openShiftId: snapshot.openShiftId,
      openShiftCount: snapshot.openShiftId ? 1 : 0,
      pendingEvents: snapshot.pending.map((row) => ({ eventType: row.eventType, status: row.status, createdAt: row.createdAt })),
      conflicts: [],
      syncBanner,
      lastSyncedAt: lastSync,
      notice: notice === undefined ? state.notice : notice,
      sessionStatus: state.signedIn ? "ready" as const : state.sessionStatus,
      adminStatusLine: pending > 0 ? `${pending} waiting to sync` : notice && /offline/i.test(notice) ? "Offline" : "Ready",
      people: [],
    });
  }

  async function publishLocal(notice?: string | null) {
    if (staffExperience()) {
      await publishStaffLocal(notice);
      return;
    }
    const snapshot = await readAdminSnapshot();
    const pending = snapshot.pending.length;
    const lastSync = snapshot.device?.lastSuccessfulSyncAt;
    const products = await attachProductPhotos(snapshot.products, snapshot);
  const syncBanner = notice && /offline/i.test(notice)
      ? notice
      : pending > 0
      ? `${pending} ${pending === 1 ? "change is" : "changes are"} waiting to sync. Local stock is not confirmed in the cloud yet.`
      : lastSync
        ? `Last confirmed cloud update: ${new Date(lastSync).toLocaleString("en-PH")}.`
        : "This phone has not synchronized yet.";
    const nextState = {
      products,
      movements: snapshot.movements,
      stocktakes: snapshot.stocktakes,
      inventoryRevision: snapshot.products.reduce((sum, product) => sum + (product.recordVersion ?? 0), 0),
      pendingEvents: snapshot.pending.map((row) => ({ eventType: row.eventType, status: row.status, createdAt: row.createdAt })),
      conflicts: snapshot.conflicts.map((conflict) => ({ id: conflict.id, reason: conflict.reason, recordId: null, status: conflict.status, eventId: conflict.eventId })),
      syncBanner,
      lastSyncedAt: lastSync,
      notice: notice === undefined ? state.notice : notice,
      sessionStatus: state.signedIn ? "ready" as const : state.sessionStatus,
    };
    set({
      ...nextState,
      attendance: state.attendance,
      people: state.people,
      adminStatusLine: adminStatusLine({ ...state, ...nextState }, online),
    });
  }

  async function loadAdminAttendance() {
    if (!person || staffExperience()) return;
    const [shifts, events, confirmations, employees, profiles] = await Promise.all([
      person.from("attendance_shifts").select("id, employee_id, clock_in_at, clock_out_at, record_version").order("clock_in_at", { ascending: false }),
      person.from("attendance_events").select("id, employee_id, shift_id, event_type, occurred_at").order("occurred_at", { ascending: false }),
      person.from("attendance_confirmations").select("shift_id, confirmed_at, invalidated_at").is("invalidated_at", null),
      person.from("employees").select("id, profile_id"),
      person.from("profiles").select("id, display_name"),
    ]);
    if (shifts.error || events.error || confirmations.error) return;
    const profileName = new Map((profiles.data ?? []).map((row) => [row.id, row.display_name]));
    const employeeName = new Map((employees.data ?? []).map((row) => [row.id, profileName.get(row.profile_id) ?? "Employee"]));
    const kindMap: Record<string, "in" | "out" | "break-start" | "break-end"> = {
      attendance_clock_in: "in",
      attendance_clock_out: "out",
      attendance_break_start: "break-start",
      attendance_break_end: "break-end",
    };
    set({
      attendance: {
        events: (events.data ?? []).flatMap((event) => {
          const kind = kindMap[event.event_type];
          const confirmed = (confirmations.data ?? []).some((row) => row.shift_id === event.shift_id);
          return kind ? [{ id: event.id, kind, at: event.occurred_at, shiftId: event.shift_id, reason: confirmed ? "Confirmed" : "Awaiting confirmation" }] : [];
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
    });
  }

  async function ensureDeviceSession() {
    if (!device) throw new Error("The local database configuration is missing.");
    const email = await readAdminSecret(DEVICE_EMAIL_KEY);
    const password = await readAdminSecret(DEVICE_SECRET_KEY);
    if (!email || !password) throw new Error("This phone is not enrolled yet.");
    const current = await device.auth.getSession();
    if (current.data.session) {
      const access = await device.rpc("sync_device_access_status");
      if (!access.error && access.data) return current.data.session;
    }
    await device.auth.signOut();
    const signed = await device.auth.signInWithPassword({ email, password });
    if (signed.error || !signed.data.session) throw new Error("The phone could not sign in as a registered device.");
    return signed.data.session;
  }

  async function enrolledDeviceStillRecognized(): Promise<boolean> {
    if (!device) return false;
    const email = await readAdminSecret(DEVICE_EMAIL_KEY);
    const password = await readAdminSecret(DEVICE_SECRET_KEY);
    if (!email || !password) return false;
    await device.auth.signOut();
    const signed = await device.auth.signInWithPassword({ email, password });
    if (signed.error || !signed.data.session) return false;
    const access = await device.rpc("sync_device_access_status");
    return !access.error && Boolean(access.data);
  }

  async function bootstrapFromCloud() {
    await ensureDeviceSession();
    if (!device) throw new Error("The local database configuration is missing.");
    const access = await device.rpc("sync_device_access_status");
    const accessBody = access.data as { access?: string; reason?: string; origin_enabled?: boolean; device_class?: string } | null;
    if (access.error || !accessBody) throw new Error("This phone could not check its approval.");
    if (accessBody.access !== "active") {
      throw new Error(accessBody.reason === "pending" ? "Waiting for administrator approval." : "This phone is not allowed to use the shop records.");
    }
    if (staffExperience()) {
      if (accessBody.device_class !== "staff_android") throw new Error("This phone is enrolled for an administrator. Staff accounts cannot use it.");
      const dataset = await device.rpc("sync_staff_android_dataset");
      if (dataset.error || !dataset.data) throw new Error("The employee records could not be downloaded.");
      const serialized = JSON.stringify(dataset.data);
      if (/"cost_centavos"|photo_path/.test(serialized)) {
        throw new Error("The employee records included confidential administrator data.");
      }
      const pending = await pendingStaffEvents();
      await bootstrapStaffDataset(dataset.data as Record<string, unknown>, pending.length > 0);
      await writeAdminSecret(LAST_SYNC_KEY, new Date().toISOString());
      const pulled = await device.rpc("sync_android_pull", { p_cursor: (await readStaffSnapshot()).device?.lastAppliedSeq ?? 0 });
      const commands = Array.isArray((pulled.data as { commands?: Array<{ id?: string; eligible?: boolean }> } | null)?.commands)
        ? ((pulled.data as { commands: Array<{ id?: string; eligible?: boolean }> }).commands)
        : [];
      const commandIds = commands.filter((command) => command.eligible !== false && command.id).map((command) => command.id as string);
      if (commandIds.length > 0) await device.rpc("sync_android_ack", { p_command_ids: commandIds });
      return;
    }
    if (accessBody.device_class && accessBody.device_class !== "admin_android") {
      throw new Error("This phone is enrolled for an employee. Administrator accounts cannot use it.");
    }
    const dataset = await device.rpc("sync_admin_android_dataset");
    if (dataset.error || !dataset.data) throw new Error("The administrator inventory could not be downloaded.");
    const pending = await unresolvedAdminEvents();
    await bootstrapAdminDataset(dataset.data as Record<string, unknown>, pending.length > 0);
    await loadAdminAttendance();
    const snapshot = await readAdminSnapshot();
    const pulled = await device.rpc("sync_android_pull", { p_cursor: snapshot.device?.lastAppliedSeq ?? 0 });
    const commands = Array.isArray((pulled.data as { commands?: Array<{ id?: string; eligible?: boolean }> } | null)?.commands)
      ? ((pulled.data as { commands: Array<{ id?: string; eligible?: boolean }> }).commands)
      : [];
    const commandIds = commands.filter((command) => command.eligible !== false && command.id).map((command) => command.id as string);
    if (commandIds.length > 0) await device.rpc("sync_android_ack", { p_command_ids: commandIds });
    if (accessBody.origin_enabled === true && snapshot.device) {
      const unresolved = await unresolvedAdminEvents();
      await device.rpc("sync_declare_queue", {
        p_declaration: {
          generation: snapshot.device.generation,
          declaration_seq: await nextAdminDeclarationSeq(),
          business_date: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date()),
          close_attempt: 0,
          last_applied_seq: snapshot.device.lastAppliedSeq,
          last_acked_seq: snapshot.device.lastAppliedSeq,
          pending_count: unresolved.filter((row) => row.status === "pending").length,
          rejected_count: unresolved.filter((row) => row.status === "rejected").length,
          held_count: 0,
          conflict_count: unresolved.filter((row) => row.status === "conflict").length,
        },
      });
    }
    await writeAdminSecret(LAST_SYNC_KEY, new Date().toISOString());
  }

  async function syncNowInternal() {
    if (!online) {
      await publishLocal("This phone is offline. Local work stays here until it reconnects.");
      return;
    }
    try {
      await ensureDeviceSession();
      if (!device) return;
      await bootstrapFromCloud();
      const pending = staffExperience() ? await pendingStaffEvents() : await pendingAdminEvents();
      if (pending.length > 0) {
        const pushed = await device.rpc("sync_android_push", { p_events: pending.map((row) => JSON.parse(row.payload)) });
        if (pushed.error) {
          const reason = pushed.error.message || "Synchronization was refused.";
          throw new Error(reason === "missing_sequence" ? "Synchronization was refused because this phone's pending sequence does not match the cloud." : "Synchronization was refused.");
        }
        const results = (pushed.data as { results?: Array<{ event_id?: string; status?: string; reason?: string }> } | null)?.results ?? [];
        for (const result of results) {
          if (!result.event_id) continue;
          if (result.status === "applied" || result.status === "duplicate") {
            if (staffExperience()) await markStaffEvent(result.event_id, "synced");
            else await markAdminEvent(result.event_id, "synced");
          } else if (result.status === "conflict" || result.reason === "stale_revision" || result.reason === "batch_cannot_absorb" || result.reason === "second_opening") {
            if (staffExperience()) await markStaffEvent(result.event_id, "conflict");
            else await markAdminEvent(result.event_id, "conflict");
          } else if (result.status === "rejected") {
            if (staffExperience()) await markStaffEvent(result.event_id, "rejected");
            else await markAdminEvent(result.event_id, "rejected");
          }
        }
        const remaining = staffExperience() ? await pendingStaffEvents() : await pendingAdminEvents();
        if (remaining.length === 0) {
          if (staffExperience()) {
            const snapshot = await readStaffSnapshot();
            await markStaffSynced(snapshot.device?.lastAppliedSeq ?? 0);
          } else {
            const snapshot = await readAdminSnapshot();
            await markAdminSynced(snapshot.device?.lastAppliedSeq ?? 0);
          }
          await bootstrapFromCloud();
        }
      }
      await publishLocal(null);
    } catch (error) {
      await publishLocal(error instanceof Error ? error.message : "Synchronization did not finish.");
    }
  }

  async function refresh() {
    try {
      assertAndroidNative();
    } catch (error) {
      set({ sessionStatus: "unavailable", signedIn: false, notice: error instanceof Error ? error.message : "The operational Android database could not be opened." });
      return;
    }
    if (!person) {
      set({ sessionStatus: "unavailable", notice: "The local database configuration is missing." });
      return;
    }
    const sessionResult = await person.auth.getSession();
    const session = sessionResult.data.session;
    if (!session) {
      set({ signedIn: false, sessionStatus: "unauthenticated", displayName: "", products: [], movements: [], notice: null });
      return;
    }
    const bound = await readAdminSecret(BOUND_PROFILE_KEY);
    let authorizedOnline = false;
    if (online) {
      const profileResult = await person.from("profiles").select("id, role, display_name, disabled_at").eq("auth_user_id", session.user.id).maybeSingle();
      const operational = await person.rpc("android_person_session_status");
      if (profileResult.error || operational.error) {
        online = false;
      } else if (operational.data?.ok !== true || !profileResult.data || profileResult.data.disabled_at) {
        await person.auth.signOut();
        set({ signedIn: false, sessionStatus: "unauthorized", notice: "This account cannot use this phone." });
        return;
      } else if (profileResult.data.role === "admin") {
        const hosted = await person.rpc("hosted_session_status");
        if (hosted.error || hostedSessionDecision(profileResult.data) !== "ready" || hosted.data?.ok !== true) {
          await person.auth.signOut();
          set({ signedIn: false, sessionStatus: "unauthorized", notice: "This account cannot use this phone." });
          return;
        }
        authorizedOnline = true;
        profileId = profileResult.data?.id ?? null;
        if (bound && profileId && bound !== profileId && await enrolledDeviceStillRecognized()) {
          await person.auth.signOut();
          set({ signedIn: false, sessionStatus: "unauthorized", notice: "This phone is enrolled for a different person." });
          return;
        }
        try {
          await openAdminDatabase();
        } catch (error) {
          set({ sessionStatus: "unavailable", signedIn: false, notice: error instanceof Error ? error.message : "The operational Android database could not be opened." });
          return;
        }
        if (profileId) {
          await writeAdminSecret(BOUND_PROFILE_KEY, profileId);
          await bindAdminProfile(profileId);
        }
        if (profileResult.data?.display_name) await writeAdminSecret(DISPLAY_NAME_KEY, profileResult.data.display_name);
        await writeAdminSecret(BOUND_ROLE_KEY, "admin");
        const peopleResult = await person.from("profiles").select("id, display_name, disabled_at, role");
        set({
          signedIn: true,
          sessionStatus: "loading",
          displayName: profileResult.data?.display_name ?? "Administrator",
          role: "admin",
          people: (peopleResult.data ?? []).map((personRow) => ({
            profileId: personRow.id,
            displayName: personRow.display_name,
            disabled: personRow.disabled_at !== null,
            role: personRow.role === "staff" ? "staff" : "admin",
          })),
        });
      } else if (profileResult.data.role === "staff") {
        authorizedOnline = true;
        profileId = profileResult.data?.id ?? null;
        if (bound && profileId && bound !== profileId && await enrolledDeviceStillRecognized()) {
          await person.auth.signOut();
          set({ signedIn: false, sessionStatus: "unauthorized", notice: "This phone is enrolled for a different person." });
          return;
        }
        try {
          await openStaffDatabase();
        } catch (error) {
          set({ sessionStatus: "unavailable", signedIn: false, notice: error instanceof Error ? error.message : "The employee database could not be opened." });
          return;
        }
        if (profileId) await writeAdminSecret(BOUND_PROFILE_KEY, profileId);
        if (profileResult.data?.display_name) await writeAdminSecret(DISPLAY_NAME_KEY, profileResult.data.display_name);
        await writeAdminSecret(BOUND_ROLE_KEY, "staff");
        set({
          signedIn: true,
          sessionStatus: "loading",
          displayName: profileResult.data?.display_name ?? "Employee",
          role: "staff",
          people: [],
        });
      } else {
        await person.auth.signOut();
        set({ signedIn: false, sessionStatus: "unauthorized", notice: "This account cannot use this phone." });
        return;
      }
    }
    if (!authorizedOnline) {
      if (!bound) {
        set({ signedIn: false, sessionStatus: "unauthenticated", notice: "This phone needs to reconnect and sign in again." });
        return;
      }
      profileId = bound;
      const savedName = await readAdminSecret(DISPLAY_NAME_KEY);
      const savedRole = await readAdminSecret(BOUND_ROLE_KEY);
      const offlineRole = savedRole === "staff" || state.role === "staff" ? "staff" : "admin";
      try {
        if (offlineRole === "staff") await openStaffDatabase();
        else await openAdminDatabase();
      } catch (error) {
        set({ sessionStatus: "unavailable", signedIn: false, notice: error instanceof Error ? error.message : "The operational Android database could not be opened." });
        return;
      }
      set({
        signedIn: true,
        sessionStatus: "loading",
        displayName: state.displayName || savedName || (offlineRole === "staff" ? "Employee" : "Administrator"),
        role: offlineRole,
      });
    }
    const lastSync = await readAdminSecret(LAST_SYNC_KEY);
    if (lastSync && Date.now() - Date.parse(lastSync) > 7 * 24 * 60 * 60 * 1000 && !online) {
      set({ notice: "This phone needs to reconnect and sign in again. Pending local work is kept." });
      await publishLocal();
      return;
    }
    const email = await readAdminSecret(DEVICE_EMAIL_KEY);
    if (!email) {
      set({ notice: "Enroll this phone before using shop inventory." });
      await publishLocal();
      return;
    }
    try {
      if (!online) {
        await publishLocal("This phone is offline. Saved inventory stays on this device.");
        return;
      }
      await ensureDeviceSession();
      const access = await device?.rpc("sync_device_access_status");
      if (access?.error) {
        await publishLocal("This phone is offline. Saved inventory stays on this device.");
        return;
      }
      const accessBody = access?.data as { access?: string; reason?: string } | null;
      if (accessBody?.access === "pending") {
        set({ notice: "Waiting for administrator approval. Approve this phone from Devices on the hosted administrator page." });
        await publishLocal();
        return;
      }
      if (accessBody?.access !== "active") {
        set({
          notice: accessBody?.reason === "credential_stale"
            ? "This phone needs to sign in again and be approved after the password change. Pending local work is kept."
            : "This phone is not allowed to use the shop records. Pending local work is kept.",
        });
        await publishLocal();
        return;
      }
      await syncNowInternal();
    } catch (error) {
      await publishLocal(error instanceof Error ? error.message : "The shop records could not be loaded.");
    }
  }

  if (typeof window !== "undefined") {
    void refresh();
    window.addEventListener("online", () => {
      online = true;
      void syncNowInternal();
    });
    window.addEventListener("offline", () => {
      online = false;
      void publishLocal("This phone is offline. Local work stays here until it reconnects.");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.sessionStatus === "ready") void syncNowInternal();
    });
  }

  async function requireReadyActor() {
    if (state.sessionStatus !== "ready" || !profileId) throw new Error(staffExperience() ? "Sign in before saving." : "Sign in as an administrator before saving.");
    if (staffExperience() ? !staffWritesEnabled() : !adminWritesEnabled()) throw new Error("This phone refused writes after a failed database migration.");
    const lastSync = await readAdminSecret(LAST_SYNC_KEY);
    if (lastSync && Date.now() - Date.parse(lastSync) > 7 * 24 * 60 * 60 * 1000) {
      throw new Error("This phone needs to reconnect and sign in again before recording stock.");
    }
    return profileId;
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

  async function personRpc(name: string, args: Record<string, unknown>): Promise<StoreResult & { id?: string; pairingCode?: string; requestId?: string; revokedDeviceId?: string }> {
    if (!person || state.sessionStatus !== "ready") return { ok: false, error: "Sign in as an administrator before saving." };
    if (!online) return { ok: false, error: "This action needs a connection." };
    const { data, error } = await person.rpc(name, args);
    const body = data as { ok?: boolean; error?: string; id?: string; pairing_code?: string; request_id?: string; revoked_device_id?: string } | null;
    if (error || !body?.ok) return { ok: false, error: deviceError(body?.error) };
    return { ok: true, id: body.id, pairingCode: body.pairing_code, requestId: body.request_id, revokedDeviceId: body.revoked_device_id };
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signIn(email, password) {
      if (!person || !password) {
        set({ sessionStatus: "unauthenticated", signedIn: false, notice: "Enter the account email and password." });
        return;
      }
      set({ sessionStatus: "loading", notice: null });
      void person.auth.signInWithPassword({ email, password }).then(async (result) => {
        if (result.error) {
          set({ sessionStatus: "unauthenticated", signedIn: false, notice: "Sign-in failed." });
          return;
        }
        await refresh();
      }).catch(() => set({ sessionStatus: "unavailable", notice: "The database is unavailable." }));
    },
    signOut() {
      void (async () => {
        await person?.auth.signOut();
        await clearPersonSecrets();
        profileId = null;
        set({ signedIn: false, sessionStatus: "unauthenticated", displayName: "", products: [], movements: [], stocktakes: [], attendance: { events: [] }, pendingEvents: [], people: [], notice: null });
      })();
    },
    setRole() {
      set({ notice: "This administrator phone does not use a role selector." });
    },
    changePassword() {
      set({ notice: "Change the administrator password from the hosted administrator page." });
    },
    disableEmployee() {
      return later("Disable an employee from the hosted administrator page while this phone is online.");
    },
    async saveProduct(input: ProductInput, existingId?: string) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot change the catalog." };
      if (!online) return { ok: false as const, error: "Product changes need a connection. Try again when this phone is online." };
      if (!person || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before saving." };
      const parsed = productSchema.safeParse(input);
      if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0]?.message ?? "Check the product." };
      const price = pesosToCentavos(parsed.data.sellingPrice);
      if (price === "invalid") return { ok: false as const, error: "That price is not a valid peso amount." };
      if (price === 0 && !input.confirmZeroPrice) return { ok: false as const, error: "Confirm that the selling price is really zero." };
      if (!existingId) {
        const created = await person.rpc("admin_create_product", {
          p_name: parsed.data.name, p_category: parsed.data.category, p_review_note: parsed.data.reviewNote,
          p_price_centavos: price, p_confirm_zero: Boolean(input.confirmZeroPrice), p_base_unit: "piece",
        });
        const body = created.data as { ok?: boolean; id?: string; error?: string } | null;
        if (created.error || !body?.ok || !body.id) return { ok: false as const, error: "The product was not created." };
        if (typeof input.barcode === "string" && input.barcode.trim()) {
          const barcode = await personRpc("admin_save_barcode", { p_product_id: body.id, p_barcode: input.barcode });
          if (!barcode.ok) return { ok: false as const, error: barcode.error };
        }
        await syncNowInternal();
        return { ok: true as const, id: body.id };
      }
      const previous = state.products.find((product) => product.id === existingId);
      const updated = await person.rpc("admin_save_product", {
        p_product_id: existingId, p_name: parsed.data.name, p_category: parsed.data.category, p_review_note: parsed.data.reviewNote,
        p_base_version: previous?.recordVersion ?? 1, p_price_centavos: price, p_confirm_zero: Boolean(input.confirmZeroPrice),
      });
      const body = updated.data as { ok?: boolean } | null;
      if (updated.error || !body?.ok) return { ok: false as const, error: "The product was not saved." };
        if (typeof input.barcode === "string") {
          const barcode = await personRpc("admin_save_barcode", { p_product_id: existingId, p_barcode: input.barcode });
          if (!barcode.ok) return { ok: false as const, error: barcode.error };
        }
        await syncNowInternal();
        return { ok: true as const, id: existingId };
      },
    async approveProduct(id) {
      if (staffExperience()) return later("Employees cannot approve products.");
      if (!online || !person) return later("Approving a draft needs a connection.");
      const result = await person.rpc("admin_approve_draft", { p_product_id: id });
      if (result.error) return { ok: false as const, error: "The draft was not approved." };
      await syncNowInternal();
      return { ok: true as const };
    },
    async postMovement(input) {
      try {
        const actor = await requireReadyActor();
        if (staffExperience()) {
          if (input.type !== "receipt" && input.type !== "damage" && input.type !== "spoilage") {
            return { ok: false as const, error: "That stock action is not available on this phone." };
          }
          if (!online) return { ok: false as const, error: "Receiving, damage, and spoilage need a connection. Nothing was saved." };
          const result = await enqueueStaffOnlineMovement({
            operationId: input.submissionId ?? crypto.randomUUID(),
            productId: input.productId,
            quantity: input.quantity,
            note: input.note,
            type: input.type,
            expiryOn: input.expiryOn,
            actorProfileId: actor,
          });
          await syncNowInternal();
          const snapshot = await readStaffSnapshot();
          const leftover = snapshot.pending.find((row) => row.eventId === result.eventId || row.operationId === (input.submissionId ?? ""));
          if (leftover) {
            await publishStaffLocal(leftover.status === "rejected" || leftover.status === "conflict"
              ? "The server did not accept that stock change. On hand was not changed."
              : "The stock change is waiting for the server. On hand was not changed yet.");
            return { ok: false as const, error: leftover.status === "rejected" || leftover.status === "conflict" ? "The server did not accept that stock change." : "The server has not confirmed that stock change yet." };
          }
          await publishStaffLocal(input.type === "receipt" ? "Stock received." : input.type === "damage" ? "Damage recorded." : "Spoilage recorded.");
          return { ok: true as const, duplicate: result.duplicate };
        }
        if (input.type === "receipt") {
          const result = await postAdminReceipt({
            operationId: input.submissionId ?? crypto.randomUUID(),
            productId: input.productId,
            quantity: input.quantity,
            note: input.note,
            expiryOn: input.expiryOn,
            actorProfileId: actor,
          });
          await publishLocal(online ? "Stock added on this phone. It is waiting to sync." : "Stock added on this phone. It will sync when the phone reconnects.");
          if (online) void syncNowInternal();
          return { ok: true as const, duplicate: result.duplicate };
        }
        if (input.type === "opening") {
          const result = await postAdminCount({
            operationId: input.submissionId ?? crypto.randomUUID(),
            productId: input.productId,
            counted: input.quantity,
            confirmZero: input.quantity === 0,
            actorProfileId: actor,
          });
          await publishLocal("Opening count saved on this phone. It is waiting to sync.");
          if (online) void syncNowInternal();
          return { ok: true as const, duplicate: result.duplicate };
        }
        if (input.type === "damage" || input.type === "spoilage" || input.type === "supplier_return" || input.type === "manual_removal") {
          const result = await postAdminRemoval({
            operationId: input.submissionId ?? crypto.randomUUID(),
            productId: input.productId,
            quantity: input.quantity,
            note: input.note,
            type: input.type,
            actorProfileId: actor,
          });
          await publishLocal("Stock removed on this phone. It is waiting to sync.");
          if (online) void syncNowInternal();
          return { ok: true as const, duplicate: result.duplicate };
        }
        return { ok: false as const, error: "That stock action is not available on this phone." };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The stock change was not saved." };
      }
    },
    async countProduct(productId, counted, options) {
      try {
        const actor = await requireReadyActor();
        if (staffExperience()) {
          const result = await postStaffCount({
            operationId: options?.submissionId ?? crypto.randomUUID(),
            productId,
            counted,
            confirmZero: options?.confirmZero,
            actorProfileId: actor,
          });
          await publishStaffLocal(result.pending ? "Count saved. It is waiting for an administrator decision." : "Count saved on this phone. It is waiting to sync.");
          if (online) void syncNowInternal();
          return { ok: true as const, pending: result.pending };
        }
        const result = await postAdminCount({
          operationId: crypto.randomUUID(),
          productId,
          counted,
          confirmZero: options?.confirmZero,
          actorProfileId: actor,
        });
        await publishLocal("Count saved on this phone. It is waiting to sync.");
        if (online) void syncNowInternal();
        return { ok: true as const, pending: result.pending };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The count was not saved." };
      }
    },
    async reverseMovement(movementId: string) {
      if (staffExperience()) return later("Employees cannot reverse stock.");
      try {
        const actor = await requireReadyActor();
        const result = await postAdminReversal({ operationId: crypto.randomUUID(), movementId, actorProfileId: actor });
        await publishLocal("Reversal saved on this phone. It is waiting to sync.");
        if (online) void syncNowInternal();
        return { ok: true as const, duplicate: result.duplicate };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The reversal was not saved." };
      }
    },
    addAlias(productId, alias) {
      if (staffExperience()) return later("Employees cannot change the catalog.");
      return personRpc("admin_add_alias", { p_product_id: productId, p_alias: alias }).then(async (result) => {
        if (result.ok) await syncNowInternal();
        return result.ok ? { ok: true as const } : result;
      });
    },
    setUnit(productId, packFactor) {
      if (staffExperience()) return later("Employees cannot change the catalog.");
      return personRpc("admin_set_unit", { p_product_id: productId, p_factor: packFactor }).then(async (result) => {
        if (result.ok) await syncNowInternal();
        return result.ok ? { ok: true as const } : result;
      });
    },
    async lookupBarcode(barcode) {
      const match = state.products.find((product) => product.barcode === barcode && product.status === "active");
      if (!match) return { ok: false as const, error: "No product uses that barcode." };
      return { ok: true as const, id: match.id, name: match.name };
    },
    archiveProduct(productId) {
      if (staffExperience()) return later("Employees cannot change the catalog.");
      return personRpc("admin_archive_product", { p_product_id: productId }).then(async (result) => {
        if (result.ok) await syncNowInternal();
        return result.ok ? { ok: true as const } : result;
      });
    },
    restoreProduct(productId) {
      if (staffExperience()) return later("Employees cannot change the catalog.");
      return personRpc("admin_restore_product", { p_product_id: productId }).then(async (result) => {
        if (result.ok) await syncNowInternal();
        return result.ok ? { ok: true as const } : result;
      });
    },
    async reviewStocktake(id, decision) {
      if (staffExperience()) return later("Employees cannot approve their own counts.");
      if (!online || !person) return later("Count decisions need a connection.");
      const result = await person.rpc("admin_decide_count", {
        p_submission_id: id,
        p_approve: decision === "approved",
        p_batch_id: null,
        p_reason: decision === "rejected" ? "Rejected from the count screen." : null,
      });
      const body = result.data as { ok?: boolean } | null;
      if (result.error || body?.ok === false) return { ok: false as const, error: "The count decision was not saved." };
      await syncNowInternal();
      return { ok: true as const };
    },
    async clock(kind, at) {
      if (!staffExperience()) return later("Attendance is not part of this administrator phone yet.");
      try {
        const actor = await requireReadyActor();
        await postStaffClock({ operationId: crypto.randomUUID(), kind, at, actorProfileId: actor });
        await publishStaffLocal(kind === "in" ? "Clocked in. Waiting to sync." : "Clocked out. Waiting to sync.");
        if (online) void syncNowInternal();
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The clock event was not saved." };
      }
    },
    async toggleBreak(at) {
      if (!staffExperience()) return later("Attendance is not part of this administrator phone yet.");
      try {
        const actor = await requireReadyActor();
        await postStaffBreak({ operationId: crypto.randomUUID(), at, actorProfileId: actor });
        await publishStaffLocal("Break recorded. Waiting to sync.");
        if (online) void syncNowInternal();
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : "The break was not saved." };
      }
    },
    correctShift() { return later("Attendance correction stays on the hosted administrator page."); },
    async confirmAttendance(shiftId, recordVersion) {
      if (staffExperience()) return later("Employees cannot confirm attendance.");
      if (!online || !person) return later("Confirmation needs a connection.");
      const result = await person.rpc("confirm_attendance_shift", { p_shift_id: shiftId, p_record_version: recordVersion });
      const body = result.data as { ok?: boolean; error?: string } | null;
      if (result.error || body?.ok === false) return { ok: false as const, error: body?.error ?? "The shift was not confirmed." };
      await loadAdminAttendance();
      await publishLocal("Attendance confirmed.");
      return { ok: true as const };
    },
    setClosing() { return later("Closing stays on the current shop screens."); },
    finishClosing() { return later("Closing stays on the current shop screens."); },
    reopenClosing() { return later("Closing stays on the current shop screens."); },
    toggleRestock() { return later("Restocking stays on the current shop screens."); },
    completePosTask() { return later("POS tasks stay on the current shop screens."); },
    async setTracking(productId, enabled) {
      if (staffExperience()) return later("Employees cannot change tracking.");
      if (!online || !person) return later("Tracking changes need a connection.");
      const result = await person.rpc("admin_set_tracking", { p_product_id: productId, p_enabled: enabled });
      const body = result.data as { ok?: boolean } | null;
      if (result.error || body?.ok === false) return { ok: false as const, error: "Tracking was not changed." };
      await syncNowInternal();
      return { ok: true as const };
    },
    async setCost(productId, costCentavos, confirmZero) {
      if (staffExperience()) return later("Employees cannot change buying costs.");
      if (!online || !person) return later("Cost changes need a connection.");
      const result = await person.rpc("admin_change_cost", { p_product_id: productId, p_centavos: costCentavos, p_confirm_zero: Boolean(confirmZero) });
      const body = result.data as { ok?: boolean } | null;
      if (result.error || body?.ok === false) return { ok: false as const, error: "The cost was not saved." };
      await syncNowInternal();
      return { ok: true as const };
    },
    async listDevices() {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot manage devices." };
      if (!person || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before reading devices." };
      if (!online) return { ok: false as const, error: "Device management needs a connection." };
      const { data, error } = await person.rpc("admin_list_devices");
      if (error || !Array.isArray(data)) return { ok: false as const, error: "The device list could not be read." };
      return {
        ok: true as const,
        devices: data.map((row: Record<string, unknown>) => ({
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
        })),
      };
    },
    async listDeviceRegistrations() {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot manage devices." };
      if (!person || state.sessionStatus !== "ready") return { ok: false as const, error: "Sign in as an administrator before reading registrations." };
      if (!online) return { ok: false as const, error: "Device management needs a connection." };
      const { data, error } = await person.rpc("admin_list_device_registrations");
      if (error || !Array.isArray(data)) return { ok: false as const, error: "The registration list could not be read." };
      return {
        ok: true as const,
        requests: data.map((row: Record<string, unknown>) => ({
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
        })),
      };
    },
    async createDeviceRegistration(profileId, deviceClass, label) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot manage devices." };
      const result = await personRpc("admin_create_device_registration", {
        p_profile_id: profileId,
        p_device_class: deviceClass,
        p_label: label,
      });
      if (!result.ok || !result.pairingCode || !result.requestId) return { ok: false as const, error: result.ok ? "The registration was not created." : result.error };
      return { ok: true as const, pairingCode: result.pairingCode, requestId: result.requestId };
    },
    async approveDeviceRegistration(requestId, deviceClass, profileId) {
      if (staffExperience()) return later("Employees cannot manage devices.");
      const result = await personRpc("admin_approve_device_registration", { p_request_id: requestId, p_device_class: deviceClass, p_profile_id: profileId });
      return result.ok ? { ok: true as const } : result;
    },
    async cancelDeviceRegistration(requestId) {
      if (staffExperience()) return later("Employees cannot manage devices.");
      const result = await personRpc("admin_cancel_device_registration", { p_request_id: requestId });
      return result.ok ? { ok: true as const } : result;
    },
    async refuseDeviceRegistration(requestId) {
      if (staffExperience()) return later("Employees cannot manage devices.");
      const result = await personRpc("admin_refuse_device_registration", { p_request_id: requestId });
      return result.ok ? { ok: true as const } : result;
    },
    async disableDevice(deviceId) {
      if (staffExperience()) return later("Employees cannot manage devices.");
      const result = await personRpc("admin_disable_device", { p_device_id: deviceId });
      return result.ok ? { ok: true as const } : result;
    },
    async revokeDevice(deviceId) {
      if (staffExperience()) return later("Employees cannot manage devices.");
      const result = await personRpc("admin_revoke_device", { p_device_id: deviceId });
      return result.ok ? { ok: true as const } : result;
    },
    async replaceDevice(deviceId, label) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot manage devices." };
      const result = await personRpc("admin_replace_device", { p_device_id: deviceId, p_label: label });
      if (!result.ok || !result.pairingCode || !result.requestId) {
        return { ok: false as const, error: result.ok ? "The device was not replaced." : result.error, revokedDeviceId: result.revokedDeviceId };
      }
      return { ok: true as const, pairingCode: result.pairingCode, requestId: result.requestId, revokedDeviceId: result.revokedDeviceId };
    },
    async reconcileConflict(conflictId, reason) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot resolve administrator conflicts." };
      if (!online || !person) return { ok: false as const, error: "Conflict decisions need a connection." };
      if (!reason.trim()) return { ok: false as const, error: "Record why this conflict is being resolved." };
      const snapshot = await readAdminSnapshot();
      const conflict = snapshot.conflicts.find((item) => item.id === conflictId);
      if (!conflict?.eventId) return { ok: false as const, error: "That conflict is missing its original event." };
      const local = await adminEventById(conflict.eventId);
      const deviceId = snapshot.device?.deviceId;
      if (!local || !deviceId) return { ok: false as const, error: "This phone cannot match that conflict to a pending sequence." };
      const voided = await person.rpc("admin_void_sequence", {
        p_device_id: deviceId,
        p_generation: local.generation,
        p_seq: local.deviceSeq,
        p_reason: reason,
      });
      const voidBody = voided.data as { ok?: boolean; error?: string } | null;
      if (voided.error || voidBody?.ok !== true) {
        return { ok: false as const, error: voidBody?.error === "void_not_head" ? "Only the oldest unresolved sequence can be released." : "The rejected sequence was not released." };
      }
      await markAdminEvent(conflict.eventId, "synced");
      const resolved = await person.rpc("admin_resolve_stock_conflict", { p_conflict_id: conflictId, p_reason: reason });
      const body = resolved.data as { ok?: boolean; error?: string } | null;
      if (resolved.error || (body?.ok !== true && body?.error !== "already_resolved")) {
        return { ok: false as const, error: "The sequence was released, but the conflict stayed open." };
      }
      await bootstrapFromCloud();
      await publishLocal("The cloud stock was kept. The rejected local change was released.");
      return { ok: true as const };
    },
    syncNow() {
      void syncNowInternal();
    },
    clearTransientNotice() {
      if (state.notice && !isDurableAdminNotice(state.notice)) set({ notice: null });
    },
    async pickProductPhoto(productId, source) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot change product photographs." };
      if (source === "original") {
        const product = state.products.find((item) => item.id === productId);
        const original = product && demoProductPhoto(product.name);
        if (!original) return { ok: false as const, error: "No original photo is available." };
        return pickProductPhotoFromSystem(original);
      }
      return pickProductPhotoFromSystem();
    },
    async commitProductPhoto(productId, token) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot change product photographs." };
      const result = await commitPendingProductPhoto(productId, token);
      if (!result.ok) return result;
      await publishLocal("Photo saved on this phone.");
      return { ok: true as const };
    },
    discardProductPhoto(token) {
      discardPendingProductPhoto(token);
    },
    async removeProductPhoto(productId) {
      if (staffExperience()) return { ok: false as const, error: "Employees cannot change product photographs." };
      const result = await removePersistedProductPhoto(productId);
      if (!result.ok) return result;
      await publishLocal("Photo removed on this phone.");
      return { ok: true as const };
    },
  };
}

export async function enrollOperationalPhone(label: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  if (!url || !key) return { ok: false, error: "The local database configuration is missing." };
  const person = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: createPersonAuthStorage(), storageKey: "sylvia-admin-person" } });
  const device = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: createDeviceAuthStorage(), storageKey: "sylvia-admin-device" } });
  const session = await person.auth.getSession();
  const token = session.data.session?.access_token;
  if (!token) return { ok: false, error: "Sign in before enrolling this phone." };
  const enrolled = await fetch(`${enrollUrl()}/enroll`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  const body = await enrolled.json() as { ok?: boolean; email?: string; password?: string; error?: string };
  if (!enrolled.ok || !body.ok || !body.email || !body.password) return { ok: false, error: "The trusted enrollment service did not create a device sign-in." };
  await writeAdminSecret(DEVICE_EMAIL_KEY, body.email);
  await writeAdminSecret(DEVICE_SECRET_KEY, body.password);
  await device.auth.signOut();
  const deviceSignIn = await device.auth.signInWithPassword({ email: body.email, password: body.password });
  if (deviceSignIn.error) return { ok: false, error: "The phone could not sign in as a registered device." };
  const requested = await person.rpc("request_own_device_registration", { p_label: label || "Shop phone" });
  const requestedBody = requested.data as { ok?: boolean; pairing_code?: string; error?: string } | null;
  if (requested.error || !requestedBody?.ok || !requestedBody.pairing_code) return { ok: false, error: "The registration request was not created." };
  const claimed = await device.rpc("claim_device_registration", { p_pairing_code: requestedBody.pairing_code });
  const claimedBody = claimed.data as { ok?: boolean; error?: string } | null;
  if (claimed.error || !claimedBody?.ok) return { ok: false, error: "The phone could not claim its registration." };
  return { ok: true };
}

export async function operationalEnrollmentState(): Promise<"needed" | "pending" | "ready" | "blocked"> {
  const email = await readAdminSecret(DEVICE_EMAIL_KEY);
  if (!email) return "needed";
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  if (!url || !key) return "blocked";
  const device = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: createDeviceAuthStorage(), storageKey: "sylvia-admin-device" } });
  const password = await readAdminSecret(DEVICE_SECRET_KEY);
  const current = await device.auth.getSession();
  if (!current.data.session && password) {
    const signed = await device.auth.signInWithPassword({ email, password });
    if (signed.error) return typeof navigator !== "undefined" && navigator.onLine === false ? "ready" : "needed";
  }
  let access = await device.rpc("sync_device_access_status");
  if ((access.error || !access.data) && password) {
    await device.auth.signOut();
    const signed = await device.auth.signInWithPassword({ email, password });
    if (signed.error) return typeof navigator !== "undefined" && navigator.onLine === false ? "ready" : "needed";
    access = await device.rpc("sync_device_access_status");
  }
  if (access.error) return typeof navigator !== "undefined" && navigator.onLine === false ? "ready" : "needed";
  const body = access.data as { access?: string; reason?: string } | null;
  if (body?.access === "active") return "ready";
  if (body?.access === "pending") return "pending";
  if (body?.reason === "credential_stale" || body?.reason === "revoked" || body?.reason === "disabled") return "needed";
  return "blocked";
}
