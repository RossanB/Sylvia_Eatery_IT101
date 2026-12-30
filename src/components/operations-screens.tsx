"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Bar, BarChart, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { usePathname, useSearchParams } from "next/navigation";
import { usePreview } from "@/components/preview-provider";
import { ProductPicker, stockLabel } from "@/components/product-picker";
import { ProductPhoto } from "@/components/product-photo";
import { subscribeAndroidKeyboard } from "@/components/android-keyboard";
import { AdminOnly, AppFrame, useLoadState } from "@/components/shell";
import { Badge, Button, ConfirmDialog, Field, PageIntro, Panel, StatusBlock, controlClass } from "@/components/ui";
import { sampleImport } from "@/adapters/fixtures";
import { catalogCounts, currentShiftMinutes, formatManila, shiftState, workedMinutes } from "@/domain/catalog";
import { AttendanceShiftList } from "@/components/attendance-shift-list";
import { conflictActions, conflictExplanation, conflictField, reconciliationOutcome, replacementReady } from "@/domain/conflicts";
import { formatPeso, manilaClock } from "@/domain/format";
import { formatStockCount, screenActionNotice } from "@/domain/android-admin-ui";
import { countSchema, stockSchema } from "@/domain/schemas";
import type { MovementType, PreviewState } from "@/domain/types";

function closingSyncLabel(mode: string, closing: { closingEventStatus?: string; pendingEvents?: number; rejectedEvents?: number }): string {
  if (mode === "preview" || closing.closingEventStatus !== "synced") return "Not synced";
  if ((closing.rejectedEvents ?? 0) > 0) return "A change was rejected";
  if ((closing.pendingEvents ?? 0) > 0) return "Closing recorded. Other changes are still waiting.";
  return "Closing recorded. Nothing else is waiting.";
}

function useAndroidKeyboardOpen(enabled: boolean) {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    return subscribeAndroidKeyboard(setKeyboardOpen);
  }, [enabled]);
  return keyboardOpen;
}

function StockNav() {
  const path = usePathname().replace(/(\/index\.html|\/)$/, "");
  const { store, mode, role } = usePreview();
  const links = mode === "android-admin"
    ? role === "staff"
      ? [["/stock/receive", "Receive stock"], ["/stock/remove", "Damage or spoilage"], ["/stocktakes", "Count stock"]] as const
      : [["/stock/receive", "Add stock"], ["/stock/remove", "Remove stock"], ["/stocktakes", "Count stock"], ["/stock/expiry", "Expiry"], ...(store.postProduction ? [["/stock/production", "Production"] as const] : [])] as const
    : [["/stock/receive", "Receive"], ["/stock/remove", "Remove"], ["/stocktakes", "Count"], ["/stock/expiry", "Expiry"], ...(store.postProduction ? [["/stock/production", "Production"] as const] : [])] as const;
  return (
    <div className={mode === "android-admin" ? "shop-stock-nav mb-4" : "mb-4 flex flex-wrap gap-2"}>
      {links.map(([href, label]) => (
        <Link key={href} href={href} aria-current={mode === "android-admin" && href === path ? "page" : undefined} className="inline-flex min-h-11 items-center justify-center rounded-full bg-paper px-3 text-sm font-semibold ring-1 ring-line">{label}</Link>
      ))}
    </div>
  );
}

export function Dashboard() {
  const { role, products, posTasks, attendance, closing, movements, mode } = usePreview();
  const counts = catalogCounts(products);
  const shift = shiftState(attendance.events);
  if (role === "staff") {
    return (
      <AppFrame>
        <PageIntro eyebrow={mode === "preview" ? "Staff preview" : "Staff"} title="Your counter" text={mode === "preview" ? "Price, clock, receiving, damage, spoilage, and counting. Development samples are not shop products." : "Price and attendance are available here. Receiving and counts stay on the kiosk. On hand is physical stock, not a sellable quantity."} />
        <div className="grid grid-cols-2 gap-2">
          {[
            ["/price-check", "Price check"],
            ["/attendance", "Clock"],
            ["/stock/receive", "Receive"],
            ["/stock/remove", "Damage or spoilage"],
            ["/stocktakes", "Count"],
          ].map(([href, label]) => (
            <Link key={href} href={href} className="grid min-h-16 place-items-center rounded-[22px] bg-paper text-sm font-semibold ring-1 ring-line">{label}</Link>
          ))}
        </div>
        <Panel className="mt-3"><p className="text-sm">{mode === "preview" ? `Shift: ${shift}. ${counts.samples} development samples on this screen.` : `Shift: ${shift}. ${products.length} shop records. On hand is physical stock, not a sellable quantity.`}</p></Panel>
      </AppFrame>
    );
  }
  const checks = [closing.posImported || closing.importSkipped, closing.pendingProductsNoted, closing.spoilageNoted, closing.shiftsChecked, closing.backupNoted].filter(Boolean).length;
  return (
    <AppFrame>
      <PageIntro eyebrow={mode === "preview" ? "Admin preview" : mode === "kiosk" ? "This computer" : "Local database"} title="Shop day" text={mode === "preview" ? "No sales and no profit are shown. Drafts and development samples are counted apart." : mode === "kiosk" ? "No sales and no profit are shown. These records are saved on this computer. On hand is physical stock, not a sellable quantity." : "No sales and no profit are shown. These records come from the local database. On hand is physical stock, not a sellable quantity."} />
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Panel><p className="text-xs text-ink">{mode === "preview" ? "Local drafts" : "Shop records"}</p><p className="font-display text-3xl">{mode === "preview" ? counts.drafts : products.length}</p></Panel>
        <Panel><p className="text-xs text-ink">{mode === "preview" ? "Development samples" : "Price not set"}</p><p className="font-display text-3xl">{mode === "preview" ? counts.samples : counts.missingPrice}</p></Panel>
        <Panel><p className="text-xs text-ink">{mode === "preview" ? "Price not set" : "Not counted"}</p><p className="font-display text-3xl">{mode === "preview" ? counts.missingPrice : counts.notCounted}</p></Panel>
        <Panel><p className="text-xs text-ink">{mode === "preview" ? "Not counted" : "POS updates"}</p><p className="font-display text-3xl">{mode === "preview" ? counts.notCounted : posTasks.filter((task) => !task.done).length}</p></Panel>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Panel>
          <h2 className="font-display text-2xl">Needs attention</h2>
          <p className="text-sm">{posTasks.filter((task) => !task.done).length} POS updates waiting</p>
          <p className="text-sm">Shift: {shift}. Worked minutes exclude an open break.</p>
          <p className="text-sm">{closing.dayClosed ? "Day closed" : `${checks} of 5 closing reviews`} · {closingSyncLabel(mode, closing)}</p>
        </Panel>
        <Panel>
          <h2 className="font-display text-2xl">Go to</h2>
          <div className="mt-2 flex flex-wrap gap-2">
            <Link className="min-h-11 rounded-full bg-blush px-3 py-2 text-sm font-semibold" href="/closing">Closing</Link>
            <Link className="min-h-11 rounded-full bg-blush px-3 py-2 text-sm font-semibold" href="/imports">Imports</Link>
            <Link className="min-h-11 rounded-full bg-blush px-3 py-2 text-sm font-semibold" href="/sync">Sync</Link>
            <Link className="min-h-11 rounded-full bg-blush px-3 py-2 text-sm font-semibold" href="/attendance">Clock</Link>
          </div>
          <p className="mt-2 text-sm text-ink">{mode === "preview" ? `Backup and sync are not connected. ${movements.length} stock notes in this preview.` : `Kiosk backup is a later phase. ${movements.length} stock notes are in the database. Closing and sync stay separate.`}</p>
        </Panel>
      </div>
    </AppFrame>
  );
}

export function ReceiveStock() {
  const { store, notice, products, mode, role } = usePreview();
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [note, setNote] = useState("");
  const [expiryOn, setExpiryOn] = useState("");
  const [error, setError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  const [posting, setPosting] = useState(false);
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number; note: string; expiryOn?: string }>>([]);
  const selected = products.find((product) => product.id === productId);
  const keyboardOpen = useAndroidKeyboardOpen(mode === "android-admin");
  const feedback = mode === "android-admin" ? screenActionNotice(notice) : notice;
  const received = mode === "android-admin" && feedback === "Stock received.";
  const localReceipt = mode === "android-admin" && feedback?.startsWith("Stock added on this phone.");
  if (mode === "local" || mode === "production") {
    return (
      <AppFrame>
        <PageIntro eyebrow="Stock" title="Receive" text="Receiving is posted on the registered kiosk." />
        <StatusBlock title="Only at the kiosk" text="This hosted screen does not save a receipt. On hand changes only when the kiosk applies the event." />
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      {keyboardOpen ? <h1 className="mb-2 pt-4 font-display text-2xl font-semibold">{mode === "android-admin" ? (role === "staff" ? "Receive stock" : "Add stock") : "Receive"}</h1> : <><div className={mode === "android-admin" ? "shop-stock-title" : undefined}><PageIntro eyebrow="Stock" title={mode === "android-admin" ? (role === "staff" ? "Receive stock" : "Add stock") : "Receive"} text={mode === "android-admin" ? (role === "staff" ? "Receiving needs a connection. On hand changes only after the server confirms it." : "Adds a delivered quantity. On hand stays Not counted until the first count.") : "A delivery before the first count is recorded, and on hand stays Not counted."} /></div><StockNav /></>}
      {(received || localReceipt) && !keyboardOpen && !selected ? (
        <p role="status" className={localReceipt ? "shop-feedback shop-local" : "shop-feedback"}>{feedback}</p>
      ) : null}
      <form className={`grid max-w-xl gap-3 ${keyboardOpen ? "pt-2" : ""}`} onSubmit={(event) => {
        event.preventDefault();
        if (lines.length > 0 && productId.trim() === "" && quantity.trim() === "") { setError(""); setConfirmOpen(true); return; }
        const parsed = stockSchema.safeParse({ productId, quantity, note, expiryOn });
        if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
        setError("");
        setConfirmOpen(true);
      }}>
        {keyboardOpen && selected ? <p className="text-sm font-semibold">{selected.name}</p> : <Field label="Product"><ProductPicker value={productId} onChange={setProductId} compact={keyboardOpen} /></Field>}
        {keyboardOpen && !selected ? <p className="text-sm text-ink">Choose a matching product to continue.</p> : null}
        {keyboardOpen && !selected ? null : (
          <>
        {selected && !keyboardOpen && mode === "android-admin" ? (
          <div className="flex items-center gap-3 rounded-[18px] bg-paper p-3 ring-1 ring-line">
            <ProductPhoto name={selected.name} category={selected.category} photoUri={selected.photoUri} photoRemoved={selected.photoRemoved} size="row" />
            <div>
              <p className="font-semibold">{selected.name}</p>
              <p className="text-sm text-ink">{selected.onHand === null ? stockLabel(selected) : `On hand: ${formatStockCount(selected.onHand, selected.baseUnit)}`}</p>
            </div>
          </div>
        ) : selected && !keyboardOpen ? <p className="text-sm">{stockLabel(selected)}</p> : null}
        <Field label={mode === "android-admin" ? "Quantity to add" : "Quantity received"} hint={keyboardOpen ? undefined : "Whole pieces. This does not become sellable stock."}><input className={controlClass} inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} /></Field>
        {selected && !keyboardOpen && quantity.trim() !== "" && Number.isInteger(Number(quantity)) ? (
          <p className="shop-receipt-preview text-sm text-ink">
            {selected.onHand === null
              ? "On hand stays Not counted until the first count."
              : role === "staff" && mode === "android-admin"
                ? `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. This quantity changes only after the server confirms the receipt.`
                : `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. After this ${mode === "android-admin" ? "addition" : "receipt"}: ${formatStockCount(selected.onHand + Number(quantity), selected.baseUnit)}.`}
          </p>
        ) : null}
        {mode === "android-admin" && role === "staff" && !keyboardOpen && selected?.onHand != null
          && /^\d+$/.test(quantity) && Number(quantity) > 0 && Number.isSafeInteger(selected.onHand + Number(quantity)) ? (
          <div className="shop-after">
            <span>After server confirmation</span>
            <strong>{formatStockCount(selected.onHand + Number(quantity), selected.baseUnit)}</strong>
          </div>
        ) : null}
        <Field label={mode === "android-admin" ? "Expiry for this delivery" : "Expiry for this receipt"} hint={keyboardOpen ? undefined : "Optional. It applies to this delivery only."}><input className={controlClass} value={expiryOn} onChange={(event) => setExpiryOn(event.target.value)} /></Field>
        <Field label="Note"><input className={controlClass} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
        {lines.length > 0 ? <ul className="grid gap-1 text-sm">{lines.map((line, index) => <li key={`${line.productId}-${index}`}>{products.find((product) => product.id === line.productId)?.name ?? "Product"} · {line.quantity}</li>)}</ul> : null}
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        {feedback && !received && !localReceipt ? <p className="text-sm">{feedback}</p> : null}
        {store.postReceiptLines ? <Button type="button" tone="quiet" onClick={() => {
          const parsed = stockSchema.safeParse({ productId, quantity, note, expiryOn });
          if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
          setLines((current) => [...current, { productId, quantity: Number(quantity), note, expiryOn: expiryOn || undefined }]);
          setProductId("");
          setQuantity("");
          setNote("");
          setExpiryOn("");
          setError("");
        }}>Add line</Button> : null}
        <div className="pb-2">
          <Button type="submit" className="w-full">{mode === "android-admin" ? (role === "staff" ? "Receive stock" : "Add stock") : "Post receipt"}</Button>
        </div>
          </>
        )}
      </form>
      <ConfirmDialog
        open={confirmOpen}
        title={mode === "android-admin" ? (role === "staff" ? "Receive this stock?" : "Add this stock?") : "Post this receipt?"}
        text={mode === "kiosk" ? "This records the delivery on this computer. It does not make the quantity sellable." : mode === "android-admin" ? (role === "staff" ? "This waits for the server. On hand stays unchanged until the receipt is confirmed." : "This records the delivery on this phone. It does not make the quantity sellable.") : "This records the delivery in this preview. It does not make the quantity sellable."}
        confirmLabel={mode === "android-admin" ? (role === "staff" ? "Receive stock" : "Add stock") : "Post receipt"}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => { void (async () => {
          if (posting) return;
          setPosting(true);
          const currentLine = productId ? { productId, quantity: Number(quantity), note, expiryOn: expiryOn || undefined } : null;
          const payload = [...lines, ...(currentLine ? [currentLine] : [])];
          const result = store.postReceiptLines && payload.length > 0
            ? await Promise.resolve(store.postReceiptLines(payload, submissionId))
            : await Promise.resolve(store.postMovement({ productId, quantity: Number(quantity), note, expiryOn, type: "receipt", submissionId }));
          setPosting(false);
          setConfirmOpen(false);
          if (result.ok) {
            setProductId("");
            setQuantity("");
            setNote("");
            setExpiryOn("");
            setLines([]);
            setError("");
            setSubmissionId(crypto.randomUUID());
          } else {
            setError(result.error);
          }
        })(); }}
      />
    </AppFrame>
  );
}

export function ProductionStock() {
  const { store, products, role } = usePreview();
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number; note: string }>>([]);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  if (!store.postProduction || role !== "admin") {
    return <AppFrame><PageIntro eyebrow="Stock" title="Production" text="Production is recorded by an administrator on this computer." /><StatusBlock title="Not available here" text="This screen records finished goods only at the kiosk." /></AppFrame>;
  }
  return (
    <AppFrame>
      <PageIntro eyebrow="Stock" title="Production" text="Every line is saved together. One invalid line keeps the earlier lines from being saved." />
      <StockNav />
      <form className="grid max-w-xl gap-3" onSubmit={(event) => {
        event.preventDefault();
        const payload = [...lines];
        if (productId || quantity) {
          const parsed = stockSchema.safeParse({ productId, quantity, note });
          if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
          payload.push({ productId, quantity: Number(quantity), note });
        }
        if (payload.length === 0) { setError("Add a production line."); return; }
        void Promise.resolve(store.postProduction?.(payload, submissionId)).then((result) => {
          if (!result) return;
          if (result.ok) {
            setLines([]);
            setProductId("");
            setQuantity("");
            setNote("");
            setError("");
            setSubmissionId(crypto.randomUUID());
          } else setError(result.error);
        });
      }}>
        <Field label="Product"><ProductPicker value={productId} onChange={setProductId} /></Field>
        <Field label="Quantity"><input className={controlClass} inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} /></Field>
        <Field label="Note"><input className={controlClass} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
        {lines.length > 0 ? <ul className="grid gap-1 text-sm">{lines.map((line, index) => <li key={`${line.productId}-${index}`}>{products.find((product) => product.id === line.productId)?.name ?? "Product"} · {line.quantity}</li>)}</ul> : null}
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        <Button type="button" tone="quiet" onClick={() => {
          const parsed = stockSchema.safeParse({ productId, quantity, note });
          if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
          setLines((current) => [...current, { productId, quantity: Number(quantity), note }]);
          setProductId("");
          setQuantity("");
          setNote("");
          setError("");
        }}>Add line</Button>
        <Button type="submit">Record production</Button>
      </form>
    </AppFrame>
  );
}

export function RemoveStock() {
  const { role, store, notice, mode, products } = usePreview();
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [note, setNote] = useState("");
  const [type, setType] = useState<MovementType>("damage");
  const [error, setError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  const [posting, setPosting] = useState(false);
  const selected = products.find((product) => product.id === productId);
  const keyboardOpen = useAndroidKeyboardOpen(mode === "android-admin");
  const choices: MovementType[] = role === "admin" ? ["damage", "spoilage", "supplier_return", "manual_removal"] : ["damage", "spoilage"];
  if (mode === "local" || mode === "production") {
    return (
      <AppFrame>
        <PageIntro eyebrow="Stock" title="Remove" text="Removals are posted on the registered kiosk." />
        <StatusBlock title="Only at the kiosk" text="This hosted screen does not change stock." />
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      {keyboardOpen ? <h1 className="mb-2 pt-4 font-display text-2xl font-semibold">{mode === "android-admin" ? (role === "staff" ? "Damage or spoilage" : "Remove stock") : "Remove"}</h1> : <><PageIntro eyebrow="Stock" title={mode === "android-admin" ? (role === "staff" ? "Damage or spoilage" : "Remove stock") : "Remove"} text={role === "staff" ? (mode === "android-admin" ? "Damage and spoilage need a connection. On hand changes only after the server confirms it." : "Staff can record damage and spoilage only.") : mode === "android-admin" ? "Takes a quantity off on hand. Choose the reason, then save." : "Admin preview can also record a supplier return or a manual removal."} /><StockNav /></>}
      <form className="grid max-w-xl gap-3" onSubmit={(event) => {
        event.preventDefault();
        const parsed = stockSchema.safeParse({ productId, quantity, note });
        if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
        setError("");
        setConfirmOpen(true);
      }}>
        {keyboardOpen && !selected ? null : (
        <Field label="Reason">
          <select className={controlClass} aria-label="Reason" value={type} onChange={(event) => setType(event.target.value as MovementType)}>
            {choices.map((choice) => <option key={choice} value={choice}>{choice.split("_").join(" ")}</option>)}
          </select>
        </Field>
        )}
        {keyboardOpen && selected ? <p className="text-sm font-semibold">{selected.name}</p> : <Field label="Product"><ProductPicker value={productId} onChange={setProductId} compact={keyboardOpen} /></Field>}
        {selected && !keyboardOpen && mode === "android-admin" ? (
          <div className="flex items-center gap-3 rounded-[18px] bg-paper p-3 ring-1 ring-line">
            <ProductPhoto name={selected.name} category={selected.category} photoUri={selected.photoUri} photoRemoved={selected.photoRemoved} size="row" />
            <div>
              <p className="font-semibold">{selected.name}</p>
              <p className="text-sm text-ink">{selected.onHand === null ? stockLabel(selected) : `On hand: ${formatStockCount(selected.onHand, selected.baseUnit)}`}</p>
            </div>
          </div>
        ) : null}
        {keyboardOpen && !selected ? <p className="text-sm text-ink">Choose a matching product to continue.</p> : (
          <>
        <Field label={mode === "android-admin" ? "Quantity to remove" : "Quantity"}><input className={controlClass} inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value)} /></Field>
        {selected && quantity.trim() !== "" && Number.isInteger(Number(quantity)) ? (
          <p className="text-sm text-ink">
            {selected.onHand === null
              ? "This product is not counted. A removal cannot invent a quantity."
              : role === "staff" && mode === "android-admin"
                ? `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. This quantity changes only after the server confirms it.`
                : `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. After this removal: ${formatStockCount(selected.onHand - Number(quantity), selected.baseUnit)}.`}
          </p>
        ) : null}
        <Field label="Note"><input className={controlClass} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        {(mode === "android-admin" ? screenActionNotice(notice) : notice) ? <p className="text-sm">{mode === "android-admin" ? screenActionNotice(notice) : notice}</p> : null}
        <div className="pb-2">
          <Button type="submit" className="w-full">{mode === "android-admin" ? (role === "staff" ? "Save" : "Remove stock") : "Post removal"}</Button>
        </div>
          </>
        )}
      </form>
      <ConfirmDialog
        open={confirmOpen}
        title={mode === "android-admin" ? (role === "staff" ? "Save this damage or spoilage?" : "Remove this stock?") : "Post this removal?"}
        text={mode === "android-admin" ? (role === "staff" ? "This waits for the server. On hand stays unchanged until it is confirmed." : "This changes stock on this phone. It does not change the POS.") : "This changes the preview count only. It does not change the POS."}
        confirmLabel={mode === "android-admin" ? (role === "staff" ? "Save" : "Remove stock") : "Post removal"}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => { void (async () => {
          if (posting) return;
          setPosting(true);
          const result = await Promise.resolve(store.postMovement({ productId, quantity: Number(quantity), note, type, submissionId }));
          setPosting(false);
          setConfirmOpen(false);
          if (result.ok) {
            setProductId("");
            setQuantity("");
            setNote("");
            setError("");
            setSubmissionId(crypto.randomUUID());
          } else {
            setError(result.error);
          }
        })(); }}
      />
    </AppFrame>
  );
}

export function Stocktake() {
  const { store, notice, products, stocktakes, role, mode } = usePreview();
  const [productId, setProductId] = useState("");
  const [counted, setCounted] = useState("");
  const [confirmZero, setConfirmZero] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState("");
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  const selected = products.find((product) => product.id === productId);
  const keyboardOpen = useAndroidKeyboardOpen(mode === "android-admin");
  if (mode === "local" || mode === "production") {
    const pending = stocktakes.filter((item) => item.status === "pending");
    return (
      <AppFrame>
        <PageIntro eyebrow="Stock" title="Count" text="Counts are posted on the registered kiosk." />
        <StatusBlock title="Only at the kiosk" text="This hosted screen does not save an opening balance or a count." />
        {role === "admin" ? (
          <div className="mt-4 grid gap-2">
            {pending.length === 0 ? <p className="text-sm">No count is waiting for a decision.</p> : null}
            {pending.map((item) => (
              <Panel key={item.id}>
                <p className="font-semibold">{item.productName}</p>
                <p className="text-sm">Recorded {item.recordedQuantity ?? "Not counted"} · counted {item.submittedQuantity}{item.difference === null ? "" : ` · difference ${item.difference}`}</p>
                <div className="mt-2 flex gap-2">
                  <Button type="button" onClick={() => store.reviewStocktake(item.id, "approved")}>Approve</Button>
                  <Button type="button" tone="quiet" onClick={() => store.reviewStocktake(item.id, "rejected")}>Reject</Button>
                </div>
              </Panel>
            ))}
          </div>
        ) : null}
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      {keyboardOpen ? <h1 className="mb-2 pt-4 font-display text-2xl font-semibold">{mode === "android-admin" ? "Count stock" : "Count"}</h1> : <><PageIntro eyebrow="Stock" title={mode === "android-admin" ? "Count stock" : "Count"} text={mode === "android-admin" ? "Sets the counted quantity. It does not add a delivery. A confirmed zero is a real count." : "The first count, including a confirmed zero, becomes the baseline. A later difference waits for an admin."} /><StockNav /></>}
      {selected && !keyboardOpen && mode === "android-admin" ? (
        <div className="mb-3 flex items-center gap-3 rounded-[18px] bg-paper p-3 ring-1 ring-line">
          <ProductPhoto name={selected.name} category={selected.category} photoUri={selected.photoUri} photoRemoved={selected.photoRemoved} size="row" />
          <div>
            <p className="font-semibold">{selected.name}</p>
            <p className="text-sm text-ink">{selected.onHand === null ? stockLabel(selected) : `On hand: ${formatStockCount(selected.onHand, selected.baseUnit)}`}</p>
          </div>
        </div>
      ) : selected && !keyboardOpen ? <p className="mb-3 text-sm">{stockLabel(selected)}. Unit: {selected.baseUnit === "gram" ? "gram" : selected.baseUnit === "milliliter" ? "milliliter" : "piece"}.</p> : null}
      <form className="grid max-w-xl gap-3" onSubmit={(event) => {
        event.preventDefault();
        const parsed = countSchema.safeParse({ productId, counted, confirmZero });
        if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
        if (mode === "android-admin") { setError(""); setConfirmOpen(true); return; }
        void (async () => {
          const result = await Promise.resolve(store.countProduct(parsed.data.productId, Number(parsed.data.counted), { confirmZero, submissionId }));
          if (result.ok) setSubmissionId(crypto.randomUUID());
          setError(result.ok ? "" : result.error);
        })();
      }}>
        {keyboardOpen && selected ? <p className="text-sm font-semibold">{selected.name}</p> : <Field label="Product"><ProductPicker value={productId} onChange={(id) => { setProductId(id); setConfirmZero(false); setSubmissionId(crypto.randomUUID()); }} compact={keyboardOpen} /></Field>}
        {keyboardOpen && !selected ? <p className="text-sm text-ink">Choose a matching product to continue.</p> : (
          <>
        <Field label={mode === "android-admin" ? "Counted quantity" : "Counted quantity"} hint={keyboardOpen ? undefined : "Leave this blank until you have counted. Zero needs confirmation."}><input className={controlClass} inputMode="numeric" value={counted} onChange={(event) => { setCounted(event.target.value); setConfirmZero(false); setSubmissionId(crypto.randomUUID()); }} /></Field>
        {selected && counted.trim() !== "" && Number.isInteger(Number(counted)) ? (
          <p className="text-sm text-ink">
            {selected.onHand === null
              ? `This first count will set on hand to ${formatStockCount(Number(counted), selected.baseUnit)}.`
              : role === "staff" && Number(counted) !== selected.onHand
                ? `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. A different count stays pending and does not change the recorded quantity.`
                : `On hand now: ${formatStockCount(selected.onHand, selected.baseUnit)}. After this count: ${formatStockCount(Number(counted), selected.baseUnit)}.`}
          </p>
        ) : null}
        <label className="flex min-h-11 items-center gap-2 text-sm"><input className="h-5 w-5" type="checkbox" checked={confirmZero} onChange={(event) => setConfirmZero(event.target.checked)} /> Confirm this count is zero</label>
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        {(mode === "android-admin" ? screenActionNotice(notice) : notice) ? <p className="text-sm">{mode === "android-admin" ? screenActionNotice(notice) : notice}</p> : null}
        <div className="pb-2">
          <Button type="submit" className="w-full">{mode === "android-admin" ? "Count stock" : "Save count"}</Button>
        </div>
          </>
        )}
      </form>
      <ConfirmDialog
        open={confirmOpen}
        title={mode === "android-admin" ? "Count this stock?" : "Save this count?"}
        text={role === "staff" ? "This records the count on this phone. A different quantity stays pending for an administrator. It does not change the POS." : "This records the counted quantity on this phone. It stays pending until it syncs. It does not change the POS."}
        confirmLabel={mode === "android-admin" ? "Count stock" : "Save count"}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => { void (async () => {
          if (posting) return;
          const parsed = countSchema.safeParse({ productId, counted, confirmZero });
          if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); setConfirmOpen(false); return; }
          setPosting(true);
          const result = await Promise.resolve(store.countProduct(parsed.data.productId, Number(parsed.data.counted), { confirmZero, submissionId }));
          setPosting(false);
          setConfirmOpen(false);
          if (result.ok) setSubmissionId(crypto.randomUUID());
          setError(result.ok ? "" : result.error);
        })(); }}
      />
      {role === "admin" ? (
        <div className="mt-4 grid gap-2">
          {stocktakes.filter((item) => item.status === "pending").map((item) => (
            <Panel key={item.id}>
              <p className="font-semibold">{item.productName}</p>
              <p className="text-sm">Recorded {item.recordedQuantity ?? "Not counted"} · counted {item.submittedQuantity}{item.difference === null ? "" : ` · difference ${item.difference}`}</p>
              <div className="mt-2 flex gap-2">
                <Button type="button" onClick={() => store.reviewStocktake(item.id, "approved")}>Approve</Button>
                <Button type="button" tone="quiet" onClick={() => store.reviewStocktake(item.id, "rejected")}>Reject</Button>
              </div>
            </Panel>
          ))}
        </div>
      ) : null}
    </AppFrame>
  );
}

export function ExpiryList() {
  const { products, mode } = usePreview();
  const batches = products.flatMap((product) => product.batches.map((batch) => ({ ...batch, name: product.name, productId: product.id })));
  return (
    <AppFrame>
      <PageIntro eyebrow="Stock" title="Expiry" text={mode === "android-admin" ? "Dates belong to a stock delivery. One date is not assumed for the whole product." : "Dates belong to a receipt batch. The screen does not treat one date as the whole product, and it does not invent dates."} />
      <StockNav />
      {batches.length === 0 ? <StatusBlock title={mode === "android-admin" ? "No stock deliveries yet" : "No receipt batches yet"} text={mode === "android-admin" ? "Add an expiry when you add stock. Missing dates are not treated as expired." : "Add an expiry on a receipt. Missing dates are not treated as expired. Sellable quantity and FEFO are later work."} /> : null}
      <div className="grid gap-2">
        {batches.map((batch) => (
          <Panel key={batch.id}><div className="flex items-center justify-between gap-3"><Link href={`/inventory/details?id=${batch.productId}`} className="font-semibold">{batch.name}</Link><Badge tone="honey">{batch.expiryOn ?? "No expiry entered"}</Badge></div></Panel>
        ))}
      </div>
    </AppFrame>
  );
}

export function Attendance() {
  const { attendance, store, role, mode, displayName } = usePreview();
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => new Date());
  const [reason, setReason] = useState("");
  const [endBreak, setEndBreak] = useState(false);
  const [clockIn, setClockIn] = useState<string | undefined>(undefined);
  const [clockOut, setClockOut] = useState<string | undefined>(undefined);
  const [breakEnd, setBreakEnd] = useState("");
  const [shiftId, setShiftId] = useState("");
  const selectedShift = attendance.shifts?.find((item) => item.id === shiftId) ?? attendance.shifts?.[0];
  const activeShiftId = selectedShift?.id ?? "";
  const clockInValue = clockIn ?? selectedShift?.clockIn ?? "";
  const clockOutValue = clockOut ?? selectedShift?.clockOut ?? "";
  const shift = shiftState(attendance.events);
  const sessionMinutes = workedMinutes(attendance.events, now.getTime());
  const shiftMinutes = currentShiftMinutes(attendance.events, now.getTime());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <AppFrame>
      <PageIntro eyebrow="People" title="Clock" text={mode === "kiosk" ? "Clock events stay on this computer. Signing out does not clock anyone out." : mode === "preview" ? "Development sample is not a real employee. This clock is kept only until you reload." : "Review completed employee shifts and confirm the ones that are ready."} />
      <Panel className="max-w-xl">
        <p className="text-sm text-ink">{mode === "kiosk" ? displayName || "Signed in" : "Development sample"} · {formatManila(now.toISOString())}</p>
        <p className="font-display text-6xl leading-none">{manilaClock()}</p>
        <p className="mt-2 text-sm">{shift === "off" ? "Off duty" : shift === "break" ? "On break" : "On duty"} · This shift: {shiftMinutes} minutes. Session: {sessionMinutes} minutes. An open break is not counted.</p>
        {mode === "preview" || mode === "kiosk" ? <div className="mt-4 grid gap-2 sm:grid-cols-3">
          <Button className="min-h-16 text-base" disabled={shift !== "off"} onClick={() => { void Promise.resolve(store.clock("in")).then((result) => setError(result.ok ? "" : "Already clocked in.")); }}>Clock in</Button>
          <Button className="min-h-16 text-base" tone="quiet" disabled={shift === "off"} onClick={() => { void Promise.resolve(store.toggleBreak()).then((result) => setError(result.ok ? "" : result.error)); }}>{shift === "break" ? "End break" : "Start break"}</Button>
          <Button className="min-h-16 text-base" tone="sage" disabled={shift !== "on"} onClick={() => { void Promise.resolve(store.clock("out")).then((result) => setError(result.ok ? "" : result.error)); }}>Clock out</Button>
        </div> : <p className="mt-4 text-sm">Clocking on this hosted page stays unavailable. Open history to review and confirm completed shifts.</p>}
        <p className="mt-3 text-sm"><Link href="/attendance/history" className="font-semibold text-terracotta">Open history</Link></p>
        {error ? <p className="mt-3 text-sm text-terracotta">{error}</p> : null}
      </Panel>
      {role === "admin" && mode === "kiosk" ? (
        <form className="mt-3 grid max-w-xl gap-2" onSubmit={(event) => { event.preventDefault(); void Promise.resolve(store.correctShift(reason, clockInValue || undefined, breakEnd || undefined, activeShiftId || undefined, clockOutValue || null)).then((result) => setError(result.ok ? "" : result.error)); }}>
          {attendance.shifts && attendance.shifts.length > 0 ? <Field label="Shift"><select className={controlClass} aria-label="Shift to correct" value={activeShiftId} onChange={(event) => { const next = event.target.value; const selected = attendance.shifts?.find((item) => item.id === next); setShiftId(next); setClockIn(selected?.clockIn ?? ""); setClockOut(selected?.clockOut ?? ""); }}>{attendance.shifts.map((item) => <option key={item.id} value={item.id}>{item.clockIn}{item.clockOut ? " to " + item.clockOut : " · open"}</option>)}</select></Field> : null}
          <Field label="Corrected clock in"><input className={controlClass} aria-label="Corrected clock in" value={clockInValue} onChange={(event) => setClockIn(event.target.value)} /></Field>
          <Field label="Corrected clock out" hint="Leave blank when the shift is still open."><input className={controlClass} aria-label="Corrected clock out" value={clockOutValue} onChange={(event) => setClockOut(event.target.value)} /></Field>
          <Field label="Break end" hint="Required when that shift still has an open break."><input className={controlClass} aria-label="Break end" value={breakEnd} onChange={(event) => setBreakEnd(event.target.value)} /></Field>
          <Field label="Admin correction reason" hint="This keeps the original events. The corrected times replace the shift without erasing the original."><input className={controlClass} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
          <Button type="submit" tone="quiet">Save correction</Button>
        </form>
      ) : role === "admin" ? (
        <form className="mt-3 grid max-w-xl gap-2" onSubmit={(event) => { event.preventDefault(); void Promise.resolve(store.correctShift(reason, undefined, endBreak ? new Date().toISOString() : undefined)).then((result) => setError(result.ok ? "" : result.error)); }}>
          <Field label="Admin correction reason" hint={mode === "preview" ? "This keeps the original events and closes an open break and shift." : "This keeps the original events. If the shift is on break, confirm the break end."}><input className={controlClass} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
          {mode !== "preview" ? <label className="flex min-h-11 items-center gap-2 text-sm"><input className="h-5 w-5" type="checkbox" checked={endBreak} onChange={(event) => setEndBreak(event.target.checked)} /> End the open break at this correction</label> : null}
          <Button type="submit" tone="quiet">Save correction</Button>
        </form>
      ) : null}
    </AppFrame>
  );
}

export function AttendanceHistory() {
  const { attendance, mode, role, store } = usePreview();
  const [error, setError] = useState("");
  const names = Object.fromEntries((attendance.shifts ?? []).map((shift) => [shift.employeeId, shift.employeeName ?? "Employee"]));
  return (
    <AppFrame>
      <PageIntro eyebrow="People" title="Attendance history" text={mode === "preview" ? "Development sample only. Times are shown in Manila. The stored events stay in UTC." : "Shifts are grouped from the recorded clock events. Times are shown in Manila."} />
      <p className="mb-3 text-sm"><Link href="/attendance" className="font-semibold text-terracotta">Back to the clock</Link></p>
      {attendance.events.length === 0 ? <StatusBlock title="No clock events yet" text="Clock in from the attendance screen." /> : (
        <AttendanceShiftList
          events={attendance.events}
          shifts={attendance.shifts}
          names={names}
          canConfirm={role === "admin" && mode !== "preview" && mode !== "kiosk"}
          onConfirm={(shift) => {
            setError("");
            void Promise.resolve(store.confirmAttendance?.(shift.id, shift.recordVersion)).then((result) => {
              if (result && result.ok === false) setError(result.error);
            });
          }}
        />
      )}
      {error ? <p className="mt-3 text-sm text-terracotta">{error}</p> : null}
      {attendance.events.length > 0 ? (
        <details className="mt-4 rounded-2xl bg-paper px-3 py-3 text-sm ring-1 ring-line" open>
          <summary className="min-h-11 cursor-pointer font-semibold">Original clock events</summary>
          <ul className="mt-2 grid gap-2">
            {attendance.events.map((event) => (
              <li key={event.id}>{mode === "preview" ? "Development sample · " : ""}{event.kind} · {formatManila(event.at)}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </AppFrame>
  );
}

export function Employees() {
  const { attendance, mode, people, store } = usePreview();
  const [message, setMessage] = useState("");
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="People" title="Employees" text={mode === "preview" ? "One placeholder person is shown so the screen can be reviewed." : "Accounts are created by the local provisioning script. This screen cannot create a sign-in."} />
        {mode !== "preview" ? (
          <Panel className="mb-3">
            <h2 className="font-display text-2xl">Adding an account is unavailable</h2>
            <p className="text-sm text-ink">Use the trusted local script to create an Auth identity, then a profile and employee row. This page does not pretend an account was created.</p>
            <ul className="mt-3 grid gap-2">
              {people.map((person) => (
                <li key={person.profileId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>{person.displayName}{person.disabled ? " · disabled" : ""}</span>
                  {person.disabled ? null : <Button type="button" tone="quiet" onClick={() => { void Promise.resolve(store.disableEmployee(person.profileId)).then((result) => setMessage(result.ok ? "Disabled." : result.error)); }}>Disable</Button>}
                </li>
              ))}
            </ul>
            {message ? <p className="mt-2 text-sm">{message}</p> : null}
          </Panel>
        ) : null}
        <Panel>
          <h2 className="font-display text-2xl">Development sample</h2>
          <p className="text-sm text-ink">Not a real employee. No wage, schedule, or personal record is stored.</p>
          <p className="mt-2 text-sm">Status: {shiftState(attendance.events)}</p>
          <div className="mt-3 flex gap-2">
            <Link className="inline-flex min-h-11 items-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream" href="/attendance">Open clock</Link>
            <Link className="inline-flex min-h-11 items-center rounded-full bg-paper px-4 text-sm font-semibold ring-1 ring-line" href="/attendance/history">Attendance history</Link>
          </div>
        </Panel>
      </AdminOnly>
    </AppFrame>
  );
}

export function ImportsHome() {
  const { mode, imports, store } = usePreview();
  const [importType, setImportType] = useState("catalog");
  const [sourceName, setSourceName] = useState("");
  const [delimiter, setDelimiter] = useState(",");
  const [nameColumn, setNameColumn] = useState("name");
  const [fileName, setFileName] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  if (mode !== "kiosk") {
    return (
      <AppFrame>
        <AdminOnly>
          <PageIntro eyebrow="Import" title="Import center" text="The labeled sample stays here. A real file is staged on the kiosk." />
          <Panel>
            <p className="text-sm">Choose a file is connected on the kiosk. Review the labeled sample mapping on this screen.</p>
            <Link href="/imports/review" className="mt-3 inline-flex min-h-11 items-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Open sample mapping</Link>
          </Panel>
        </AdminOnly>
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Import" title="Import center" text="Choose what the file means, then stage it. Nothing here changes stock or the POS." />
        <form className="grid max-w-xl gap-3" onSubmit={(event) => {
          event.preventDefault();
          void Promise.resolve(store.stageImport?.({ importType, sourceName, fileName, delimiter, text, mapping: { name: nameColumn, barcode: "barcode", code: "code", category: "category", quantity: "quantity", amount: "amount", transactionId: "transaction", lineId: "line" } })).then((result) => setError(result && "ok" in result && result.ok ? "" : result && "error" in result ? result.error : "The file was not staged."));
        }}>
          <Field label="What this file means">
            <select className={controlClass} value={importType} onChange={(event) => setImportType(event.target.value)}>
              <option value="catalog">Catalog</option>
              <option value="sales">Sales</option>
              <option value="inventory_balance">Inventory balance</option>
              <option value="unsupported">Not supported yet</option>
            </select>
          </Field>
          <Field label="Source name"><input className={controlClass} value={sourceName} onChange={(event) => setSourceName(event.target.value)} /></Field>
          <Field label="Delimiter">
            <select className={controlClass} value={delimiter} onChange={(event) => setDelimiter(event.target.value)}>
              <option value=",">Comma</option>
              <option value=";">Semicolon</option>
              <option value={"\t"}>Tab</option>
            </select>
          </Field>
          <Field label="Name column"><input className={controlClass} value={nameColumn} onChange={(event) => setNameColumn(event.target.value)} /></Field>
          <Field label="UTF-8 file">
            <input className={controlClass} type="file" accept=".csv,text/csv,text/plain" onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              setFileName(file.name);
              void file.text().then(setText);
            }} />
          </Field>
          {error ? <p className="text-sm text-terracotta">{error}</p> : null}
          {notice ? <p className="text-sm">{notice}</p> : null}
          <Button type="submit">Stage file</Button>
        </form>
        <div className="mt-4 grid gap-2">
          {(imports ?? []).map((job) => (
            <Panel key={job.id}>
              <h2 className="font-semibold">{job.file_name}</h2>
              <p className="text-sm">{job.import_type} · {job.source_name} · {job.status} · {job.row_count} rows</p>
              {job.status === "cancelled" ? <p className="text-sm">This import was cancelled. Its rows are not waiting for review.</p> : null}
              {job.source_state === "reselect" ? <p className="text-sm">Select the same file again. The saved copy is missing or does not match. The staged rows were kept.</p> : null}
              {job.source_state === "reselect" ? (
                <Field label="Same file again">
                  <input className={controlClass} type="file" accept=".csv,text/csv,text/plain" onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    void file.text().then((chosen) => store.reselectImport?.(job.id, chosen)).then((result) => setError(result && "ok" in result && result.ok ? "" : result && "error" in result ? result.error : "The file was not accepted."));
                  }} />
                </Field>
              ) : null}
              {job.status === "cancelled" ? null : <Link className="mt-2 inline-flex min-h-11 items-center text-sm font-semibold text-terracotta" href={`/imports/review?job=${job.id}`}>Review rows</Link>}
              {job.status === "ready" ? <Button type="button" tone="quiet" onClick={() => {
                void Promise.resolve(store.cancelImport?.(job.id)).then((result) => {
                  if (result && "ok" in result && result.ok) {
                    setNotice("pendingSync" in result && result.pendingSync === true ? "Cancellation is saved on this kiosk. The cloud still needs this cancellation." : "This import was cancelled. Its rows are not waiting for review.");
                    setError("");
                  } else setError(result && "error" in result ? result.error : "The import was not cancelled.");
                });
              }}>Cancel import</Button> : null}
            </Panel>
          ))}
        </div>
      </AdminOnly>
    </AppFrame>
  );
}

export function ImportReview() {
  const params = useSearchParams();
  const { mode, imports, store } = usePreview();
  const [linkFor, setLinkFor] = useState<string | null>(null);
  const [linkProduct, setLinkProduct] = useState("");
  const job = (imports ?? []).find((item) => item.id === params.get("job"));
  if (mode !== "preview" && job) {
    const cancelled = job.status === "cancelled";
    return (
      <AppFrame>
        <AdminOnly>
          <PageIntro eyebrow="Import" title={job.file_name} text="A sale price is not a catalog price. Approving a draft leaves the price and barcode unset." />
          {cancelled ? <p className="mb-3 text-sm">This import was cancelled. Its rows are not waiting for review.</p> : null}
          {job.source_state === "reselect" ? <p className="mb-3 text-sm">Select the same file again. The saved copy is missing or does not match. The staged rows were kept.</p> : null}
          <div className="grid gap-2">
            {job.rows.map((row) => (
              <Panel key={row.id}>
                <h2 className="font-semibold">{row.name || "No name mapped"}</h2>
                <p className="text-sm">Row {row.rowNumber} · {row.matchStatus} · {row.reviewStatus}{row.note && !row.note.startsWith("possible:") ? ` · ${row.note}` : ""}</p>
                {row.name.startsWith("Incomplete:") ? <p className="text-sm">This draft is incomplete. The original identifier was kept.</p> : null}
                {row.matchStatus === "ambiguous" ? <p className="text-sm">This row needs a review. The identifiers do not agree.</p> : null}
                {row.note === "possible_duplicate" ? <p className="text-sm">This sale looks like another line. Both lines were kept.</p> : null}
                {row.note === "overlapping_transaction" ? <p className="text-sm">This transaction identifier already appeared. The line was kept for review.</p> : null}
                {row.note === "identity_incomplete" ? <p className="text-sm">Product identity history is incomplete. This row stays in review.</p> : null}
                {row.note === "rejected_draft" ? <p className="text-sm">This identifier was rejected before. The row stays in review.</p> : null}
                {!cancelled && row.reviewStatus === "pending" ? (
                  <div className="mt-2 grid gap-2">
                    <div className="flex flex-wrap gap-2">
                      {row.draftId && row.matchStatus === "draft" ? <Button type="button" onClick={() => store.reviewImport?.(row.id, "approve", row.draftId ?? undefined, row.recordVersion)}>Approve draft</Button> : null}
                      <Button type="button" tone="quiet" onClick={() => { setLinkFor(row.id); setLinkProduct(row.draftId ?? ""); }}>Link existing product</Button>
                      <Button type="button" tone="quiet" onClick={() => store.reviewImport?.(row.id, "reject", undefined, row.recordVersion)}>Reject</Button>
                    </div>
                    {linkFor === row.id ? (
                      <div className="grid gap-2">
                        <ProductPicker value={linkProduct} onChange={setLinkProduct} />
                        <Button type="button" onClick={() => store.reviewImport?.(row.id, "link", linkProduct || undefined, row.recordVersion)}>Save link</Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </Panel>
            ))}
          </div>
        </AdminOnly>
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Import" title="Sample mapping" text={sampleImport.disclaimer} />
        <p className="mb-3 text-sm font-semibold">{sampleImport.fileLabel}</p>
        <div className="max-w-full overflow-x-auto overscroll-x-contain">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead><tr>{sampleImport.headers.map((header) => <th key={header} className="px-2 py-2">{header}</th>)}<th>Match</th><th>Status</th></tr></thead>
            <tbody>
              {sampleImport.rows.map((row) => (
                <tr key={row.id} className="border-t border-line"><td className="px-2 py-3">{row.item}</td><td>{row.quantity || "—"}</td><td>{row.amount || "Amount not in sample"}</td><td>{row.match}</td><td>{row.status}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </AdminOnly>
    </AppFrame>
  );
}

export function PosUpdates() {
  const { posTasks, store, notice, mode } = usePreview();
  const [query, setQuery] = useState("");
  const visible = posTasks.filter((task) => task.productName.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="POS" title="POS updates required" text={mode === "preview" ? "Sylvia's Eatery does not change the POS. Marking a task done only updates this preview." : "Sylvia's Eatery does not change the POS. Marking a task done records that the register was updated by hand."} />
        <Field label="Find a product"><input className={controlClass} value={query} onChange={(event) => setQuery(event.target.value)} /></Field>
        {visible.length === 0 ? <StatusBlock title="No price tasks" text="Change a selling price and one task appears here." /> : null}
        <div className="grid gap-2">
          {visible.map((task) => (
            <Panel key={task.id}>
              <h2 className="font-semibold">{task.productName}</h2>
              <p className="text-sm">{task.oldPriceCentavos === null ? "Price not set" : formatPeso(task.oldPriceCentavos)} → {task.newPriceCentavos === null ? "Price not set" : formatPeso(task.newPriceCentavos)}</p>
              {task.at ? <p className="text-sm">{formatManila(task.at)}{task.actorName ? ` · ${task.actorName}` : ""}</p> : null}
              <Badge tone={task.done ? "sage" : "honey"}>{task.done ? (mode === "preview" ? "Marked done in preview" : "Marked done by hand") : "Waiting"}</Badge>
              {task.done ? null : <Button className="mt-3" onClick={() => store.completePosTask(task.id)}>{mode === "preview" ? "Mark done in preview" : "Mark done"}</Button>}
            </Panel>
          ))}
        </div>
        {notice ? <p className="mt-3 text-sm">{notice}</p> : null}
      </AdminOnly>
    </AppFrame>
  );
}

export function Restock() {
  const { products, restockChecked, store, mode } = usePreview();
  const [targetId, setTargetId] = useState(products[0]?.id ?? "");
  const [target, setTarget] = useState("");
  const rows = products.filter((product) => product.restockTarget !== null);
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Buying" title="Restock" text={mode === "preview" ? "Targets on development samples are fictional. A tick means purchased. It does not receive stock." : "A tick means purchased. It does not receive stock. The checkoff waits to sync, and a stale checkoff does not overwrite a newer one."} />
        {mode === "kiosk" ? (
          <form className="mb-3 grid max-w-xl gap-3" onSubmit={(event) => { event.preventDefault(); const amount = Number(target); if (targetId && Number.isInteger(amount)) void store.setRestockTarget?.(targetId, amount); }}>
            <Field label="Product"><select className={controlClass} value={targetId} onChange={(event) => setTargetId(event.target.value)}>{products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}</select></Field>
            <Field label="Reorder target"><input className={controlClass} inputMode="numeric" value={target} onChange={(event) => setTarget(event.target.value)} /></Field>
            <Button type="submit">Save target</Button>
          </form>
        ) : null}
        <div className="grid gap-2">
          {rows.map((product) => {
            const unknown = product.onHand === null;
            return (
              <label key={product.id} className="flex min-h-11 items-center justify-between gap-3 rounded-[22px] bg-paper px-3 py-3 ring-1 ring-line">
                <span>
                  <span className="block font-semibold">{product.name}</span>
                  <span className="text-sm text-ink">{mode === "preview" || product.origin === "sample" ? "Development sample" : "Shop record"} · target {product.restockTarget} pieces · {unknown ? "Count stock first" : `On hand ${product.onHand}`}</span>
                </span>
                <input className="h-6 w-6" type="checkbox" disabled={unknown} checked={Boolean(restockChecked[product.id])} onChange={() => store.toggleRestock(product.id)} aria-label={`Purchased ${product.name}`} />
              </label>
            );
          })}
        </div>
      </AdminOnly>
    </AppFrame>
  );
}

export function Closing() {
  const params = useSearchParams();
  const paramsError = useLoadState(params.get("state"));
  const { closing, store, notice, attendance, mode, openShiftCount } = usePreview();
  const [error, setError] = useState("");
  const [reopenReason, setReopenReason] = useState("");
  const open = openShiftCount > 0 || shiftState(attendance.events) !== "off";
  const done = [closing.posImported || closing.importSkipped, closing.pendingProductsNoted, closing.spoilageNoted, closing.shiftsChecked, closing.backupNoted].filter(Boolean).length;
  const pending = closing.pendingEvents ?? 0;
  const rejected = closing.rejectedEvents ?? 0;
  const closingLabel = closingSyncLabel(mode, closing);
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="End of day" title="Closing" text="Closing the day does not mean the shop is synced. Backup is not yet available." />
        <div className="mb-3 flex flex-wrap gap-2">
          <Badge tone={closing.dayClosed ? "sage" : "honey"}>{closing.dayClosed ? "Day closed" : "Day open"}</Badge>
          <Badge tone="terracotta">{closingLabel}</Badge>
          <Badge tone="line">{done} of 5 reviews</Badge>
        </div>
        {mode !== "preview" && (pending > 0 || rejected > 0) ? <p className="mb-3 text-sm">{pending} waiting · {rejected} rejected or in conflict.</p> : null}
        {open ? <p className="mb-3 text-sm">{mode === "preview" ? "Development sample still has an open shift. End it, or record an exception and a reason." : "An open shift is still on the clock. End it, or record an exception and a reason."}</p> : null}
        {paramsError.status === "loading" ? <StatusBlock title="Loading the checklist" text={mode === "preview" ? "Reading this preview." : "Reading the database."} /> : null}
        {paramsError.status === "error" ? <StatusBlock title="Closing did not load" text={mode === "preview" ? "This is a preview error." : "The checklist did not load."} action={<Button onClick={paramsError.retry}>Try again</Button>} /> : null}
        {paramsError.status === "ready" ? (
          <form className="grid max-w-xl gap-3" onSubmit={(event) => { event.preventDefault(); void Promise.resolve(store.finishClosing()).then((result) => setError(result.ok ? "" : result.error)); }}>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.posImported} onChange={(event) => store.setClosing({ posImported: event.target.checked, importSkipped: event.target.checked ? false : closing.importSkipped })} /> POS import reviewed</label>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.importSkipped} onChange={(event) => store.setClosing({ importSkipped: event.target.checked, posImported: event.target.checked ? false : closing.posImported })} /> POS import reviewed or skipped with a note</label>
            <Field label="Skip reason"><input className={controlClass} value={closing.skipReason} onChange={(event) => store.setClosing({ skipReason: event.target.value })} /></Field>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.pendingProductsNoted} onChange={(event) => store.setClosing({ pendingProductsNoted: event.target.checked })} /> Pending products noted</label>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.spoilageNoted} onChange={(event) => store.setClosing({ spoilageNoted: event.target.checked })} /> Spoilage noted</label>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.shiftsChecked} onChange={(event) => store.setClosing({ shiftsChecked: event.target.checked })} /> Open shifts checked</label>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.shiftException} onChange={(event) => store.setClosing({ shiftException: event.target.checked })} /> {mode === "preview" ? "Leave the sample shift open as an exception" : "Leave the open shift as an exception"}</label>
            <Field label="Exception reason"><input className={controlClass} value={closing.shiftExceptionReason} onChange={(event) => store.setClosing({ shiftExceptionReason: event.target.value })} /></Field>
            <label className="flex min-h-11 items-center gap-3 text-sm"><input className="h-6 w-6" type="checkbox" checked={closing.backupNoted} onChange={(event) => store.setClosing({ backupNoted: event.target.checked })} /> Backup noted for a later phase</label>
            <Field label="Note"><textarea className={controlClass} value={closing.note} onChange={(event) => store.setClosing({ note: event.target.value })} /></Field>
            {error ? <p className="text-sm text-terracotta">{error}</p> : null}
            {notice ? <p className="text-sm">{notice}</p> : null}
            <Button type="submit" disabled={closing.dayClosed}>Finish closing</Button>
            {closing.dayClosed ? (
              <>
                <Field label="Reason for reopening"><input className={controlClass} aria-label="Reason for reopening" value={reopenReason} onChange={(event) => setReopenReason(event.target.value)} /></Field>
                <Button type="button" tone="quiet" onClick={() => { void Promise.resolve(store.reopenClosing(reopenReason)).then((result) => setError(result.ok ? "" : result.error)); }}>Reopen day</Button>
              </>
            ) : null}
          </form>
        ) : null}
      </AdminOnly>
    </AppFrame>
  );
}

export function Reports() {
  const { movements, attendance, products, mode } = usePreview();
  const counts = ["receipt", "damage", "spoilage", "opening", "adjustment"].map((type) => ({ type, count: movements.filter((movement) => movement.type === type).length }));
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Reports" title="Session activity" text={mode === "preview" ? "These counts come from actions in this preview. There is no sales chart." : "These counts come from the database. There is no sales chart. On hand is not a sellable quantity."} />
        {movements.length === 0 && attendance.events.length === 0 ? <StatusBlock title="No session activity yet" text="Receive stock or clock in, then come back. An empty series is not shown as a chart." /> : null}
        {movements.length > 0 ? (
          <Panel className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={counts}><XAxis dataKey="type" /><YAxis allowDecimals={false} /><Bar dataKey="count" fill="#a84d2b" /></BarChart>
            </ResponsiveContainer>
          </Panel>
        ) : null}
        <p className="mt-3 text-sm">{mode === "preview" ? `${products.length} records in this preview` : `${products.length} shop records`} · {attendance.events.length} clock events</p>
      </AdminOnly>
    </AppFrame>
  );
}

export function Settings() {
  const { mode, store } = usePreview();
  const [message, setMessage] = useState("Backup is not connected.");
  const [password, setPassword] = useState("");
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Settings" title={mode === "android-admin" ? "This phone" : "This computer"} text={mode === "preview" ? "Backup and restore wait for a later phase. They cannot succeed in this preview." : mode === "android-admin" ? "Sign out clears this person's session. Pending shop work stays on this phone." : "Backup and restore wait for a later phase. They are not connected on this computer."} />
        {mode !== "preview" && mode !== "android-admin" ? (
          <Panel className="mb-3 grid max-w-xl gap-3">
            <h2 className="font-display text-2xl">Cloud password</h2>
            <p className="text-sm text-ink">This uses Supabase Auth. The app does not read the password hash. A password change is recorded by the server. Sign in again afterward. A recovery email that does not change the password does not advance the credential epoch.</p>
            <Field label="New password"><input className={controlClass} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
            <Button type="button" onClick={() => { store.changePassword(password); setPassword(""); }}>Change password</Button>
          </Panel>
        ) : null}
        {mode === "android-admin" ? (
          <Panel className="grid max-w-xl gap-3">
            <Button type="button" onClick={() => store.signOut()}>Sign out</Button>
          </Panel>
        ) : (
        <Panel className="grid max-w-xl gap-3">
          <p className="text-sm">{message}</p>
          <Button type="button" tone="quiet" onClick={() => setMessage("Not connected. Nothing was copied.")}>Back up</Button>
          <Button type="button" tone="quiet" onClick={() => setMessage("Not connected. Nothing was restored.")}>Restore</Button>
        </Panel>
        )}
      </AdminOnly>
    </AppFrame>
  );
}

function AdminPhoneConflict({ conflict, onOutcome }: { conflict: NonNullable<PreviewState["conflicts"]>[number]; onOutcome: (text: string) => void }) {
  const { store } = usePreview();
  const [reason, setReason] = useState("");
  return (
    <div className="grid gap-2 border-t border-line pt-3">
      <p className="text-sm font-semibold">Conflict waiting</p>
      <p className="text-sm">{conflictExplanation(conflict.reason)}</p>
      <p className="text-sm">Keeping the cloud stock releases the rejected sequence. The local change is discarded. A later count can record what is actually on the shelf.</p>
      <label className="grid gap-1 text-sm">Reason
        <input className="min-h-11 rounded-md border px-3" value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      <Button type="button" disabled={reason.trim() === ""} onClick={() => {
        void store.reconcileConflict?.(conflict.id, reason, "accept-remote").then((result) => {
          if (result) onOutcome(result.ok ? "The cloud stock was kept. The rejected local change was released." : result.error);
        });
      }}>Keep cloud stock</Button>
    </div>
  );
}

function ConflictCard({ conflict, onOutcome }: { conflict: NonNullable<PreviewState["conflicts"]>[number]; onOutcome: (text: string) => void }) {
  const { store } = usePreview();
  const [reason, setReason] = useState("");
  const [replacement, setReplacement] = useState("");
  const [confirmZero, setConfirmZero] = useState(false);
  const actions = conflictActions(conflict);
  const field = actions.correct ? conflictField(conflict.eventType) : null;
  const reasonReady = reason.trim() !== "";
  const correctReady = actions.correct && reasonReady && field !== null && replacementReady(field, replacement, confirmZero);
  const finish = (action: "correct" | "void" | "accept-remote" | "release-unversioned-import-review" | "refuse-unversioned-import-command") => {
    const value = field === "name"
      ? { name: replacement.trim() }
      : field === "price"
        ? { centavos: Number(replacement), confirm_zero: confirmZero }
        : field === "quantity"
          ? { quantity: Number(replacement) }
          : undefined;
    void store.reconcileConflict?.(conflict.id, reason, action, value).then((result) => {
      if (result) onOutcome(reconciliationOutcome(result, action));
    });
  };
  return (
    <div className="grid gap-2 border-t border-line pt-3">
      <p className="text-sm font-semibold">{conflict.recordName ?? "This record"}</p>
      <p className="text-sm">{conflictExplanation(conflict.reason)}</p>
      <p className="text-sm">This conflict stays held until the local records and the cloud sequence agree.</p>
      {conflict.localSummary ? <p className="text-sm">On this computer: {conflict.localSummary}</p> : null}
      {conflict.remoteSummary ? <p className="text-sm">In the cloud: {conflict.remoteSummary}</p> : null}
      <label className="grid gap-1 text-sm">Reason
        <input className="min-h-11 rounded-md border px-3" value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      {field === "name" ? (
        <label className="grid gap-1 text-sm">Replacement name
          <input className="min-h-11 rounded-md border px-3" value={replacement} onChange={(event) => setReplacement(event.target.value)} />
        </label>
      ) : null}
      {field === "price" ? (
        <label className="grid gap-1 text-sm">Replacement selling price in centavos
          <input className="min-h-11 rounded-md border px-3" inputMode="numeric" value={replacement} onChange={(event) => {
            if (event.target.value !== replacement) setConfirmZero(false);
            setReplacement(event.target.value);
          }} />
        </label>
      ) : null}
      {field === "price" && replacement.trim() === "0" ? (
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={confirmZero} onChange={(event) => setConfirmZero(event.target.checked)} />
          Confirm a zero selling price
        </label>
      ) : null}
      {field === "quantity" ? (
        <label className="grid gap-1 text-sm">Replacement quantity
          <input className="min-h-11 rounded-md border px-3" inputMode="numeric" value={replacement} onChange={(event) => setReplacement(event.target.value)} />
        </label>
      ) : null}
      <Button type="button" disabled={!correctReady} onClick={() => finish("correct")}>Correct the local record and retry</Button>
      <Button type="button" tone="quiet" disabled={!(actions.void && reasonReady)} onClick={() => finish("void")}>Reverse the local records for this void</Button>
      <Button type="button" tone="quiet" disabled={!(actions.accept && reasonReady)} onClick={() => finish("accept-remote")}>Apply the remote record</Button>
      <Button type="button" tone="quiet" disabled={!(actions.release && reasonReady)} onClick={() => finish("release-unversioned-import-review")}>Release the confirmed unversioned import review</Button>
    </div>
  );
}

export function SyncScreen() {
  const preview = usePreview();
  const [message, setMessage] = useState("Sync is not connected.");
  const [outcome, setOutcome] = useState("");
  if (preview.mode === "kiosk" || preview.mode === "android-admin") {
    const conflicts = preview.conflicts ?? [];
    return (
      <AppFrame>
        <AdminOnly>
          <PageIntro eyebrow="Sync" title="Sync" text={preview.mode === "android-admin" ? "Pending events stay on this phone until the cloud accepts them. A local change is not confirmed until synchronization succeeds." : "Pending events stay on this computer until the cloud accepts them. A void is not a completed stock change."} />
          <Panel className="grid max-w-xl gap-3">
            <p className="text-sm">{preview.syncBanner ?? "Saved on this computer. Events are waiting to sync."}</p>
            {preview.mode === "android-admin" && preview.notice && /Synchronization|sequence|refused/i.test(preview.notice) ? <p className="text-sm" role="status">{preview.notice}</p> : null}
            {outcome ? <p className="text-sm" role="status">{outcome}</p> : null}
            <Button type="button" onClick={() => { setOutcome(""); void preview.store.syncNow?.(); }}>Sync now</Button>
            {(preview.pendingEvents ?? []).length === 0 && conflicts.length === 0 ? <p className="text-sm text-ink">Nothing is waiting to sync.</p> : null}
            {(preview.pendingEvents ?? []).map((event, index) => (
              <p key={`${event.eventType}-${event.createdAt}-${index}`} className="text-sm">{event.status === "pending" ? "Waiting to sync" : event.status === "conflict" ? "Conflict" : "Not accepted"} · {event.eventType.replace("stock_", "").split("_").join(" ")}</p>
            ))}
            {preview.mode === "android-admin"
              ? conflicts.map((conflict) => (
                <AdminPhoneConflict key={`${conflict.id}:${conflict.eventId ?? ""}:${conflict.reason}`} conflict={conflict} onOutcome={setOutcome} />
              ))
              : conflicts.map((conflict) => (
                <ConflictCard key={`${conflict.id}:${conflict.eventId ?? ""}:${conflict.commandId ?? ""}:${conflict.reason}`} conflict={conflict} onOutcome={setOutcome} />
              ))}
          </Panel>
        </AdminOnly>
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      <AdminOnly>
        <PageIntro eyebrow="Sync" title="Sync" text="No shop data leaves this browser preview." />
        <Panel className="grid max-w-xl gap-3">
          <Badge tone="terracotta">Not synced</Badge>
          <p className="text-sm">{message}</p>
          <Button type="button" onClick={() => setMessage("Not connected. Nothing was sent or received.")}>Sync now</Button>
        </Panel>
      </AdminOnly>
    </AppFrame>
  );
}
