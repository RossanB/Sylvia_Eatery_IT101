"use client";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { hostedSessionDecision } from "@/domain/app-mode";
import type { ClosingState, PreviewState, Product, Role } from "@/domain/types";
import type { Repository, StoreResult } from "./types";
import { ANDROID_CONFIG_ERROR, androidAuthConfigured, assertAndroidNative } from "./android-native";
import {
  androidWritesEnabled,
  beginUncommitted,
  closeAndroidDatabase,
  commitOpenTransaction,
  commitPendingCount,
  explicitRollbackProbe,
  failBetweenWrites,
  openAndroidDatabase,
  probeRows,
  readSnapshot,
  recordedPragmas,
  type FailureInjectionResult,
  type FeasibilitySnapshot,
} from "./android-sqlite";
import { MISMATCHED_RETRY_ERROR } from "./android-retry";
import { copyCsvText, pickAndCopyCsv, readPrivateCopy, cleanupCsvCopy, type CsvPickResult } from "./android-files";
import {
  clearAuthSecrets,
  clearSyntheticSecret,
  createSecureAuthStorage,
  readSyntheticSecret,
  SYNTHETIC_SECRET_KEY,
  webViewContainsSecret,
  writeSyntheticSecret,
} from "./android-secrets";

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

const later = (): StoreResult => ({ ok: false, error: "This action is not part of the Android feasibility proof." });

export type AndroidFeasibilityApi = {
  snapshot(): Promise<FeasibilitySnapshot>;
  recordPendingCount(operationId?: string, quantity?: number, productId?: string): Promise<{ ok: true; duplicate: boolean; mismatch: boolean; operationId: string } | { ok: false; error: string; duplicate: boolean; mismatch: boolean }>;
  concurrentPendingCount(operationId: string, quantity?: number): Promise<{ firstDuplicate: boolean; secondDuplicate: boolean }>;
  rollbackProbe(operationId: string, quantity: number): Promise<void>;
  failBetweenProbe(operationId: string, quantity: number): Promise<FailureInjectionResult>;
  beginUncommitted(operationId: string, quantity: number): Promise<{ productId: string; balance: number | null; counted: boolean; outbox: number; results: number }>;
  commitOpen(): Promise<void>;
  probe(operationId: string, productId?: string): Promise<Awaited<ReturnType<typeof probeRows>>>;
  writeSecret(value: string): Promise<void>;
  readSecret(): Promise<string | null>;
  clearSecret(): Promise<void>;
  secretInWebView(value: string): boolean;
  pickCsv(): Promise<CsvPickResult>;
  copyCsvText(input: { filename: string; size: number; text: string; sourcePath: string }): Promise<CsvPickResult>;
  readCopy(path: string): Promise<string>;
  cleanupCopy(id: string): Promise<void>;
  signInDebug(email: string, password: string): Promise<void>;
  corruptStoredSession(): Promise<void>;
  authConfigured(): boolean;
  webViewHasAuthMaterial(): boolean;
  pragmas(): ReturnType<typeof recordedPragmas>;
};

type AndroidStore = Repository & { feasibility: AndroidFeasibilityApi };

function toProducts(snapshot: FeasibilitySnapshot, role: Role): Product[] {
  return snapshot.products.map((item) => ({
    id: item.id,
    sourceLabel: item.barcode,
    name: item.name,
    category: item.category,
    status: "active",
    reviewStatus: null,
    reviewNote: item.upgradeNote,
    reviewHistory: [],
    barcode: item.barcode,
    sellingPriceCentavos: role === "staff" ? item.sellingPriceCentavos : item.sellingPriceCentavos,
    onHand: item.counted ? item.onHand : null,
    trackingEnabled: true,
    restockTarget: null,
    batches: [],
    baseUnit: "piece",
    origin: "database",
  }));
}

function baseState(): PreviewState {
  return {
    signedIn: false,
    role: "admin",
    displayName: "",
    sessionStatus: typeof window === "undefined" ? "loading" : "loading",
    mode: "android",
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
    notice: "Opening the Android feasibility store.",
    syncBanner: "Changes are saved on this device and have not been synchronized.",
  };
}

export function createAndroidStore(): AndroidStore {
  let state = baseState();
  const listeners = new Set<() => void>();
  let snapshot: FeasibilitySnapshot | null = null;
  let supabase: SupabaseClient | null = null;

  function publish(patch: Partial<PreviewState>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }

  async function refreshSnapshot() {
    snapshot = await readSnapshot();
    publish({
      products: toProducts(snapshot, state.role),
      inventoryRevision: state.inventoryRevision + 1,
      notice: snapshot.pending.length > 0 ? "Changes are saved on this device and have not been synchronized." : "Synthetic records are stored on this device.",
      syncBanner: "Changes are saved on this device and have not been synchronized.",
    });
  }

  async function boot() {
    if (typeof window === "undefined") return;
    try {
      assertAndroidNative();
      try {
        await openAndroidDatabase();
      } catch (error) {
        if (!androidWritesEnabled()) {
          await refreshSnapshot();
          publish({
            signedIn: true,
            role: "admin",
            displayName: "Synthetic administrator",
            sessionStatus: "ready",
            notice: error instanceof Error ? error.message : "The feasibility migration failed. Existing records were kept and writes are refused.",
          });
          return;
        }
        throw error;
      }
      if (androidAuthConfigured()) {
        const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
        const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
        supabase = createClient(url, key, {
          auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false,
            storage: createSecureAuthStorage(),
          },
        });
        const sessionResult = await supabase.auth.getSession();
        if (sessionResult.error) {
          publish({ sessionStatus: "unavailable", signedIn: false, notice: "The local authentication service is unavailable." });
        } else if (sessionResult.data.session) {
          const profile = await supabase
            .from("profiles")
            .select("id, role, display_name, disabled_at")
            .eq("auth_user_id", sessionResult.data.session.user.id)
            .maybeSingle();
          if (hostedSessionDecision(profile.data) === "ready") {
            publish({
              signedIn: true,
              role: "admin",
              displayName: profile.data?.display_name ?? "Synthetic administrator",
              sessionStatus: "ready",
            });
          } else {
            await supabase.auth.signOut();
            await clearAuthSecrets();
            publish({ signedIn: false, sessionStatus: "unauthorized", notice: "This synthetic account cannot use the feasibility app." });
          }
        } else {
          publish({
            signedIn: false,
            role: "admin",
            displayName: "",
            sessionStatus: "unauthenticated",
            notice: "Debug authentication is configured. Sign in with the synthetic administrator. The password is typed at runtime and is not compiled into the application.",
          });
        }
      } else {
        publish({
          signedIn: true,
          role: "admin",
          displayName: "Synthetic administrator",
          sessionStatus: "ready",
        });
      }
      await refreshSnapshot();
    } catch (error) {
      publish({
        signedIn: false,
        sessionStatus: "error",
        products: [],
        notice: error instanceof Error ? error.message : ANDROID_CONFIG_ERROR,
      });
    }
  }

  void boot();

  const feasibility: AndroidFeasibilityApi = {
    snapshot: async () => {
      snapshot = await readSnapshot();
      return snapshot;
    },
    async recordPendingCount(operationId = crypto.randomUUID(), quantity = 4, productId = "syn-001") {
      try {
        if (!androidWritesEnabled()) return { ok: false, error: "Writes are refused after a failed migration.", duplicate: false, mismatch: false };
        const saved = await commitPendingCount(operationId, productId, quantity);
        await refreshSnapshot();
        return { ok: true, duplicate: saved.duplicate, mismatch: saved.mismatch, operationId };
      } catch (error) {
        const message = error instanceof Error ? error.message : "The pending operation failed.";
        return { ok: false, error: message, duplicate: false, mismatch: message === MISMATCHED_RETRY_ERROR };
      }
    },
    async concurrentPendingCount(operationId, quantity = 5) {
      const [first, second] = await Promise.all([
        commitPendingCount(operationId, "syn-001", quantity),
        commitPendingCount(operationId, "syn-001", quantity),
      ]);
      await refreshSnapshot();
      return { firstDuplicate: first.duplicate, secondDuplicate: second.duplicate };
    },
    rollbackProbe: (operationId, quantity) => explicitRollbackProbe(operationId, quantity),
    failBetweenProbe: (operationId, quantity) => failBetweenWrites(operationId, quantity),
    beginUncommitted: (operationId, quantity) => beginUncommitted(operationId, quantity),
    commitOpen: () => commitOpenTransaction(),
    probe: (operationId, productId = "syn-001") => probeRows(operationId, productId),
    writeSecret: (value) => writeSyntheticSecret(value),
    readSecret: () => readSyntheticSecret(),
    clearSecret: () => clearSyntheticSecret(),
    secretInWebView: (value) => webViewContainsSecret(value),
    pickCsv: () => pickAndCopyCsv(),
    copyCsvText: (input) => copyCsvText(input),
    readCopy: (path) => readPrivateCopy(path),
    cleanupCopy: (id) => cleanupCsvCopy(id),
    async signInDebug(email, password) {
      if (!supabase) {
        publish({ sessionStatus: "unavailable", notice: "The authentication service is not configured in this feasibility build." });
        return;
      }
      const result = await supabase.auth.signInWithPassword({ email, password });
      if (result.error || !result.data.session) {
        publish({ signedIn: false, sessionStatus: "unauthenticated", notice: "Synthetic sign-in failed." });
        return;
      }
      const profile = await supabase
        .from("profiles")
        .select("id, role, display_name, disabled_at")
        .eq("auth_user_id", result.data.session.user.id)
        .maybeSingle();
      if (hostedSessionDecision(profile.data) !== "ready") {
        await supabase.auth.signOut();
        await clearAuthSecrets();
        publish({ signedIn: false, sessionStatus: "unauthorized", notice: "Staff hosted refusal is unchanged. This proof is administrator-only." });
        return;
      }
      publish({
        signedIn: true,
        role: "admin",
        displayName: profile.data?.display_name ?? email,
        sessionStatus: "ready",
        notice: "Synthetic administrator session is stored in Keystore-backed storage.",
      });
    },
    async corruptStoredSession() {
      const storage = createSecureAuthStorage();
      await storage.setItem("corrupt", "not-a-session");
      if (supabase) {
        await supabase.auth.signOut();
      }
      publish({ signedIn: false, sessionStatus: "unauthenticated", notice: "The stored session is invalid." });
    },
    authConfigured: () => androidAuthConfigured(),
    webViewHasAuthMaterial() {
      if (typeof window === "undefined") return false;
      const stores = [window.localStorage, window.sessionStorage];
      for (const store of stores) {
        for (let index = 0; index < store.length; index += 1) {
          const key = store.key(index) ?? "";
          const value = store.getItem(key) ?? "";
          if (/access_token|refresh_token|sb-.*-auth-token/i.test(`${key} ${value}`)) return true;
        }
      }
      return /access_token|refresh_token/i.test(document.cookie);
    },
    pragmas: () => recordedPragmas(),
  };

  if (typeof window !== "undefined") {
    (window as Window & { __sylviaFeasibility?: AndroidFeasibilityApi & { ready: () => boolean; state: () => PreviewState } }).__sylviaFeasibility = {
      ...feasibility,
      ready: () => state.sessionStatus === "ready" || state.sessionStatus === "error" || state.sessionStatus === "unavailable" || state.sessionStatus === "unauthenticated" || state.sessionStatus === "unauthorized",
      state: () => state,
    };
  }

  const store: AndroidStore = {
    feasibility,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signIn(displayName, password) {
      if (androidAuthConfigured() && password) {
        void feasibility.signInDebug(displayName, password);
        return;
      }
      publish({ signedIn: true, displayName: displayName || "Synthetic administrator", sessionStatus: "ready", role: "admin" });
    },
    signOut() {
      void (async () => {
        if (supabase) await supabase.auth.signOut();
        await clearAuthSecrets();
        await clearSyntheticSecret();
        publish({
          signedIn: !androidAuthConfigured(),
          displayName: androidAuthConfigured() ? "" : "Synthetic administrator",
          sessionStatus: androidAuthConfigured() ? "unauthenticated" : "ready",
          notice: "Synthetic secrets were removed from Keystore-backed storage.",
        });
      })();
    },
    setRole(role) {
      publish({ role, displayName: role === "staff" ? "Synthetic staff" : "Synthetic administrator" });
      if (snapshot) publish({ products: toProducts(snapshot, role) });
    },
    changePassword() {
      publish({ notice: "Password changes are not part of this feasibility proof." });
    },
    disableEmployee: later,
    saveProduct: () => ({ ok: false, error: "This action is not part of the Android feasibility proof." }),
    approveProduct: later,
    postMovement: () => ({ ok: false, error: "This action is not part of the Android feasibility proof." }),
    countProduct: () => ({ ok: false, error: "This action is not part of the Android feasibility proof." }),
    reviewStocktake: later,
    clock: later,
    toggleBreak: later,
    correctShift: later,
    setClosing: later,
    finishClosing: later,
    reopenClosing: later,
    toggleRestock: later,
    completePosTask: later,
    setTracking: later,
  };

  void SYNTHETIC_SECRET_KEY;
  void closeAndroidDatabase;
  return store;
}

export function androidFeasibility(): AndroidFeasibilityApi | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { __sylviaFeasibility?: AndroidFeasibilityApi }).__sylviaFeasibility ?? null;
}
