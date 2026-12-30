"use client";

import { Suspense } from "react";
import { Closing } from "@/components/operations-screens";

export default function Page() {
  return (
    <Suspense fallback={<p className="p-6 text-sm">Loading the checklist…</p>}>
      <Closing />
    </Suspense>
  );
}
