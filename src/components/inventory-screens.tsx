"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePreview } from "@/components/preview-provider";
import { AdminOnly, AppFrame, useLoadState } from "@/components/shell";
import { CategoryMark } from "@/components/category-mark";
import { ProductPhoto } from "@/components/product-photo";
import { ProductSaveFeedback, useReportSave } from "@/components/product-save-feedback";
import { ProductPhotoSheet } from "@/components/product-photo-sheet";
import { formatStockCount, screenActionNotice, stockAttentionClass, stockCardAttention, stockQuantityLabel } from "@/domain/android-admin-ui";
import { Pencil, Plus, Search, SlidersHorizontal, Tag, Truck, X } from "lucide-react";
import { Badge, Button, ConfirmDialog, Field, PageIntro, Panel, StatusBlock, controlClass } from "@/components/ui";
import { subscribeAndroidKeyboard } from "@/components/android-keyboard";
import { catalogCounts, searchProducts } from "@/domain/catalog";
import { formatPeso } from "@/domain/format";
import { isProductId, productSchema } from "@/domain/schemas";
import type { Product } from "@/domain/types";

function priceLabel(product: Product) {
  return product.sellingPriceCentavos === null ? "Price not set" : formatPeso(product.sellingPriceCentavos);
}

function unitLabel(product: Product, quantity = 2) {
  if (product.baseUnit === "gram") return "g";
  if (product.baseUnit === "milliliter") return "ml";
  return quantity === 1 ? "pc" : "pcs";
}

function handLabel(product: Product) {
  return stockQuantityLabel(product);
}

function stockTone(product: Product): "honey" | "sage" | "terracotta" | "line" {
  if (!product.trackingEnabled || product.onHand === null) return "line";
  if (product.onHand === 0) return "terracotta";
  if (product.restockTarget !== null && product.onHand <= product.restockTarget) return "honey";
  return "sage";
}

function expiringSoon(product: Product) {
  const today = manilaToday();
  return product.batches.some((batch) => batch.expiryOn && batch.expiryOn <= today && batch.quantityBase > 0);
}

function movementLabel(type: string) {
  const labels: Record<string, string> = {
    receipt: "Received",
    opening: "Opening count",
    count: "Count",
    damage: "Damage",
    spoilage: "Spoilage",
    supplier_return: "Supplier return",
    manual_removal: "Removed",
    reversal: "Reversal",
  };
  return labels[type] ?? type.split("_").join(" ");
}

function manilaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
}

function originLabel(product: Product) {
  if (product.origin === "database") return product.status === "draft" ? "Draft in the database" : "Shop record";
  if (product.origin === "sample") return "Development sample";
  if (product.origin === "local-draft") return product.reviewStatus === "needs_review" ? "Local draft · needs review" : "Local draft · unverified";
  return "Added in this preview";
}

const quickLabels: Record<string, string> = {
  "Canned goods": "Canned",
  "Cooking ingredients": "Cooking",
  Beverages: "Drinks",
  "Bottled beverages": "Bottled",
  "Instant noodles": "Noodles",
  "Snacks and chips": "Snacks",
  "Siopao and pastries": "Pastries",
  "Prepared food": "Meals",
  "Other and review": "Other",
};

function shelfColor(category: string | null) {
  switch (category) {
    case "Drinks":
    case "Beverages":
    case "Bottled beverages": return "sky";
    case "Snacks":
    case "Snacks and chips":
    case "Biscuits and sweets": return "peach";
    case "Cooking ingredients":
    case "Condiments":
    case "Rice": return "leaf";
    case "Instant noodles":
    case "Prepared food":
    case "Siopao and pastries": return "apricot";
    default: return "mango";
  }
}

export function InventoryList() {
  const params = useSearchParams();
  const load = useLoadState(params.get("state"));
  const { products, role, mode } = usePreview();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [kind, setKind] = useState("all");
  const [sort, setSort] = useState("name");
  const [view, setView] = useState<"grid" | "table">("grid");
  const [page, setPage] = useState(1);
  const categories = [...new Set(products.map((product) => product.category).filter(Boolean))] as string[];
  const visible = useMemo(() => {
    const rows = products.filter((product) => {
      const matchesQuery = `${product.name} ${product.category ?? ""} ${product.sku ?? ""} ${product.barcode ?? ""}`.toLowerCase().includes(query.trim().toLowerCase());
      const matchesCategory = category === "all" || product.category === category;
      const matchesKind = kind === "all"
        || (kind === "missing" ? product.sellingPriceCentavos === null || !product.category : false)
        || (kind === "uncounted" ? product.trackingEnabled && product.onHand === null : false)
        || (kind === "zero" ? product.trackingEnabled && product.onHand === 0 : false)
        || (kind === "low" ? product.trackingEnabled && product.onHand !== null && product.onHand > 0 && product.restockTarget !== null && product.onHand <= product.restockTarget : false)
        || (kind === "expiring" ? product.batches.some((batch) => batch.expiryOn && batch.expiryOn <= manilaToday() && batch.quantityBase > 0) : false)
        || (kind === "archived" ? product.status === "archived" : false)
        || (kind === "sample" || kind === "local-draft" ? product.origin === kind : false);
      const matchesStatus = kind === "archived" ? product.status === "archived" : product.status !== "archived";
      return matchesQuery && matchesCategory && matchesKind && matchesStatus;
    });
    rows.sort((left, right) => {
      if (sort === "price") return (left.sellingPriceCentavos ?? -1) - (right.sellingPriceCentavos ?? -1);
      return left.name.localeCompare(right.name);
    });
    return rows;
  }, [products, query, category, kind, sort]);
  const pageCount = Math.max(1, Math.ceil(visible.length / 24));
  const currentPage = Math.min(page, pageCount);
  const shown = visible.slice((currentPage - 1) * 24, currentPage * 24);
  const counts = catalogCounts(products);

  const statusFilters = [
    ["all", "All"],
    ["low", "Low stock"],
    ["zero", "Counted zero"],
    ["uncounted", "Not counted"],
    ["expiring", "Expiring"],
    ["missing", "Missing details"],
    ["archived", "Archived"],
  ] as const;

  return (
    <AppFrame>
      {mode === "android-admin" ? (
        <header className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h1 className="shop-rays font-display text-3xl font-semibold tracking-tight">Products</h1>
            <p className="mt-1 text-sm text-ink">{visible.length} {visible.length === 1 ? "product" : "products"}</p>
          </div>
          {role === "admin" ? <Link href="/inventory/new" className="inline-flex min-h-11 shrink-0 items-center rounded-full bg-terracotta px-3 text-sm font-semibold text-cream"><Plus size={17} aria-hidden="true" className="mr-1" />Add</Link> : null}
        </header>
      ) : (
        <>
          <PageIntro eyebrow="Shelf" title="Inventory" text={mode === "preview" ? "Development samples and local drafts are counted apart. A blank price or count stays unknown." : "Shop records come from the database. A blank price or count stays unknown. On hand is physical stock, not a sellable quantity."} />
          <p className="mb-3 text-sm">{mode === "preview" ? `${counts.drafts} local drafts · ${counts.samples} development samples · ${counts.session} added in this preview` : `${products.length} shop records. On hand is physical stock, not a sellable quantity.`}</p>
        </>
      )}
      {mode === "android-admin" ? (
        <div className="mb-4 grid gap-2">
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-ink" />
            <input className={`${controlClass} text-base pr-11 pl-10`} aria-label="Search products" placeholder="Search products" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
            {query.trim() ? (
              <button type="button" className="absolute top-1/2 right-1 min-h-11 min-w-11 -translate-y-1/2 rounded-full text-sm font-semibold text-terracotta" aria-label="Clear search" onClick={() => { setQuery(""); setPage(1); }}>
                <X aria-hidden="true" className="mx-auto h-4 w-4" />
              </button>
            ) : null}
          </div>
          {categories.length > 0 && (
            <>
            <div className="shop-category-heading"><strong>Categories</strong>{categories.length > 3 && <span>Swipe →</span>}</div>
            <div className="shop-categories" role="group" aria-label="Quick categories">
              {["all", ...categories.filter((item) => item !== "all")].map((item) => (
                <button key={item} type="button" aria-label={item === "all" ? "All" : item} aria-pressed={category === item}
                  onClick={() => { setCategory(item); setPage(1); }}>
                  {item === "all" ? <span className="shop-basket" aria-hidden="true" /> : <CategoryMark category={item} size="sm" />}
                  {item === "all" ? "All" : Object.hasOwn(quickLabels, item) && !categories.includes(quickLabels[item]) ? quickLabels[item] : item}
                </button>
              ))}
            </div>
            </>
          )}
          <details className="shop-filters">
            <summary><SlidersHorizontal aria-hidden="true" size={17} className="mr-2 inline" />Filters{category !== "all" ? " · " + category : ""}{kind !== "all" ? " · " + statusFilters.find(([key]) => key === kind)?.[1] : ""}</summary>
            <div className="grid grid-cols-2 gap-2">
            <select className={controlClass} aria-label="Category" value={category} onChange={(event) => { setCategory(event.target.value); setPage(1); }}>
              <option value="all">All categories</option>
              {categories.map((item) => <option key={item}>{item}</option>)}
            </select>
            <select className={controlClass} aria-label="Catalog filter" value={kind} onChange={(event) => { setKind(event.target.value); setPage(1); }}>
              {statusFilters.map(([value, label]) => <option key={value} value={value}>{label === "All" ? "All statuses" : label}</option>)}
            </select>
            </div>
          </details>
        </div>
      ) : (
      <div className="mb-4 flex max-w-full flex-wrap gap-2">
        <input className={`${controlClass} w-full min-w-0 sm:w-64`} aria-label="Search products" placeholder="Search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
        <select className={`${controlClass} w-full min-w-0 sm:w-48`} aria-label="Category" value={category} onChange={(event) => { setCategory(event.target.value); setPage(1); }}>
          <option value="all">All categories</option>
          {categories.map((item) => <option key={item}>{item}</option>)}
        </select>
        <select className={`${controlClass} w-full min-w-0 sm:w-48`} aria-label="Catalog filter" value={kind} onChange={(event) => { setKind(event.target.value); setPage(1); }}>
          <option value="all">All records</option>
          {mode === "preview" ? <option value="sample">Development samples</option> : null}
          {mode === "preview" ? <option value="local-draft">Local drafts</option> : null}
          <option value="missing">Missing details</option>
          <option value="uncounted">Not counted</option>
          <option value="zero">Counted zero</option>
          <option value="low">Low stock</option>
          <option value="expiring">Expiring</option>
          {role === "admin" ? <option value="archived">Archived</option> : null}
        </select>
        <select className={`${controlClass} w-full min-w-0 sm:w-40`} aria-label="Sort" value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="name">Name</option>
          <option value="price">Price</option>
        </select>
        <button type="button" className="min-h-11 rounded-full bg-paper px-3 text-sm font-semibold ring-1 ring-line" onClick={() => setView(view === "grid" ? "table" : "grid")}>
          {view === "grid" ? "Table view" : "Grid view"}
        </button>
        {role === "admin" ? <Link href="/inventory/new" className="inline-flex min-h-11 items-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">New product</Link> : null}
      </div>
      )}
      {load.status === "loading" ? <StatusBlock title="Loading the shelf" text={mode === "preview" ? "Reading the preview catalog." : "Reading the database."} /> : null}
      {load.status === "error" ? <StatusBlock title="The shelf did not load" text={mode === "preview" ? "This is a preview error. Nothing was lost." : "The database did not load. Nothing was changed."} action={<Button onClick={load.retry}>Try again</Button>} /> : null}
      {load.status === "ready" && visible.length === 0 ? mode === "android-admin" ? (
        <section className="shop-empty" role="status">
          <h2>{products.length === 0 ? "No products yet" : "Nothing matches"}</h2>
          {products.length === 0 ? <p>Products will appear here after a catalog update.</p> : (
            <>
              <p>Try another name or clear your filters.</p>
              <button type="button" onClick={() => { setQuery(""); setCategory("all"); setKind("all"); setPage(1); }}>Show all products</button>
            </>
          )}
        </section>
      ) : <StatusBlock title="Nothing matches" text="Try another name, or add a product. An empty search is not the same as zero stock." /> : null}
      {load.status === "ready" && mode === "android-admin" ? (
        <div className="sylvia-product-grid">
          {shown.map((product) => {
            const attention = stockCardAttention(product);
            const inStock = stockTone(product) === "sage" && product.status === "active" && (product.onHand ?? 0) > 0;
            return (
            <Link key={product.id} href={`/inventory/details?id=${product.id}`} data-shelf={shelfColor(product.category)} className="grid min-w-0 gap-2 rounded-[20px] bg-paper p-2">
              <ProductPhoto name={product.name} category={product.category} photoUri={product.photoUri} photoRemoved={product.photoRemoved} size="grid" />
              <span className="min-w-0 px-0.5 pb-1">
                <span className="block text-[0.92rem] leading-snug font-semibold break-words">{product.name}</span>
                {product.category ? <span className="mt-0.5 block text-[11px] text-ink">{product.category}</span> : null}
                <span className="mt-1 block font-display text-xl text-espresso">{priceLabel(product)}</span>
                <span className={product.trackingEnabled && product.onHand === null ? "shop-badge text-xs font-semibold" : "mt-0.5 block text-xs text-ink"}>{handLabel(product)}</span>
                {inStock ? <span className="shop-badge shop-available text-xs">In stock</span> : null}
                {attention ? <span className={`shop-badge mt-0.5 block text-xs font-semibold ${stockAttentionClass(attention)}`}>{attention}</span> : null}
              </span>
            </Link>
            );
          })}
        </div>
      ) : null}
      {load.status === "ready" && mode !== "android-admin" && view === "grid" ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((product) => (
            <Link key={product.id} href={`/inventory/details?id=${product.id}`} className="grid grid-cols-[auto_1fr] gap-3 rounded-[20px] bg-paper p-3 ring-1 ring-line">
              <CategoryMark category={product.category} />
              <span className="min-w-0">
                <span className="block font-semibold break-words">{product.name}</span>
                <span className="mt-0.5 block text-xs text-ink">{product.category ?? "Uncategorized"}{product.sku ? ` · ${product.sku}` : ""}</span>
                <span className="mt-1 flex max-w-full flex-wrap gap-1">
                  <Badge tone={product.sellingPriceCentavos === null ? "honey" : "sage"}>{priceLabel(product)}</Badge>
                  <Badge tone={stockTone(product)}>{handLabel(product)}</Badge>
                  {expiringSoon(product) ? <Badge tone="honey">Expiring</Badge> : null}
                </span>
                <span className="mt-1 block text-xs text-ink">{originLabel(product)}</span>
              </span>
            </Link>
          ))}
        </div>
      ) : null}
      {load.status === "ready" && mode !== "android-admin" && view === "table" ? (
        <div className="max-w-full overflow-x-auto overscroll-x-contain">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="text-xs tracking-wide text-ink uppercase">
              <tr><th className="px-3 py-2">Product</th><th>Price</th><th>On hand</th><th>Record</th></tr>
            </thead>
            <tbody>
              {shown.map((product) => (
                <tr key={product.id} className="border-t border-line">
                  <td className="px-3 py-3"><Link href={`/inventory/details?id=${product.id}`} className="font-semibold">{product.name}</Link><div className="text-ink">{product.category ?? "Uncategorized"}</div></td>
                  <td className="font-display text-lg">{priceLabel(product)}</td>
                  <td>{handLabel(product)}</td>
                  <td>{originLabel(product)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {pageCount > 1 ? (
        <div className="mt-3 flex gap-2">
          <Button tone="quiet" type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>Previous</Button>
          <span className="self-center text-sm">Page {currentPage} of {pageCount}</span>
          <Button tone="quiet" type="button" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)}>Next</Button>
        </div>
      ) : null}
      {role === "admin" && mode !== "android-admin" ? <ReviewQueue products={products.filter((product) => product.status === "draft" || product.sellingPriceCentavos === null || !product.category)} /> : null}
    </AppFrame>
  );
}

function ReviewQueue({ products }: { products: Product[] }) {
  if (products.length === 0) return null;
  return (
    <Panel className="mt-4">
      <h2 className="font-display text-2xl">Review</h2>
      <p className="mb-3 text-sm text-ink">Save a price, category, or note. Approving a draft keeps its source label and does not fill in a missing price or count.</p>
      <div className="grid gap-3">
        {products.map((product) => (
          <ReviewRow key={product.id} product={product} />
        ))}
      </div>
    </Panel>
  );
}

function ReviewRow({ product }: { product: Product }) {
  const { store } = usePreview();
  const [price, setPrice] = useState(product.sellingPriceCentavos === null ? "" : (product.sellingPriceCentavos / 100).toFixed(2));
  const [category, setCategory] = useState(product.category ?? "");
  const [reviewNote, setReviewNote] = useState(product.reviewNote ?? "");
  const [confirmZeroPrice, setConfirmZeroPrice] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="grid gap-2 rounded-2xl bg-cream p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void Promise.resolve(store.saveProduct({ name: product.name, category, reviewNote, sellingPrice: price, confirmZeroPrice }, product.id)).then((result) => {
          setError(result.ok ? "" : result.error);
        });
      }}
    >
      <span className="text-sm font-semibold break-words">{product.name}</span>
      <span className="text-xs text-ink">Source label: {product.sourceLabel}</span>
      {product.reviewHistory.length > 0 ? <span className="text-xs text-ink">{product.reviewHistory.length} earlier review {product.reviewHistory.length === 1 ? "note" : "notes"} kept</span> : null}
      <input className={controlClass} aria-label={`Category for ${product.name}`} value={category} onChange={(event) => setCategory(event.target.value)} />
      <input className={controlClass} aria-label={`Price for ${product.name}`} value={price} onChange={(event) => { setPrice(event.target.value); setConfirmZeroPrice(false); }} />
      <textarea className={controlClass} aria-label={`Review note for ${product.name}`} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} />
      <label className="flex min-h-11 items-center gap-2 text-sm"><input className="h-5 w-5" type="checkbox" checked={confirmZeroPrice} onChange={(event) => setConfirmZeroPrice(event.target.checked)} /> Confirm a zero selling price</label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit">Save</Button>
        {product.status === "draft" ? <Button type="button" tone="quiet" onClick={() => { void Promise.resolve(store.approveProduct(product.id)).then((result) => setError(result.ok ? "" : result.error)); }}>Approve draft</Button> : null}
      </div>
      {error ? <p className="text-sm text-terracotta">{error}</p> : null}
    </form>
  );
}

function AdminPhoneRecord({ product, history, embedded = false }: { product: Product; history: Array<{ id: string; type: string; quantityBase: number; note: string }>; embedded?: boolean }) {
  const { store } = usePreview();
  const [error, setError] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [reverseId, setReverseId] = useState<string | null>(null);
  const reversible = history.filter((movement) => movement.type !== "opening" && movement.type !== "adjustment");
  const body = (
    <>
      {embedded ? <h3 className="mt-4 font-display text-xl">Archive and reversals</h3> : <h2 className="font-display text-2xl">This phone</h2>}
      <p className="text-sm text-ink">SKU {product.sku ?? "Not assigned"}. Archive hides the product from ordinary stock work. A reversal stays pending until it syncs.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {product.status !== "archived" ? <Button type="button" tone="quiet" onClick={() => setArchiveOpen(true)}>Archive product</Button> : null}
        {product.status === "archived" ? <Button type="button" onClick={() => { void Promise.resolve(store.restoreProduct?.(product.id)).then((result) => setError(result && !result.ok ? result.error : "")); }}>Restore product</Button> : null}
      </div>
      {reversible.slice(0, 5).map((movement) => (
        <div key={movement.id} className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm">{movementLabel(movement.type)} · {formatStockCount(movement.quantityBase, product.baseUnit)} · {movement.note}</p>
          <Button type="button" tone="quiet" onClick={() => setReverseId(movement.id)}>Reverse</Button>
        </div>
      ))}
      {error ? <p className="mt-2 text-sm text-terracotta">{error}</p> : null}
      <ConfirmDialog open={archiveOpen} title="Archive this product?" text="Archived products stay in the records. They leave ordinary stock work until restored." confirmLabel="Archive product" onCancel={() => setArchiveOpen(false)} onConfirm={() => { setArchiveOpen(false); void Promise.resolve(store.archiveProduct?.(product.id)).then((result) => setError(result && !result.ok ? result.error : "")); }} />
      <ConfirmDialog open={reverseId !== null} title="Reverse this stock note?" text="The reversal stays on this phone until it syncs. It does not change the POS." confirmLabel="Reverse" onCancel={() => setReverseId(null)} onConfirm={() => { const id = reverseId; setReverseId(null); if (!id) return; void Promise.resolve(store.reverseMovement?.(id)).then((result) => setError(result && !result.ok ? result.error : "")); }} />
    </>
  );
  if (embedded) return <div className="mt-2">{body}</div>;
  return <Panel className="mt-3">{body}</Panel>;
}

function ShopRecord({ product, embedded = false }: { product: Product; embedded?: boolean }) {
  const { store, mode } = usePreview();
  const [cost, setCost] = useState(product.costCentavos == null ? "" : (product.costCentavos / 100).toFixed(2));
  const [confirmCost, setConfirmCost] = useState(false);
  const [alias, setAlias] = useState("");
  const [packFactor, setPackFactor] = useState(product.packFactor == null ? "" : String(product.packFactor));
  const [barcode, setBarcode] = useState(product.barcode ?? "");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  if (!store.setCost && !store.addAlias && !store.setUnit) return null;
  const phone = mode === "android-admin";
  const body = (
    <>
      {embedded ? null : <h2 className="font-display text-2xl">{phone ? "Administrator details" : "This computer"}</h2>}
      <p className="text-sm text-ink">{phone ? `SKU ${product.sku ?? "Not assigned"}. Buying cost, alias, pack factor, and barcode need a connection.` : `SKU ${product.sku ?? "Not assigned"}. Alias and pack factor stay on this computer. They are not waiting to synchronize. A cost change is saved for a later sync.`}</p>
      {product.priceHistory && product.priceHistory.length > 0 ? <ul className="mt-2 grid gap-1 text-sm">{product.priceHistory.map((row) => <li key={row.id}>{row.oldCentavos === null ? "Price not set" : formatPeso(row.oldCentavos)} → {row.newCentavos === null ? "Price not set" : formatPeso(row.newCentavos)}</li>)}</ul> : <p className="mt-2 text-sm">No selling-price history yet.</p>}
      <form className="mt-3 grid gap-2" onSubmit={(event) => {
        event.preventDefault();
        const cents = cost.trim() === "" ? null : Math.round(Number(cost) * 100);
        if (cents !== null && !Number.isInteger(cents)) { setError("Enter the cost in pesos."); return; }
        void Promise.resolve(store.setCost?.(product.id, cents, confirmCost)).then((result) => {
          if (!result) return;
          setError(result.ok ? "" : result.error);
          setNotice(result.ok ? (phone ? "Buying cost saved." : "Cost saved.") : "");
        });
      }}>
        <Field label={phone ? "Buying cost" : "Private cost"} hint="Leave blank when the cost is unknown. Zero needs confirmation."><input className={controlClass} aria-label={phone ? "Buying cost" : "Private cost"} value={cost} onChange={(event) => { setCost(event.target.value); setConfirmCost(false); }} /></Field>
        <label className="flex min-h-11 items-center gap-2 text-sm"><input className="h-5 w-5" type="checkbox" checked={confirmCost} onChange={(event) => setConfirmCost(event.target.checked)} /> Confirm a zero cost</label>
        <Button type="submit">{phone ? "Save buying cost" : "Save cost"}</Button>
      </form>
      <form className="mt-3 grid gap-2" onSubmit={(event) => {
        event.preventDefault();
        void Promise.resolve(store.addAlias?.(product.id, alias)).then((result) => {
          if (!result) return;
          setError(result.ok ? "" : result.error);
          setNotice(result.ok ? (mode === "android-admin" ? "Alias saved." : "Alias saved on this computer. It is not waiting to synchronize.") : "");
          if (result.ok) setAlias("");
        });
      }}>
        <Field label="Alias"><input className={controlClass} aria-label="Alias" value={alias} onChange={(event) => setAlias(event.target.value)} /></Field>
        <Button type="submit" tone="quiet">Save alias</Button>
      </form>
      <form className="mt-3 grid gap-2" onSubmit={(event) => {
        event.preventDefault();
        void Promise.resolve(store.setUnit?.(product.id, Number(packFactor))).then((result) => {
          if (!result) return;
          setError(result.ok ? "" : result.error);
          setNotice(result.ok ? (mode === "android-admin" ? "Pack factor saved." : "Pack factor saved on this computer. It is not waiting to synchronize.") : "");
        });
      }}>
        <Field label="Confirmed pack factor"><input className={controlClass} aria-label="Pack factor" inputMode="numeric" value={packFactor} onChange={(event) => setPackFactor(event.target.value)} /></Field>
        <Button type="submit" tone="quiet">Save unit</Button>
      </form>
      <form className="mt-3 grid gap-2" onSubmit={(event) => {
        event.preventDefault();
        void Promise.resolve(store.saveProduct({ name: product.name, category: product.category ?? "", reviewNote: product.reviewNote ?? "", sellingPrice: product.sellingPriceCentavos == null ? "" : (product.sellingPriceCentavos / 100).toFixed(2), barcode }, product.id)).then((result) => {
          setError(result.ok ? "" : result.error);
          setNotice(result.ok ? "Barcode saved." : "");
        });
      }}>
        <Field label="Barcode"><input className={controlClass} aria-label="Barcode" value={barcode} onChange={(event) => setBarcode(event.target.value)} /></Field>
        <Button type="submit" tone="quiet">Save barcode</Button>
      </form>
      {store.setTracking ? (
        <div className="mt-3">
          <Button type="button" tone="quiet" onClick={() => {
            void Promise.resolve(store.setTracking?.(product.id, !product.trackingEnabled)).then((result) => {
              if (!result) return;
              setError(result.ok ? "" : result.error);
              setNotice(result.ok ? (product.trackingEnabled ? "Tracking turned off." : "Tracking turned on.") : "");
            });
          }}>{product.trackingEnabled ? "Turn tracking off" : "Turn tracking on"}</Button>
        </div>
      ) : null}
      {product.aliases && product.aliases.length > 0 ? <p className="mt-2 text-sm">Aliases: {product.aliases.join(", ")}</p> : null}
      {notice ? <p className="mt-2 text-sm">{notice}</p> : null}
      {error ? <p className="mt-2 text-sm text-terracotta">{error}</p> : null}
    </>
  );
  if (embedded) return <div className="mt-2 grid gap-2">{body}</div>;
  return <Panel className="mt-3">{body}</Panel>;
}

export function ProductDetails() {
  const params = useSearchParams();
  const id = params.get("id");
  const { products, movements, role, mode, notice } = usePreview();
  const [photoOpen, setPhotoOpen] = useState(false);
  if (!isProductId(id)) {
    return <AppFrame><StatusBlock title="That product link is not valid" text="The id is missing or malformed." action={<Link href="/inventory" className="font-semibold text-terracotta">Back to inventory</Link>} /></AppFrame>;
  }
  const product = products.find((item) => item.id === id);
  if (!product) {
    return <AppFrame><StatusBlock title="No product uses that id" text="It may have been cleared when the page was reloaded." action={<Link href="/inventory" className="font-semibold text-terracotta">Back to inventory</Link>} /></AppFrame>;
  }
  const history = movements.filter((movement) => movement.productId === product.id);
  const attention = stockCardAttention(product);
  return (
    <AppFrame>
      {mode === "android-admin" ? (
        <header className="shop-detail mb-4">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-1">
            <Link href="/inventory" className="inline-flex min-h-11 items-center font-semibold text-terracotta">← Products</Link>
            {role === "admin" ? <ProductSaveFeedback id={product.id} /> : null}
          </div>
          <div className="relative">
            <ProductPhoto name={product.name} category={product.category} photoUri={product.photoUri} photoRemoved={product.photoRemoved} size="detail" />
            {role === "admin" ? (
              <button type="button" className="shop-edit-photo" onClick={() => setPhotoOpen(true)}>
                {product.photoUri ? "Edit photo" : "Add photo"}
              </button>
            ) : null}
          </div>
          <p className="mt-2 text-xs font-semibold text-terracotta">{product.category ?? "Uncategorized"}</p>
          <h1 className="shop-rays font-display">{product.name}</h1>
          <div className="shop-prices">
            <div><strong>{priceLabel(product)}</strong><span>Selling price</span></div>
            <div><strong>{handLabel(product)}</strong></div>
          </div>
          {attention ? <p className={`shop-badge text-sm font-semibold ${stockAttentionClass(attention)}`}>{attention}</p> : null}
        </header>
      ) : (
        <PageIntro eyebrow={product.category ?? "Uncategorized"} title={product.name} text={product.reviewNote || "No review note."} />
      )}
      {mode === "android-admin" ? (
        expiringSoon(product) ? <p className="mb-2 text-sm font-semibold text-amber">Expiring batch needs a decision.</p> : null
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2">
            <Badge tone={product.sellingPriceCentavos === null ? "honey" : "sage"}>{priceLabel(product)}</Badge>
            <Badge tone={stockTone(product)}>{handLabel(product)}</Badge>
            {role === "admin" && product.packFactor ? <Badge tone="line">Pack {product.packFactor}</Badge> : null}
            {expiringSoon(product) ? <Badge tone="honey">Expiring</Badge> : null}
            <Badge tone="line">{originLabel(product)}</Badge>
          </div>
          <p className="text-sm text-ink">{`On hand is physical quantity after a count. It is not sellable stock. ${product.sku ? `SKU ${product.sku}.` : "No SKU is assigned yet."} ${product.reviewNote ? `Review: ${product.reviewNote}` : ""}`}</p>
        </>
      )}
      {(mode === "android-admin" ? screenActionNotice(notice) : notice) ? <p className="mt-3 text-sm">{mode === "android-admin" ? screenActionNotice(notice) : notice}</p> : null}
      {mode === "android-admin" ? (
        <div className="mt-3 grid gap-2">
          <Link href="/stock/receive" className="inline-flex min-h-11 w-full items-center justify-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">{role === "staff" ? "Receive stock" : "Add stock"}</Link>
          <div className={role === "admin" ? "grid grid-cols-2 gap-2" : "grid"}>
            {role === "admin" ? <Link href={`/inventory/edit?id=${product.id}`} className="inline-flex min-h-11 items-center justify-center rounded-full bg-paper px-3 text-sm font-semibold ring-1 ring-line"><Pencil aria-hidden="true" size={16} className="mr-1.5 shrink-0" />Edit product</Link> : null}
            <Link href={`/price-check?id=${product.id}`} className="inline-flex min-h-11 items-center justify-center rounded-full bg-paper px-3 text-sm font-semibold ring-1 ring-line"><Tag aria-hidden="true" size={16} className="mr-1.5 shrink-0" />Price check</Link>
          </div>
        </div>
      ) : (
      <div className="mt-3 flex flex-wrap gap-2">
        {role === "admin" ? <Link href={`/inventory/edit?id=${product.id}`} className="inline-flex min-h-11 items-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Edit</Link> : null}
        <Link href={`/price-check?id=${product.id}`} className="inline-flex min-h-11 items-center rounded-full bg-paper px-4 text-sm font-semibold ring-1 ring-line">Price check</Link>
      </div>
      )}
      {mode === "android-admin" ? (
        <>
          <details className="mt-4 rounded-[20px] bg-paper p-3 ring-1 ring-line">
            <summary className="shop-disclosure min-h-11 cursor-pointer font-semibold"><Truck aria-hidden="true" size={23} className="text-terracotta" />Stock deliveries</summary>
            {product.batches.length === 0 ? <p className="mt-2 text-sm text-ink">No dated delivery yet. One date is not assumed for the whole product.</p> : null}
            <ul className="mt-2 grid gap-1 text-sm">{product.batches.map((batch) => <li key={batch.id}>{formatStockCount(batch.quantityBase, product.baseUnit)} · {batch.expiryOn ?? "No expiry entered"}</li>)}</ul>
          </details>
          <details className="mt-3 rounded-[20px] bg-paper p-3 ring-1 ring-line">
            <summary className="shop-disclosure min-h-11 cursor-pointer font-semibold"><span aria-hidden="true" className="shop-notes" />Recent stock notes</summary>
            {history.length === 0 ? <p className="mt-2 text-sm text-ink">No stock activity yet.</p> : null}
            <ul className="mt-2 grid gap-1 text-sm">{history.map((movement) => <li key={movement.id}>{movement.type === "receipt" ? "Added" : movementLabel(movement.type)} · {formatStockCount(movement.quantityBase, product.baseUnit)}{movement.note ? ` · ${movement.note}` : ""}</li>)}</ul>
          </details>
        </>
      ) : (
        <>
      <Panel className="mt-4">
        <h2 className="font-display text-xl">Receipt batches</h2>
        {product.batches.length === 0 ? <p className="mt-2 text-sm text-ink">{mode === "preview" ? "No dated receipt in this preview. One date is not assumed for the whole product." : "No dated receipt in the database. One date is not assumed for the whole product."}</p> : null}
        <ul className="mt-2 grid gap-1 text-sm">{product.batches.map((batch) => <li key={batch.id}>{batch.quantityBase} {unitLabel(product)} · {batch.expiryOn ?? "No expiry entered"}</li>)}</ul>
      </Panel>
      <Panel className="mt-3">
        <h2 className="font-display text-xl">Recent stock notes</h2>
        {history.length === 0 ? <p className="mt-2 text-sm text-ink">{mode === "preview" ? "No stock activity in this preview." : "No stock activity in the database."}</p> : null}
        <ul className="mt-2 grid gap-1 text-sm">{history.map((movement) => <li key={movement.id}>{movementLabel(movement.type)} · {movement.quantityBase}{movement.note ? ` · ${movement.note}` : ""}</li>)}</ul>
      </Panel>
        </>
      )}
      <ProductPhotoSheet product={product} open={photoOpen} onClose={() => setPhotoOpen(false)} />
      {role === "admin" && mode === "android-admin" ? (
        <details className="mt-3 rounded-[20px] bg-paper p-3 ring-1 ring-line">
          <summary className="min-h-11 cursor-pointer font-display text-lg font-semibold">Administrator details</summary>
          <ShopRecord product={product} embedded />
          <AdminPhoneRecord product={product} history={history} embedded />
        </details>
      ) : role === "admin" ? <ShopRecord product={product} /> : null}
    </AppFrame>
  );
}

export function ProductForm({ mode }: { mode: "new" | "edit" }) {
  const params = useSearchParams();
  const router = useRouter();
  const { products, store, role, mode: appModeName, sessionStatus } = usePreview();
  const id = params.get("id");
  const existing = mode === "edit" && isProductId(id) ? products.find((product) => product.id === id) : undefined;
  const [error, setError] = useState("");
  const reportSave = useReportSave();
  const [notice, setNotice] = useState("");
  const [confirmZeroPrice, setConfirmZeroPrice] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [focusedField, setFocusedField] = useState("");
  const [photoToken, setPhotoToken] = useState<string | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const productKey = existing?.id ?? "new";
  const [seenProduct, setSeenProduct] = useState(productKey);
  const [values, setValues] = useState({
    name: existing?.name ?? "",
    category: existing?.category ?? "",
    reviewNote: existing?.reviewNote ?? "",
    sellingPrice: existing?.sellingPriceCentavos == null ? "" : (existing.sellingPriceCentavos / 100).toFixed(2),
    barcode: existing?.barcode ?? "",
  });
  if (seenProduct !== productKey) {
    setSeenProduct(productKey);
    setConfirmZeroPrice(false);
    setValues({
      name: existing?.name ?? "",
      category: existing?.category ?? "",
      reviewNote: existing?.reviewNote ?? "",
      sellingPrice: existing?.sellingPriceCentavos == null ? "" : (existing.sellingPriceCentavos / 100).toFixed(2),
      barcode: existing?.barcode ?? "",
    });
  }
  useEffect(() => {
    if (appModeName !== "android-admin") return;
    return subscribeAndroidKeyboard(setKeyboardOpen);
  }, [appModeName]);
  if (role !== "admin") return <AppFrame><AdminOnly><span /></AdminOnly></AppFrame>;
  if (appModeName !== "preview" && sessionStatus === "loading") return <AppFrame><StatusBlock title="Checking the session" text="Reading the administrator session and the shop records." /></AppFrame>;
  if (mode === "edit" && !isProductId(id)) return <AppFrame><StatusBlock title="That product link is not valid" text="The id is missing or malformed." action={<Link href="/inventory">Back to inventory</Link>} /></AppFrame>;
  if (mode === "edit" && !existing) return <AppFrame><StatusBlock title="No product uses that id" text={appModeName === "preview" ? "Reload clears products created in this preview." : "That product is not in the database."} action={<Link href="/inventory">Back to inventory</Link>} /></AppFrame>;
  const compactForm = appModeName === "android-admin" && keyboardOpen;
  const saveLabel = appModeName === "preview" ? "Save in this preview" : appModeName === "android-admin" ? (mode === "edit" ? "Save changes" : "Save product") : "Save in the database";
  async function saveForm() {
    const parsed = productSchema.safeParse({ ...values, confirmZeroPrice });
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? "Check the form."); return; }
    setSaving(true);
    const saved = await Promise.resolve(store.saveProduct(parsed.data, existing?.id));
    if (!saved.ok) { setSaving(false); setError(saved.error); return; }
    if (photoToken && store.commitProductPhoto) {
      const photo = await store.commitProductPhoto(saved.id, photoToken);
      if (!photo.ok) {
        setSaving(false);
        setError(`The product was saved, but the photo was not attached. ${photo.error}`);
        router.push(`/inventory/details?id=${saved.id}`);
        return;
      }
      setPhotoToken(null);
    }
    setSaving(false);
    const message = mode === "edit" ? "Changes saved." : "Product saved.";
    if (appModeName === "android-admin") reportSave({ id: saved.id, message });
    else setNotice(message);
    router.push(`/inventory/details?id=${saved.id}`);
  }
  return (
    <AppFrame>
      {compactForm ? <h1 className="mb-2 pt-2 font-display text-2xl font-semibold">{mode === "new" ? "New product" : "Edit product"}</h1> : appModeName === "android-admin" ? <h1 className="mb-3 font-display text-3xl font-semibold">{mode === "new" ? "New product" : "Edit product"}</h1> : <PageIntro eyebrow="Product" title={mode === "new" ? "New product" : "Edit product"} text="Leave the price blank when you do not know it. Zero is a real price and needs confirmation." />}
      <form
        className={`grid max-w-xl ${appModeName === "android-admin" ? "gap-2" : "gap-3"} ${compactForm ? "pt-1" : ""}`}
        onFocusCapture={(event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          const label = target.closest("label")?.textContent?.trim() ?? "";
          setFocusedField(label);
        }}
        onSubmit={(event) => {
        event.preventDefault();
        void saveForm();
      }}>
        {appModeName === "android-admin" && !compactForm ? (
          <div className="mb-2 grid justify-items-center gap-2">
            <button
              type="button"
              className="shop-photo-target text-sm font-semibold text-terracotta"
              onClick={() => {
                setError("");
                void store.pickProductPhoto?.(existing?.id ?? "new").then((result) => {
                  if (!result) return;
                  if (!result.ok) { setError(result.error); return; }
                  if (result.cancelled) return;
                  if (photoToken) store.discardProductPhoto?.(photoToken);
                  setPhotoToken(result.token);
                  setPhotoPreview(result.previewUri);
                });
              }}
            >
              {photoPreview || existing?.photoUri ? (
                <ProductPhoto name={values.name || "New product"} category={values.category || null} photoUri={photoPreview ?? existing?.photoUri} photoRemoved={photoPreview ? false : existing?.photoRemoved} size="detail" />
              ) : <span className="shop-camera" aria-hidden="true" />}
              {photoPreview || existing?.photoUri ? "Change photo" : "Add photo"}
            </button>
            {photoPreview ? (
              <button type="button" className="min-h-11 text-sm font-semibold" onClick={() => { if (photoToken) store.discardProductPhoto?.(photoToken); setPhotoToken(null); setPhotoPreview(null); }}>
                Cancel photo
              </button>
            ) : null}
          </div>
        ) : null}
        {compactForm && mode === "edit" ? <p className="text-sm font-semibold">{values.name}</p> : null}
        {!compactForm || focusedField.startsWith("Product name") || (mode === "new" && focusedField === "") ? <Field label="Product name"><input className={controlClass} value={values.name} onChange={(event) => setValues({ ...values, name: event.target.value })} /></Field> : null}
        {!compactForm || focusedField.startsWith("Selling price") ? <Field label="Selling price" hint={compactForm ? undefined : "Leave blank for Price not set."}><input className={controlClass} inputMode="decimal" value={values.sellingPrice} onChange={(event) => { setValues({ ...values, sellingPrice: event.target.value }); setConfirmZeroPrice(false); }} /></Field> : null}
        {!compactForm || focusedField.startsWith("Category") ? <Field label="Category"><input className={controlClass} value={values.category} onChange={(event) => setValues({ ...values, category: event.target.value })} /></Field> : null}
        {appModeName === "android-admin" ? (
          <details className="rounded-[18px] bg-paper p-3 ring-1 ring-line">
            <summary className="min-h-11 cursor-pointer font-semibold">More product details</summary>
            <div className="mt-2 grid gap-2">
              {!compactForm || focusedField.includes("zero selling price") ? <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="h-5 w-5" checked={confirmZeroPrice} onChange={(event) => setConfirmZeroPrice(event.target.checked)} /> Confirm a zero selling price</label> : null}
              {(!compactForm || focusedField.startsWith("Barcode")) ? <Field label="Barcode" hint={compactForm ? undefined : "Leave blank if this product has no barcode."}><input className={controlClass} value={values.barcode} onChange={(event) => setValues({ ...values, barcode: event.target.value })} /></Field> : null}
              {!compactForm || focusedField.startsWith("Review note") ? <Field label="Review note"><textarea className={controlClass} value={values.reviewNote} onChange={(event) => setValues({ ...values, reviewNote: event.target.value })} /></Field> : null}
            </div>
          </details>
        ) : (
          <>
            {!compactForm || focusedField.includes("zero selling price") ? <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="h-5 w-5" checked={confirmZeroPrice} onChange={(event) => setConfirmZeroPrice(event.target.checked)} /> Confirm a zero selling price</label> : null}
            {!compactForm || focusedField.startsWith("Review note") ? <Field label="Review note"><textarea className={controlClass} value={values.reviewNote} onChange={(event) => setValues({ ...values, reviewNote: event.target.value })} /></Field> : null}
          </>
        )}
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        {notice ? <p className="text-sm text-sage">{notice}</p> : null}
        <div className={appModeName === "android-admin" ? "bg-cream py-2 pb-3" : undefined}>
          <Button type="submit" className="w-full" disabled={saving}>{saveLabel}</Button>
          {appModeName === "android-admin" && mode === "edit" ? <button type="submit" className="sr-only">Save product</button> : null}
        </div>
      </form>
    </AppFrame>
  );
}

export function PriceCheck() {
  const params = useSearchParams();
  const load = useLoadState(params.get("state"));
  const { products, role, mode, store } = usePreview();
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [byCode, setByCode] = useState(false);
  const [codeError, setCodeError] = useState("");
  const [picked, setPicked] = useState<string | null>(params.get("id"));
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const matches = searchProducts(products, query, role);
  const selected = products.find((product) => product.id === picked);
  const compactKeyboard = mode === "android-admin" && keyboardOpen;
  useEffect(() => { if (mode !== "android-admin") field.current?.focus(); }, [mode]);
  useEffect(() => {
    if (mode !== "android-admin") return;
    return subscribeAndroidKeyboard(setKeyboardOpen);
  }, [mode]);
  return (
    <AppFrame>
      {mode === "android-admin" ? (
        compactKeyboard ? <h1 className="mb-2 pt-2 font-display text-2xl font-semibold">Price check</h1> : (
        <header className="mb-3">
          <h1 className="font-display text-3xl font-semibold">Price check</h1>
        </header>
        )
      ) : (
        <PageIntro eyebrow="Counter" title="Price check" text="Several names can match. Choose the row you mean. Drafts stay off the staff checker." />
      )}
      {mode === "android-admin" && (
        <div className="shop-method" role="group" aria-label="Search by">
          <button type="button" aria-pressed={!byCode} onClick={() => { setByCode(false); setCodeError(""); }}>Name</button>
          <button type="button" aria-pressed={byCode} onClick={() => { setByCode(true); setQuery(""); setPicked(null); }}>Barcode</button>
        </div>
      )}
      {!byCode && <input ref={field} className={`${controlClass} mb-3 max-w-xl text-lg`} aria-label="Find a product" placeholder={mode === "android-admin" ? "Type a product name" : "Type a name or scan a barcode"} value={query} onChange={(event) => { setQuery(event.target.value); setPicked(null); }} onKeyDown={(event) => {
        if (event.key !== "Enter" || !store.lookupBarcode) return;
        event.preventDefault();
        void store.lookupBarcode(query.trim()).then((result) => { if (result.ok) setPicked(result.id); });
      }} />}
      {byCode ? (
        <form className="mb-3 grid max-w-xl gap-2" onSubmit={(event) => {
          event.preventDefault();
          const barcode = new FormData(event.currentTarget).get("barcode");
          if (typeof barcode !== "string" || !store.lookupBarcode) return;
          void store.lookupBarcode(barcode.trim()).then((result) => { if (result.ok) {
              setByCode(false);
              setCodeError("");
              setPicked(result.id);
              setQuery(result.name);
            } else setCodeError(result.error); });
        }}>
          <Field label="Type a barcode">
            <input name="barcode" className={controlClass} aria-label="Type a barcode" inputMode="numeric" required onChange={() => setCodeError("")} />
          </Field>
          {codeError && <p role="alert">{codeError}</p>}
          <Button type="submit" tone="quiet">Look up barcode</Button>
        </form>
      ) : null}
      {load.status === "loading" ? <StatusBlock title="Looking up the price" text={mode === "preview" ? "Reading this preview." : "Reading the database."} /> : null}
      {load.status === "error" ? <StatusBlock title="Price check failed" text="Try the lookup again." action={<Button onClick={load.retry}>Try again</Button>} /> : null}
      {load.status === "ready" && query.trim() && matches.length === 0 ? mode === "android-admin" ? (
        <section className="shop-empty" role="status"><h2>No matching product</h2><p>Try a shorter name or check the spelling.</p></section>
      ) : <StatusBlock title="No matching product" text="Nothing in this checker uses that name." /> : null}
      {load.status === "ready" && !byCode && !query.trim() && !selected && !compactKeyboard ? mode === "android-admin" ? (
        <section className="shop-empty shop-lookup"><h2>Ready for a name</h2><p>Type a product name to see its selling price.</p></section>
      ) : <StatusBlock title="Ready for a name" text={mode === "preview" ? "Search Sample crackers or Sample iced tea." : "Type a product name."} /> : null}
      {!byCode && (mode !== "android-admin" || !selected || compactKeyboard) ? (
      <div className="mb-3 grid gap-2">
        {matches.map((product) => (
          <button key={product.id} type="button" className={`min-h-11 text-left ${mode === "android-admin" ? "flex items-center gap-3 py-1" : "rounded-2xl bg-paper px-3 py-2 ring-1 ring-line"}`} onClick={() => setPicked(product.id)}>
            {mode === "android-admin" ? <ProductPhoto name={product.name} category={product.category} photoUri={product.photoUri} photoRemoved={product.photoRemoved} size="row" /> : null}
            <span>
              <span className="font-semibold">{product.name}</span>
              <span className="ml-2 text-sm text-ink">{product.category ?? "Uncategorized"} · {priceLabel(product)}</span>
            </span>
          </button>
        ))}
      </div>
      ) : null}
      {selected && !compactKeyboard ? (
        mode === "android-admin" ? (
          <section className="shop-price-card text-center" aria-live="polite">
            <div className="shop-ticket">
              <ProductPhoto name={selected.name} category={selected.category} photoUri={selected.photoUri} photoRemoved={selected.photoRemoved} size="hero" />
              <h2 className="font-display text-3xl">{selected.name}</h2>
              <p className="font-display" data-length={priceLabel(selected).length > 10 ? "long" : "short"}>{priceLabel(selected)}</p>
            </div>
            <button type="button" className="min-h-11 text-sm font-semibold text-terracotta" onClick={() => { setPicked(null); setQuery(""); field.current?.focus(); }}><Search aria-hidden="true" size={19} />Search again</button>
          </section>
        ) : (
        <Panel className="max-w-xl">
          <p className="text-sm text-ink">{selected.category ?? "Uncategorized"} · {originLabel(selected)}</p>
          <h2 className="font-display text-3xl">{selected.name}</h2>
          <p className="mt-3 font-display text-5xl leading-none sm:text-6xl">{selected.sellingPriceCentavos === null ? "Price not set" : formatPeso(selected.sellingPriceCentavos)}</p>
          <p className="mt-3 text-sm">{handLabel(selected)}</p>
        </Panel>
        )
      ) : null}
    </AppFrame>
  );
}
