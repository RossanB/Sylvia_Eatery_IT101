"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChevronRight, Clock3, LogOut, Plus, RefreshCw, Settings, Smartphone } from "lucide-react";
import { enrollOperationalPhone, operationalEnrollmentState } from "@/adapters/android-admin-store";
import { AttendanceShiftList } from "@/components/attendance-shift-list";
import { ProductPhoto } from "@/components/product-photo";
import { usePreview } from "@/components/preview-provider";
import { ShopActions } from "@/components/shop-actions";
import { AppFrame } from "@/components/shell";
import { Button, Field, PageIntro, StatusBlock, controlClass } from "@/components/ui";
import { formatPeso } from "@/domain/format";
import { manilaDayPart, adminGreeting, formatStockCount, stockAttentionClass } from "@/domain/android-admin-ui";
import { groupAttendanceShifts } from "@/domain/attendance";
import { ShopOpening } from "@/components/shop-opening";
import type { Product } from "@/domain/types";

function manilaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
}

function manilaDateLabel() {
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date());
}

function movementLabel(type: string) {
  const labels: Record<string, string> = {
    receipt: "Added",
    opening: "Opening count",
    count: "Counted",
    damage: "Damage",
    spoilage: "Spoilage",
    supplier_return: "Supplier return",
    manual_removal: "Removed",
    reversal: "Reversal",
  };
  return labels[type] ?? type.split("_").join(" ");
}

function attentionItems(products: Product[], today: string) {
  const live = products.filter((product) => product.status !== "archived");
  return [
    ...live.filter((product) => product.trackingEnabled && product.onHand === 0).map((product) => ({ product, detail: "Out of stock" })),
    ...live.filter((product) => product.trackingEnabled && product.onHand !== null && product.restockTarget !== null && product.onHand <= product.restockTarget && product.onHand !== 0).map((product) => ({ product, detail: `Running low · ${formatStockCount(product.onHand ?? 0, product.baseUnit)}` })),
    ...live.filter((product) => product.batches.some((batch) => batch.expiryOn && batch.expiryOn <= today && batch.quantityBase > 0)).map((product) => ({ product, detail: "Expiring batch" })),
    ...live.filter((product) => product.trackingEnabled && product.onHand === null).map((product) => ({ product, detail: "Not counted" })),
  ].filter((item, index, rows) => rows.findIndex((row) => row.product.id === item.product.id) === index);
}

export function AdminAndroidHome() {
  const preview = usePreview();
  const today = manilaToday();
  const liveProducts = preview.products.filter((product) => product.status !== "archived");
  const attentionAll = attentionItems(preview.products, today);
  const attention = attentionAll.slice(0, 4);
  const recent = preview.movements
    .map((movement) => preview.products.find((product) => product.id === movement.productId))
    .filter((product): product is Product => Boolean(product))
    .filter((product, index, rows) => rows.findIndex((row) => row.id === product.id) === index)
    .slice(0, 4);
  const pending = preview.pendingEvents?.length ?? 0;
  const conflicts = preview.conflicts ?? [];
  const offline = /offline/i.test(`${preview.syncBanner ?? ""} ${preview.notice ?? ""}`);
  const counted = liveProducts.filter((product) => product.trackingEnabled && product.onHand !== null).length;
  const uncounted = liveProducts.filter((product) => product.trackingEnabled && product.onHand === null).length;
  const awaiting = groupAttendanceShifts(preview.attendance.events, preview.attendance.shifts).filter((shift) => shift.status === "awaiting");
  if (preview.sessionStatus === "loading") {
    return (
      <AppFrame>
        <ShopOpening message="Opening the shop…" />
      </AppFrame>
    );
  }
  if (preview.sessionStatus !== "ready") {
    return (
      <div className="sylvia-android-frame">
      <main className="sylvia-android-shell mx-auto grid min-h-screen w-full max-w-md content-center gap-4 px-4 pt-3 pr-[var(--sylvia-safe-right)] pb-[var(--sylvia-safe-bottom)] pl-[var(--sylvia-safe-left)]">
        <PageIntro eyebrow="Sylvia's Eatery" title="Sign in required" text={preview.notice ?? "Sign in with the administrator account."} />
        <Link href="/login" className="inline-flex min-h-11 items-center justify-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Sign in</Link>
      </main>
      </div>
    );
  }
  const dayPart = manilaDayPart();
  return (
    <AppFrame>
      <header data-period={dayPart} className="shop-greeting mb-3">
        <p className="text-sm text-ink">{manilaDateLabel()}</p>
        <h1 className="mt-1 font-display text-[1.9rem] leading-tight font-semibold tracking-tight text-espresso">{adminGreeting(preview.displayName || "", dayPart)}</h1>
      </header>
      {offline || pending > 0 || conflicts.length > 0 ? (
        <p className="mb-4 rounded-2xl bg-blush px-3 py-2 text-sm text-espresso">
          {offline ? "This phone is offline. " : ""}
          {pending > 0 ? `${pending} ${pending === 1 ? "change is" : "changes are"} waiting to sync. ` : ""}
          {conflicts.length > 0 ? "A stock conflict needs a decision." : ""}
        </p>
      ) : null}
      <section className="shop-summary mb-3 grid grid-cols-3 gap-2">
        <div className="rounded-2xl bg-paper px-2 py-3 text-center">
          <p className="font-display text-2xl text-espresso">{liveProducts.length}</p>
          <p className="text-[11px] font-semibold text-ink">Products</p>
        </div>
        <div className="rounded-2xl bg-paper px-2 py-3 text-center">
          <p className="font-display text-2xl text-espresso">{counted}</p>
          <p className="text-[11px] font-semibold text-ink">Counted</p>
        </div>
        <div className={`rounded-2xl px-2 py-3 text-center ${attentionAll.length > 0 ? "bg-terracotta text-cream" : "bg-paper"}`}>
          <p className="font-display text-2xl">{attentionAll.length}</p>
          <p className="text-[11px] font-semibold">Need care</p>
        </div>
      </section>
      {uncounted > 0 ? <p className="mb-3 text-sm text-ink">{uncounted} {uncounted === 1 ? "product is" : "products are"} not counted yet.</p> : null}
      {awaiting.length > 0 ? (
        <Link href="/attendance" className="shop-attendance mb-4 flex min-h-14 items-center justify-between rounded-[20px] bg-honey/35 px-3 py-2">
          <span>
            <span className="block font-semibold">Attendance to confirm</span>
            <span className="block text-sm text-ink">{awaiting.length} completed {awaiting.length === 1 ? "shift" : "shifts"}</span>
          </span>
          <ChevronRight aria-hidden="true" className="shrink-0 text-terracotta" size={20} />
        </Link>
      ) : null}
      <ShopActions />
      <StockAttention attention={attention} />
      <section className="pb-2">
        <h2 className="mb-2 font-display text-xl">Recently updated</h2>
        {recent.length === 0 ? <p className="text-sm text-ink">No stock notes yet.</p> : (
          <ul className="grid gap-2">
            {recent.map((product) => {
              const movement = preview.movements.find((item) => item.productId === product.id);
              return (
                <li key={product.id}>
                  <Link href={`/inventory/details?id=${product.id}`} className="flex min-h-14 items-center gap-3 py-1">
                    <ProductPhoto name={product.name} category={product.category} photoUri={product.photoUri} photoRemoved={product.photoRemoved} size="row" />
                    <span className="min-w-0">
                      <span className="block font-semibold break-words">{product.name}</span>
                      <span className="block text-sm text-ink">{movement ? `${movementLabel(movement.type)} · ${formatStockCount(movement.quantityBase, product.baseUnit)}` : "Updated"}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </AppFrame>
  );
}

function StockAttention({ attention }: { attention: ReturnType<typeof attentionItems> }) {
  return (
    <section className="mb-5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="shop-rays font-display text-xl">Needs attention</h2>
        <Link href="/inventory" className="text-sm font-semibold text-terracotta">See products</Link>
      </div>
      {attention.length === 0 ? <p className="text-sm text-ink">Nothing needs attention right now.</p> : (
        <ul className="shop-needs grid gap-2">
          {attention.map((item) => (
            <li key={item.product.id}>
              <Link href={`/inventory/details?id=${item.product.id}`} className="flex min-h-14 items-center gap-3 py-1">
                <ProductPhoto name={item.product.name} category={item.product.category} photoUri={item.product.photoUri} photoRemoved={item.product.photoRemoved} size="row" />
                <span className="min-w-0">
                  <span className="block font-semibold break-words">{item.product.name}</span>
                  <span className={`shop-badge block text-sm font-semibold ${stockAttentionClass(item.detail.startsWith("Running low") ? "Running low" : item.detail.startsWith("Expiring") ? "Expiring" : item.detail)}`}>{item.detail}</span>
                </span>
                <ChevronRight aria-hidden="true" className="ml-auto shrink-0" size={18} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const stockActions = [
  ["/stock/receive", "Add stock", "Record a delivery", "add-stock"],
  ["/stock/remove", "Remove stock", "Record stock taken out", "box"],
  ["/stocktakes", "Count stock", "Update a shelf count", "count-stock"],
  ["/stock/expiry", "Expiry", "Check delivery dates", "clock"],
] as const;

export function AdminAndroidActions() {
  const { products } = usePreview();
  const tracked = products.filter((product) => product.status !== "archived" && product.trackingEnabled);
  const counted = tracked.filter((product) => product.onHand !== null).length;
  const attention = attentionItems(products, manilaToday());
  return (
    <AppFrame>
      <header className="stock-overview">
        <h1>Stock</h1>
        {tracked.length ? (
          <>
            <p><strong>{counted} of {tracked.length}</strong> products counted</p>
            <progress aria-label="Products counted" value={counted} max={tracked.length} />
          </>
        ) : <p>No products tracked yet.</p>}
      </header>
      <nav className="sylvia-stock-choices stock-tools" aria-label="Stock actions">
        {stockActions.map(([href, title, detail, art]) => (
          <Link key={href} href={href}>
            <span aria-hidden="true" style={{ backgroundImage: `url(/eatery/${art}.webp)` }} />
            <ChevronRight aria-hidden="true" size={18} />
            <strong>{title}</strong>
            <small>{detail}</small>
          </Link>
        ))}
      </nav>
      <StockAttention attention={attention.slice(0, 4)} />
    </AppFrame>
  );
}

export function AdminAndroidAttendance({ history = false }: { history?: boolean }) {
  const preview = usePreview();
  const [error, setError] = useState("");
  const names = Object.fromEntries((preview.attendance.shifts ?? []).map((shift) => [shift.employeeId, shift.employeeName ?? "Employee"]));
  return (
    <AppFrame>
      <header className="mb-4">
        <h1 className="font-display text-3xl font-semibold tracking-tight">{history ? "Shift history" : "Confirm attendance"}</h1>
        <p className="mt-1 text-sm text-ink">Review the recorded clock-in, clock-out, and breaks. Confirmation is saved in the shop records.</p>
      </header>
      {preview.attendance.events.length === 0 ? <StatusBlock title="No submitted shifts" text="Completed employee shifts appear here after they sync." /> : (
        <AttendanceShiftList
          events={preview.attendance.events}
          shifts={preview.attendance.shifts}
          names={names}
          canConfirm
          onConfirm={(shift) => {
            setError("");
            void Promise.resolve(preview.store.confirmAttendance?.(shift.id, shift.recordVersion)).then((result) => {
              if (result && result.ok === false) setError(result.error);
            });
          }}
        />
      )}
      {error ? <p className="mt-3 text-sm text-terracotta">{error}</p> : null}
    </AppFrame>
  );
}

export function AdminAndroidMore() {
  const preview = usePreview();
  const rows = [
    ["/inventory/new", "New product", Plus],
    ["/attendance", "Confirm attendance", Clock3],
    ["/devices", "Devices", Smartphone],
    ["/sync", "Pending sync and conflicts", RefreshCw],
    ["/settings", "Settings", Settings],
  ] as const;
  return (
    <AppFrame>
      <header className="mb-4">
        <h1 className="font-display text-3xl font-semibold tracking-tight">More</h1>
      </header>
      <p className="mb-3 text-xs font-semibold tracking-wide text-ink uppercase">Management</p>
      <div className="grid gap-2">
        {rows.map(([href, label, Icon]) => (
          <Link key={href} href={href} className="sylvia-more-row font-semibold">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-blush text-terracotta"><Icon aria-hidden="true" size={18} /></span>
            <span className="flex-1">{label}</span>
            <ChevronRight aria-hidden="true" className="text-ink" size={18} />
          </Link>
        ))}
      </div>
      <div className="shop-account mt-5 rounded-[20px] p-4">
        <p className="text-xs font-semibold tracking-wide text-ink uppercase">Account</p>
        <p className="mt-2 font-semibold">{preview.displayName || "Administrator"}</p>
        <Button type="button" className="mt-3 w-full" tone="quiet" onClick={() => preview.store.signOut()}>
          <LogOut aria-hidden="true" className="mr-2 inline h-4 w-4" />
          Sign out
        </Button>
      </div>
    </AppFrame>
  );
}

export function AdminAndroidEnroll() {
  const preview = usePreview();
  const [label, setLabel] = useState("Administrator phone");
  const [status, setStatus] = useState<"needed" | "pending" | "ready" | "blocked" | "loading">("loading");
  const [error, setError] = useState("");
  useEffect(() => {
    void operationalEnrollmentState().then(setStatus).catch(() => setStatus("blocked"));
  }, [preview.sessionStatus, preview.notice]);
  if (preview.sessionStatus !== "ready") {
    return (
      <div className="sylvia-android-frame">
      <main className="sylvia-android-shell mx-auto grid min-h-screen w-full max-w-md content-start gap-4 px-4 pt-3 pr-[var(--sylvia-safe-right)] pb-[var(--sylvia-safe-bottom)] pl-[var(--sylvia-safe-left)]">
        <p className="text-xs font-semibold tracking-[0.16em] text-terracotta uppercase">Sylvia&apos;s Eatery</p>
        <h1 className="font-display text-3xl">Sign in first</h1>
        <p className="text-sm leading-6 text-ink">Enroll this phone after the administrator signs in.</p>
        <Link href="/login" className="inline-flex min-h-11 items-center justify-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Sign in</Link>
      </main>
      </div>
    );
  }
  return (
    <AppFrame>
      <PageIntro eyebrow="This phone" title="Enroll this phone" text="This phone cannot approve itself. After enrollment, approve it from Devices on the hosted administrator page. If the administrator password changed, enroll this phone again. Pending local work stays here." />
      {status === "ready" ? <StatusBlock title="This phone is approved" text="Shop inventory can be downloaded." action={<Link href="/dashboard" className="font-semibold text-terracotta">Open home</Link>} /> : null}
      {status === "pending" ? <StatusBlock title="Waiting for administrator approval" text="Approve this phone from Devices on the hosted administrator page. This phone cannot approve itself." /> : null}
      {status === "blocked" ? <StatusBlock title="This phone cannot use the shop records" text={preview.notice ?? "Pending local work is kept."} /> : null}
      {status === "needed" || status === "loading" ? (
        <form className="grid max-w-xl gap-3" onSubmit={(event) => {
          event.preventDefault();
          setError("");
          void enrollOperationalPhone(label).then((result) => {
            if (!result.ok) { setError(result.error); return; }
            setStatus("pending");
            preview.store.syncNow?.();
          });
        }}>
          <Field label="Phone name"><input className={controlClass} value={label} onChange={(event) => setLabel(event.target.value)} /></Field>
          {error ? <p className="text-sm text-terracotta">{error}</p> : null}
          <Button type="submit">Enroll this phone</Button>
        </form>
      ) : null}
      {status === "pending" ? <Button type="button" className="mt-3" onClick={() => { void operationalEnrollmentState().then(setStatus); preview.store.syncNow?.(); }}>Check approval</Button> : null}
      <p className="mt-3 text-sm text-ink">Keep the trusted enrollment helper running on the development computer. The phone uses the USB connection for local sign-in and synchronization.</p>
    </AppFrame>
  );
}

export function AdminAndroidUnavailable({ title }: { title: string }) {
  return (
    <AppFrame>
      <PageIntro eyebrow="Sylvia's Eatery" title={title} text="This phone does not include that later shop workflow." />
    </AppFrame>
  );
}

export function priceOrUnset(centavos: number | null) {
  return centavos === null ? "Price not set" : formatPeso(centavos);
}
