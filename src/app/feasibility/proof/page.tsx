"use client";

import { AndroidProof, AndroidUnavailable } from "@/components/android-feasibility";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  if (appMode() !== "android") return <AndroidUnavailable title="Pending operation" />;
  return <AndroidProof />;
}
