"use client";

import { AdminAndroidEnroll } from "@/components/android-admin-screens";
import { StaffAndroidEnroll } from "@/components/android-staff-screens";
import { usePreview } from "@/components/preview-provider";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  const preview = usePreview();
  if (appMode() !== "android-admin") return <p className="p-6 text-sm">Enrollment is available on this shop phone.</p>;
  return preview.role === "staff" ? <StaffAndroidEnroll /> : <AdminAndroidEnroll />;
}
