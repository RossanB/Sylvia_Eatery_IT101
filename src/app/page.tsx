"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { ShopOpening } from "@/components/shop-opening";
import { BrandMark } from "@/components/brand-mark";
import { appMode } from "@/domain/app-mode";

export default function Home() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/dashboard");
  }, [router]);
  if (appMode() === "android-admin") return <main><ShopOpening message="Opening the shop screens…" /></main>;
  const android = appMode() === "android";
  return (
    <main className={`grid min-h-screen place-items-center px-6 ${android ? "bg-cream" : ""}`}>
      <div className="grid max-w-sm justify-items-center gap-3 text-center">
        {android ? <BrandMark className="h-24 w-24" /> : null}
        <p className="font-display text-2xl text-espresso">Sylvia&apos;s Eatery</p>
        <p className="text-sm text-ink">Opening the shop screens…</p>
      </div>
    </main>
  );
}