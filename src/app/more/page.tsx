"use client";

import { AdminAndroidMore } from "@/components/android-admin-screens";
import { StaffAndroidMore } from "@/components/android-staff-screens";
import { usePreview } from "@/components/preview-provider";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  const preview = usePreview();
  if (appMode() !== "android-admin") return <p className="p-6 text-sm">More tools stay on the shop screens.</p>;
  return preview.role === "staff" ? <StaffAndroidMore /> : <AdminAndroidMore />;
}
