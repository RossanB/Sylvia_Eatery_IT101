"use client";

import { AndroidAuth, AndroidUnavailable } from "@/components/android-feasibility";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  if (appMode() !== "android") return <AndroidUnavailable title="Debug authentication" />;
  return <AndroidAuth />;
}
