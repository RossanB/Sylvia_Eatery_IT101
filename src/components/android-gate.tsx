"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { operationalEnrollmentState } from "@/adapters/android-admin-store";
import { appMode } from "@/domain/app-mode";
import { AdminAndroidUnavailable } from "@/components/android-admin-screens";
import { AndroidUnavailable } from "@/components/android-feasibility";
import { usePreview } from "@/components/preview-provider";

const feasibilityAllowed = new Set(["/", "/dashboard", "/inventory", "/login", "/feasibility/csv", "/feasibility/proof", "/feasibility/auth"]);
const feasibilityAuthOpen = new Set(["/login", "/feasibility/auth"]);
const adminAllowed = new Set([
  "/", "/dashboard", "/inventory", "/inventory/new", "/inventory/edit", "/inventory/details",
  "/login", "/enroll", "/actions", "/more", "/price-check",
  "/stock/receive", "/stock/remove", "/stocktakes", "/stock/expiry",
  "/devices", "/settings", "/sync",
  "/attendance", "/attendance/history",
]);
const staffAllowed = new Set([
  "/", "/dashboard", "/inventory", "/inventory/details",
  "/login", "/enroll", "/more", "/price-check",
  "/stock/receive", "/stock/remove", "/stocktakes",
  "/attendance", "/attendance/history",
]);
const adminAuthOpen = new Set(["/login"]);

function normalize(path: string) {
  let next = path;
  if (next.endsWith("/index.html")) next = next.slice(0, -"/index.html".length) || "/";
  if (next.length > 1 && next.endsWith("/")) next = next.slice(0, -1);
  return next || "/";
}

export function AndroidGate({ children }: { children: React.ReactNode }) {
  const pathname = normalize(usePathname() || "/");
  const preview = usePreview();
  const router = useRouter();
  const mode = appMode();
  const [enrollment, setEnrollment] = useState<"needed" | "pending" | "ready" | "blocked" | "unknown">("unknown");
  const needsAuth =
    (mode === "android" || mode === "android-admin") &&
    (preview.sessionStatus === "unauthenticated" || preview.sessionStatus === "unavailable" || preview.sessionStatus === "unauthorized");

  useEffect(() => {
    if (mode !== "android-admin" || preview.sessionStatus !== "ready") return;
    void operationalEnrollmentState().then(setEnrollment).catch(() => setEnrollment("blocked"));
  }, [mode, preview.sessionStatus, preview.notice, pathname]);

  useEffect(() => {
    if (!needsAuth) return;
    if (mode === "android" && !feasibilityAuthOpen.has(pathname)) router.replace("/feasibility/auth");
    if (mode === "android-admin" && !adminAuthOpen.has(pathname)) router.replace("/login");
  }, [needsAuth, pathname, router, mode]);

  useEffect(() => {
    if (mode !== "android-admin" || preview.sessionStatus !== "ready") return;
    if (enrollment === "needed" && pathname !== "/enroll") router.replace("/enroll");
    if (enrollment === "pending" && pathname !== "/enroll") router.replace("/enroll");
  }, [enrollment, mode, pathname, preview.sessionStatus, router]);

  if (mode === "android") {
    if (feasibilityAllowed.has(pathname)) return children;
    return <AndroidUnavailable title="Not in this proof" />;
  }
  if (mode === "android-admin") {
    const allowed = preview.role === "staff" ? staffAllowed : adminAllowed;
    if (allowed.has(pathname)) return children;
    return <AdminAndroidUnavailable title="Not on this phone" />;
  }
  return children;
}
