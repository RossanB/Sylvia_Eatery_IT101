"use client";

import { AndroidCsv } from "@/components/android-feasibility";
import { AndroidUnavailable } from "@/components/android-feasibility";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  if (appMode() !== "android") return <AndroidUnavailable title="CSV proof" />;
  return <AndroidCsv />;
}
