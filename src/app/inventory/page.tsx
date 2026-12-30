"use client";

import { Suspense } from "react";
import { AndroidInventory } from "@/components/android-feasibility";
import { InventoryList } from "@/components/inventory-screens";
import { appMode } from "@/domain/app-mode";

export default function Page() {
  if (appMode() === "android") return <AndroidInventory />;
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading the shelf…</p>}>
      <InventoryList />
    </Suspense>
  );
}
