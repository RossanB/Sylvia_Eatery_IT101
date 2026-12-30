"use client";

import { Suspense } from "react";
import { PriceCheck } from "@/components/inventory-screens";

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading price check…</p>}>
      <PriceCheck />
    </Suspense>
  );
}
