"use client";

import { AdminAndroidHome } from "@/components/android-admin-screens";
import { StaffAndroidHome } from "@/components/android-staff-screens";
import { AndroidHome } from "@/components/android-feasibility";
import { Dashboard } from "@/components/operations-screens";
import { usePreview } from "@/components/preview-provider";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  const preview = usePreview();
  if (appMode() === "android") return <AndroidHome />;
  if (appMode() === "android-admin") {
    return preview.role === "staff" ? <StaffAndroidHome /> : <AdminAndroidHome />;
  }
  return <Dashboard />;
}
