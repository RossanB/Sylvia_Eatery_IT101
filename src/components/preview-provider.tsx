"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import { appMode } from "@/domain/app-mode";
import { createAndroidAdminStore } from "@/adapters/android-admin-store";
import { createAndroidStore } from "@/adapters/android-store";
import { createHostedStore } from "@/adapters/hosted-store";
import { createKioskStore } from "@/adapters/kiosk-store";
import { previewStore } from "@/adapters/mock";
import type { Repository } from "@/adapters/types";
import type { PreviewState } from "@/domain/types";

const mode = appMode();
const store: Repository =
  mode === "preview" ? previewStore : mode === "kiosk" ? createKioskStore() : mode === "android" ? createAndroidStore() : mode === "android-admin" ? createAndroidAdminStore() : createHostedStore(mode);

const PreviewContext = createContext(store);

export function PreviewProvider({ children }: { children: React.ReactNode }) {
  return <PreviewContext.Provider value={store}>{children}</PreviewContext.Provider>;
}

export function usePreview(): PreviewState & { store: Repository } {
  const current = useContext(PreviewContext);
  const state = useSyncExternalStore(current.subscribe, current.getState, current.getState);
  return { ...state, store: current };
}
