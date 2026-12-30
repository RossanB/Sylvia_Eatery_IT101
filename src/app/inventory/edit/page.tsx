"use client";

import { Suspense } from "react";
import { ProductForm } from "@/components/inventory-screens";

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading the form…</p>}>
      <ProductForm mode="edit" />
    </Suspense>
  );
}
