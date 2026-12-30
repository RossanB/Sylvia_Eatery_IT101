"use client";

import { Suspense } from "react";
import { ImportReview } from "@/components/operations-screens";

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading the import…</p>}>
      <ImportReview />
    </Suspense>
  );
}
