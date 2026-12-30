"use client";

import { App } from "@capacitor/app";
import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { useEffect } from "react";
import { isNativeAndroidMode } from "@/domain/app-mode";

async function applyLightSystemBars() {
  if (!isNativeAndroidMode() || !Capacitor.isNativePlatform()) return;
  await SystemBars.setStyle({ style: SystemBarsStyle.Light });
  await SystemBars.show();
}

export function AndroidSystemBars() {
  useEffect(() => {
    if (!isNativeAndroidMode() || !Capacitor.isNativePlatform()) return;
    document.documentElement.classList.add("sylvia-android");
    void applyLightSystemBars();
    const resume = App.addListener("appStateChange", ({ isActive }) => {
      if (isActive) void applyLightSystemBars();
    });
    const onVisible = () => {
      if (document.visibilityState === "visible") void applyLightSystemBars();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("orientationchange", onVisible);
    return () => {
      void resume.then((listener) => listener.remove());
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("orientationchange", onVisible);
    };
  }, []);
  return null;
}
