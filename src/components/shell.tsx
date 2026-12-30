"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  ClipboardCheck,
  Clock3,
  Home,
  Package,
  Settings,
  Smartphone,
  Tag,
  Users,
  Warehouse,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { chromeKeyboardLikelyVisible, keepTopClear, restoreShellScroll, scrollFocusedControlIntoView, subscribeAndroidKeyboard, syncVisualViewportPan } from "@/components/android-keyboard";
import { isNativeAndroidMode } from "@/domain/app-mode";
import { usePreview } from "@/components/preview-provider";
import { cn } from "@/components/ui";
import type { Role } from "@/domain/types";

const groups = [
  { id: "overview", label: "Overview", items: [{ href: "/dashboard", label: "Home", icon: Home, staff: true }] },
  {
    id: "inventory",
    label: "Inventory",
    items: [
      { href: "/inventory", label: "Inventory", icon: Package, staff: true },
      { href: "/price-check", label: "Price check", icon: Tag, staff: true },
      { href: "/stock/receive", label: "Receive", icon: Warehouse, staff: true },
      { href: "/stock/remove", label: "Remove", icon: Warehouse, staff: true },
      { href: "/stocktakes", label: "Count", icon: ClipboardCheck, staff: true },
      { href: "/stock/expiry", label: "Expiry", icon: Package, staff: true },
    ],
  },
  {
    id: "workforce",
    label: "Workforce",
    items: [
      { href: "/attendance", label: "Attendance", icon: Clock3, staff: true },
      { href: "/attendance/history", label: "History", icon: Clock3, staff: true },
      { href: "/employees", label: "Employees", icon: Users, staff: false },
    ],
  },
  {
    id: "operations",
    label: "Operations",
    items: [
      { href: "/imports", label: "Imports", icon: ClipboardCheck, staff: false },
      { href: "/imports/review", label: "Import review", icon: ClipboardCheck, staff: false },
      { href: "/pos-updates", label: "POS tasks", icon: Tag, staff: false },
      { href: "/restock", label: "Restock", icon: Warehouse, staff: false },
      { href: "/closing", label: "Closing", icon: ClipboardCheck, staff: false },
      { href: "/reports", label: "Reports", icon: ClipboardCheck, staff: false },
    ],
  },
  {
    id: "system",
    label: "System",
    items: [
      { href: "/devices", label: "Devices", icon: Smartphone, staff: false },
      { href: "/settings", label: "Settings", icon: Settings, staff: false },
      { href: "/sync", label: "Sync", icon: Settings, staff: false },
    ],
  },
];

function routePath(value: string) {
  let next = value;
  if (next.endsWith("/index.html")) next = next.slice(0, -"/index.html".length) || "/";
  return next.length > 1 && next.endsWith("/") ? next.slice(0, -1) : next;
}

function isCurrent(pathname: string, href: string) {
  return routePath(pathname) === routePath(href);
}

function phoneTab(pathname: string, role: Role) {
  const path = routePath(pathname);
  const section = path.split("/")[1];
  if (section === "inventory") return "/inventory";
  if (section === "stock" || section === "stocktakes") return role === "staff" ? "/more" : "/actions";
  if (section === "attendance") return role === "staff" ? "/attendance" : "/more";
  if (["settings", "sync", "devices", "management", "conflicts"].includes(section)) return "/more";
  return path;
}

function allowed(role: Role) {
  return groups
    .map((group) => ({ ...group, items: group.items.filter((item) => role === "admin" || item.staff) }))
    .filter((group) => group.items.length > 0);
}

export function AppFrame({ children }: { children: React.ReactNode }) {
  const preview = usePreview();
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePath, setMorePath] = useState(pathname);
  const [profileOpen, setProfileOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  const nav = preview.mode === "android-admin"
    ? preview.role === "staff"
      ? [
          { id: "overview", label: "Overview", items: [{ href: "/dashboard", label: "Home", icon: Home, staff: true }] },
          { id: "inventory", label: "Inventory", items: [
            { href: "/inventory", label: "Products", icon: Package, staff: true },
            { href: "/price-check", label: "Price", icon: Tag, staff: true },
            { href: "/attendance", label: "Attendance", icon: Clock3, staff: true },
          ] },
          { id: "system", label: "More", items: [
            { href: "/more", label: "More", icon: Settings, staff: true },
          ] },
        ]
      : [
        { id: "overview", label: "Overview", items: [{ href: "/dashboard", label: "Home", icon: Home, staff: true }] },
        { id: "inventory", label: "Inventory", items: [
          { href: "/inventory", label: "Products", icon: Package, staff: true },
          { href: "/actions", label: "Stock", icon: Warehouse, staff: true },
          { href: "/price-check", label: "Price", icon: Tag, staff: true },
        ] },
        { id: "system", label: "More", items: [
          { href: "/devices", label: "Devices", icon: Smartphone, staff: false },
          { href: "/sync", label: "Sync", icon: Settings, staff: false },
          { href: "/settings", label: "Settings", icon: Settings, staff: false },
        ] },
      ]
    : allowed(preview.role);
  const current = nav.flatMap((group) => group.items).find((item) => isCurrent(pathname, item.href));
  if (pathname !== morePath) {
    setMorePath(pathname);
    setMoreOpen(false);
    setProfileOpen(false);
  }

  useEffect(() => {
    preview.store.clearTransientNotice?.();
  }, [pathname, preview.store]);

  useEffect(() => {
    if (!moreOpen) return;
    const node = moreRef.current?.querySelector<HTMLElement>("a, button");
    node?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
      if (event.key !== "Tab" || !moreRef.current) return;
      const items = [...moreRef.current.querySelectorAll<HTMLElement>("a, button")];
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  useEffect(() => {
    if (!profileOpen) return;
    const node = profileRef.current?.querySelector<HTMLElement>("select, button");
    node?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProfileOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profileOpen]);

  useEffect(() => {
    if (!isNativeAndroidMode(preview.mode)) return;
    const update = (open: boolean) => {
      syncVisualViewportPan();
      if (!open) {
        restoreShellScroll();
        return;
      }
      window.setTimeout(() => {
        scrollFocusedControlIntoView();
        keepTopClear();
      }, 50);
      window.setTimeout(() => {
        scrollFocusedControlIntoView();
        keepTopClear();
      }, 250);
    };
    const stop = subscribeAndroidKeyboard((open) => {
      setKeyboardOpen(open);
      update(open);
    }, chromeKeyboardLikelyVisible);
    update(chromeKeyboardLikelyVisible());
    return stop;
  }, [preview.mode, pathname]);

  const hideMobileNav = isNativeAndroidMode(preview.mode) && keyboardOpen;
  const hideAndroidChrome = preview.mode === "android-admin" && keyboardOpen;

  return (
    <>
      <div className={cn(isNativeAndroidMode(preview.mode) && "sylvia-android-frame", preview.mode === "android-admin" && "eatery")}>
      <div className={cn("min-h-screen w-full max-w-full pt-[var(--sylvia-safe-top)] pr-[var(--sylvia-safe-right)] pl-[var(--sylvia-safe-left)] md:grid md:grid-cols-[4.5rem_1fr] lg:grid-cols-[240px_1fr]", isNativeAndroidMode(preview.mode) && "sylvia-android-shell pt-0 pr-0 pl-0")}>
        <aside className="hidden border-r border-line bg-espresso text-cream md:block">
          <div className="sticky top-0 flex h-screen flex-col gap-3 overflow-y-auto p-2 lg:p-4">
            <p className="hidden px-2 font-display text-2xl lg:block">Sylvia&apos;s Eatery</p>
            {nav.map((group) => (
              <nav key={group.id} aria-label={group.label} className="grid gap-1">
                <p className="hidden px-2 text-[11px] font-semibold tracking-wide text-cream/60 uppercase lg:block">{group.label}</p>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = isCurrent(pathname, item.href);
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      aria-label={item.label}
                      aria-current={active ? "page" : undefined}
                      className={cn("flex min-h-11 items-center gap-2 rounded-2xl px-2 text-sm font-semibold", active ? "bg-terracotta text-cream" : "text-cream/80 hover:bg-white/10")}
                    >
                      <Icon aria-hidden="true" size={18} />
                      <span className="hidden lg:inline">{item.label}</span>
                    </Link>
                  );
                })}
              </nav>
            ))}
          </div>
        </aside>
        <div className="min-w-0 max-w-full">
          {hideAndroidChrome ? null : (preview.mode === "android" || preview.mode === "android-admin" ? (
            <header className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                {preview.mode === "android-admin" ? <p className="shop-logo"><span className="sr-only">Sylvia&apos;s Eatery</span></p> : <p className="font-display text-xl leading-none">Sylvia&apos;s</p>}
                {preview.mode === "android" ? <span className="rounded-full bg-honey/50 px-2 py-1 text-[11px] font-semibold">Feasibility</span> : null}
              </div>
              {preview.mode === "android" ? (
              <button
                type="button"
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full border border-line bg-paper px-3 text-sm font-semibold"
                aria-expanded={profileOpen}
                aria-controls="android-profile-menu"
                aria-label="Account and presentation"
                onClick={() => setProfileOpen((open) => !open)}
              >
                Account
              </button>
              ) : (
                <span className="rounded-full bg-blush px-2 py-1 text-[11px] font-semibold text-ink">{preview.role === "staff" ? "Employee" : "Admin"}</span>
              )}
            </header>
          ) : (
            <header className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
              <p className="font-display text-xl leading-none">Sylvia&apos;s</p>
              <span className="rounded-full bg-honey/50 px-2 py-1 text-[11px] font-semibold">{preview.mode === "preview" ? "Preview" : preview.mode === "kiosk" ? "Kiosk" : preview.mode === "local" ? "Local database" : "Hosted"}</span>
              <p className="hidden min-w-0 truncate text-sm font-semibold sm:block">{current?.label ?? "Shop"}</p>
              <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
                {preview.mode === "preview" ? (
                  <select
                    className="min-h-11 w-[7.75rem] max-w-full rounded-full border border-line bg-paper px-2 text-xs sm:w-36 sm:text-sm"
                    aria-label="Development preview role"
                    value={preview.role}
                    onChange={(event) => preview.store.setRole(event.target.value as Role)}
                  >
                    <option value="admin">Admin preview</option>
                    <option value="staff">Staff preview</option>
                  </select>
                ) : null}
                {preview.mode === "kiosk" && preview.signedIn && preview.sessionStatus !== "locked" ? (
                  <button className="min-h-11 rounded-full px-2 text-sm font-semibold" type="button" onClick={() => preview.store.syncNow?.()}>Sync now</button>
                ) : null}
                {preview.mode === "kiosk" && preview.signedIn && preview.sessionStatus !== "locked" ? (
                  <button className="min-h-11 rounded-full px-2 text-sm font-semibold" type="button" onClick={() => preview.store.lockSession?.()}>Lock</button>
                ) : null}
                {preview.mode === "kiosk" && preview.sessionStatus === "locked" ? (
                  <form className="flex min-w-0 max-w-full flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); const field = event.currentTarget.elements.namedItem("unlock"); preview.store.unlockSession?.(field instanceof HTMLInputElement ? field.value : ""); }}>
                    <input name="unlock" type="password" aria-label="Unlock password" className="min-h-11 max-w-full rounded-full border border-line bg-paper px-3 text-sm" />
                    <button className="min-h-11 rounded-full px-2 text-sm font-semibold" type="submit">Unlock</button>
                  </form>
                ) : null}
                {preview.signedIn ? (
                  <button className="min-h-11 max-w-full rounded-full px-2 text-sm font-semibold" type="button" onClick={() => preview.store.signOut()}>
                    Sign out {preview.displayName}
                  </button>
                ) : (
                  <Link href="/login" className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap px-1 text-sm font-semibold">Sign in</Link>
                )}
              </div>
            </header>
          ))}
          {hideAndroidChrome ? null : (
          <p className="px-3 py-1 text-xs text-ink break-words">
            {preview.mode === "preview"
              ? "This preview does not authenticate and does not save."
              : preview.mode === "android"
                ? preview.notice ?? "Sylvia Feasibility keeps synthetic records on this device. Changes are saved locally and have not been synchronized."
              : preview.mode === "android-admin"
                ? (preview.sessionStatus === "loading"
                  ? "Loading shop records"
                  : preview.notice && /offline|password change|not allowed|reconnect|approval|waiting for|Synchronization|sequence|needs attention|conflict/i.test(preview.notice)
                  ? preview.notice
                  : preview.adminStatusLine ?? preview.syncBanner ?? "Loading shop records")
              : preview.mode === "kiosk"
                ? preview.sessionStatus === "locked"
                  ? "This session is locked."
                  : preview.syncBanner ?? "Saved on this computer. Events are waiting to sync."
              : preview.sessionStatus === "loading"
                ? "Checking the session."
                : preview.sessionStatus === "unauthorized"
                  ? preview.notice ?? "This account cannot use the hosted app."
                  : preview.sessionStatus === "unavailable" || preview.sessionStatus === "error"
                    ? preview.notice ?? "The database is unavailable."
                    : "Signed-in changes go to the database. Stock and the clock stay at the kiosk."}
          </p>
          )}
          <main className={cn("max-w-full px-3 py-4 md:pb-8", hideMobileNav ? "pb-6" : "pb-[calc(var(--sylvia-nav-height)+var(--sylvia-safe-bottom)+2rem)]")}>{children}</main>
        </div>
      </div>
      </div>
      {profileOpen && preview.mode === "android" ? (
        <div className="fixed inset-0 z-40 bg-espresso/40" role="presentation" onClick={() => setProfileOpen(false)}>
          <div
            ref={profileRef}
            id="android-profile-menu"
            role="dialog"
            aria-modal="true"
            aria-label="Account and presentation"
            className="absolute top-[calc(var(--sylvia-safe-top)+0.75rem)] right-[calc(var(--sylvia-safe-right)+0.75rem)] left-[calc(var(--sylvia-safe-left)+0.75rem)] grid max-h-[min(70vh,32rem)] gap-3 overflow-y-auto rounded-[22px] bg-cream p-4"
            onClick={(event) => event.stopPropagation()}
          >
            <p className="text-xs font-semibold tracking-wide text-terracotta uppercase">Development only</p>
            <p className="break-words text-sm font-semibold">{preview.displayName || (preview.role === "staff" ? "Synthetic staff" : "Synthetic administrator")}</p>
            <label className="grid gap-2 text-sm font-semibold">
              Synthetic presentation
              <select
                className="min-h-11 w-full max-w-full rounded-2xl border border-line bg-paper px-3 text-sm"
                aria-label="Development preview role"
                value={preview.role}
                onChange={(event) => preview.store.setRole(event.target.value as Role)}
              >
                <option value="admin">Synthetic administrator</option>
                <option value="staff">Synthetic staff</option>
              </select>
            </label>
            <p className="text-sm text-ink">This role switch is labeled synthetic. It is not production role enforcement.</p>
            {preview.signedIn ? (
              <button
                className="min-h-11 rounded-full bg-paper px-4 text-sm font-semibold ring-1 ring-line"
                type="button"
                onClick={() => {
                  setProfileOpen(false);
                  preview.store.signOut();
                }}
              >
                Sign out
              </button>
            ) : null}
            <button type="button" className="min-h-11 min-w-11 font-semibold" onClick={() => setProfileOpen(false)}>Close</button>
          </div>
        </div>
      ) : null}
      <nav
        className={cn(
          preview.mode === "android-admin" && "eatery-tabs",
          "fixed right-[var(--sylvia-safe-right)] bottom-0 left-[var(--sylvia-safe-left)] z-20 grid w-auto max-w-full grid-cols-5 border-t border-line bg-paper pb-[var(--sylvia-safe-bottom)] md:hidden",
          hideMobileNav && "hidden",
        )}
        aria-label="Mobile"
        hidden={hideMobileNav}
      >
        {preview.mode === "android"
          ? [
              { href: "/dashboard", label: "Home", icon: Home },
              { href: "/inventory", label: "Inventory", icon: Package },
              { href: "/feasibility/proof", label: "Pending", icon: ClipboardCheck },
              { href: "/feasibility/csv", label: "CSV", icon: Warehouse },
              { href: "/feasibility/auth", label: "Auth", icon: Settings },
            ].map((item: { href: string; label: string; icon: LucideIcon }) => {
              const Icon = item.icon;
              return (
                <Link key={item.label} href={item.href} className={cn("grid min-h-16 min-w-0 place-items-center px-0.5 text-center text-[10px] leading-tight font-semibold tracking-tight", isCurrent(pathname, item.href) && "text-terracotta")}>
                  <Icon aria-hidden="true" size={18} />
                  <span className="max-w-full overflow-hidden break-words">{item.label}</span>
                </Link>
              );
            })
          : preview.mode === "android-admin"
          ? (preview.role === "staff"
            ? [
                { href: "/dashboard", label: "Home", icon: Home },
                { href: "/inventory", label: "Products", icon: Package },
                { href: "/price-check", label: "Price", icon: Tag },
                { href: "/attendance", label: "Attendance", icon: Clock3 },
                { href: "/more", label: "More", icon: Settings },
              ]
            : [
              { href: "/dashboard", label: "Home", icon: Home },
              { href: "/inventory", label: "Products", icon: Package },
              { href: "/actions", label: "Stock", icon: Warehouse },
              { href: "/price-check", label: "Price", icon: Tag },
              { href: "/more", label: "More", icon: Settings },
            ]).map((item: { href: string; label: string; icon: LucideIcon }) => {
              const Icon = item.icon;
              const active = phoneTab(pathname, preview.role) === item.href;
              return (
                <Link key={item.label} href={item.href} aria-current={active ? "page" : undefined} className={cn("grid min-h-16 min-w-0 place-items-center px-0.5 text-center text-[10px] leading-tight font-semibold tracking-tight", active && "text-terracotta")}>
                  <Icon aria-hidden="true" size={18} />
                  <span className="max-w-full overflow-hidden break-words">{item.label}</span>
                </Link>
              );
            })
          : (preview.role === "staff"
          ? [
              { href: "/dashboard", label: "Home", icon: Home },
              { href: "/inventory", label: "Inventory", icon: Package },
              { href: "/price-check", label: "Price", icon: Tag },
              { href: "/stock/receive", label: "Stock", icon: Warehouse },
              { href: "/attendance", label: "Attendance", icon: Clock3 },
            ]
          : [
              { href: "/dashboard", label: "Home", icon: Home },
              { href: "/inventory", label: "Inventory", icon: Package },
              { href: "/price-check", label: "Price", icon: Tag },
              { href: "/attendance", label: "Attendance", icon: Clock3 },
            ]
        ).map((item: { href: string; label: string; icon: LucideIcon }) => {
          const Icon = item.icon;
          return (
            <Link key={item.label} href={item.href} className={cn("grid min-h-16 min-w-0 place-items-center px-0.5 text-center text-[11px] leading-tight font-semibold", isCurrent(pathname, item.href) && "text-terracotta")}>
              <Icon aria-hidden="true" size={18} />
              <span className="max-w-full break-words">{item.label}</span>
            </Link>
          );
        })}
        {preview.mode !== "android" && preview.mode !== "android-admin" && preview.role === "admin" ? (
          <button type="button" className="grid min-h-16 place-items-center text-[11px] font-semibold" onClick={() => setMoreOpen(true)}>
            More
          </button>
        ) : null}
      </nav>
      {moreOpen && preview.role === "admin" ? (
        <div className="fixed inset-0 z-30 bg-espresso/40 md:hidden" role="presentation" onClick={() => setMoreOpen(false)}>
          <div
            ref={moreRef}
            role="dialog"
            aria-modal="true"
            aria-label="More sections"
            className="absolute inset-x-0 bottom-0 max-h-[70vh] overflow-y-auto rounded-t-[28px] bg-cream p-4"
            onClick={(event) => event.stopPropagation()}
          >
            {nav.filter((group) => group.id !== "overview").map((group) => (
              <div key={group.id} className="mb-3">
                <p className="text-xs font-semibold tracking-wide text-terracotta uppercase">{group.label}</p>
                {group.items.map((item) => (
                  <Link key={item.href} href={item.href} className="flex min-h-11 items-center rounded-2xl px-2 font-semibold">
                    {item.label}
                  </Link>
                ))}
              </div>
            ))}
            <button type="button" className="min-h-11 font-semibold" onClick={() => setMoreOpen(false)}>Close</button>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function AdminOnly({ children }: { children: React.ReactNode }) {
  const { role } = usePreview();
  if (role !== "admin") {
    return (
      <section className="rounded-[22px] bg-paper p-5 ring-1 ring-line">
        <h1 className="font-display text-3xl">You need an admin to do that.</h1>
        <p className="mt-2 text-sm text-ink">Switch the development preview role if you are reviewing the admin screens.</p>
      </section>
    );
  }
  return children;
}

export function useLoadState(forced?: string | null) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">(forced === "error" ? "error" : "loading");
  useEffect(() => {
    if (forced === "error") return;
    const timer = window.setTimeout(() => setStatus("ready"), 120);
    return () => window.clearTimeout(timer);
  }, [forced]);
  return {
    status,
    retry() {
      setStatus("loading");
      window.setTimeout(() => setStatus(forced === "error" ? "error" : "ready"), 120);
    },
  };
}
