"use client";

import { AdminAndroidActions } from "@/components/android-admin-screens";
import { usePreview } from "@/components/preview-provider";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  const preview = usePreview();
  if (appMode() !== "android-admin") return <p className="p-6 text-sm">Stock actions stay on the shop screens.</p>;
  if (preview.role === "staff") return <p className="p-6 text-sm">Use More for receive, damage, spoilage, and counts.</p>;
  return <AdminAndroidActions />;
}
