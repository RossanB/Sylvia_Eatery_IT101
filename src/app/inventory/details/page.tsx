"use client";

import { Suspense } from "react";
import { ProductDetails } from "@/components/inventory-screens";

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading the product…</p>}>
      <ProductDetails />
    </Suspense>
  );
}
