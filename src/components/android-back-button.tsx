"use client";

import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useEffect } from "react";
import { dismissKeyboard } from "@/components/android-keyboard";
import { isNativeAndroidMode } from "@/domain/app-mode";

export function AndroidBackButton() {
  useEffect(() => {
    if (!isNativeAndroidMode() || !Capacitor.isNativePlatform()) return;
    const handle = App.addListener("backButton", ({ canGoBack }) => {
      if (dismissKeyboard()) return;
      if (canGoBack) window.history.back();
      else void App.exitApp();
    });
    return () => {
      void handle.then((listener) => listener.remove());
    };
  }, []);
  return null;
}
