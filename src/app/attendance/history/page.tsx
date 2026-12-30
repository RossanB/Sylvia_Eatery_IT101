"use client";

import { AdminAndroidAttendance } from "@/components/android-admin-screens";
import { StaffAndroidAttendance } from "@/components/android-staff-screens";
import { AttendanceHistory } from "@/components/operations-screens";
import { usePreview } from "@/components/preview-provider";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  const preview = usePreview();
  if (appMode() === "android-admin" && preview.role === "staff") return <StaffAndroidAttendance history />;
  if (appMode() === "android-admin") return <AdminAndroidAttendance history />;
  return <AttendanceHistory />;
}
