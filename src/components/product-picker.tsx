"use client";

import { useMemo, useState } from "react";
import { usePreview } from "@/components/preview-provider";
import { ProductPhoto } from "@/components/product-photo";
import { controlClass } from "@/components/ui";
import { formatStockCount } from "@/domain/android-admin-ui";
import type { Product } from "@/domain/types";

export function stockLabel(product: Product, androidAdmin = false) {
  if (!product.trackingEnabled) return "Tracking off";
  if (product.onHand === null) return "Not counted";
  return androidAdmin ? `On hand: ${formatStockCount(product.onHand, product.baseUnit)}` : `On hand: ${product.onHand}`;
}

export function ProductPicker({ value, onChange, compact = false }: { value: string; onChange: (id: string) => void; compact?: boolean }) {
  const { products, role, mode } = usePreview();
  const [query, setQuery] = useState("");
  const selected = products.find((product) => product.id === value);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return products
      .filter((product) => product.status !== "archived" && product.trackingEnabled)
      .filter((product) => role === "admin" || product.origin !== "local-draft")
      .filter((product) => !needle || product.name.toLowerCase().includes(needle))
      .slice(0, 5);
  }, [products, query, role]);
  const showMatches = mode === "android-admin" ? compact || !selected || Boolean(query.trim()) : true;

  return (
    <div className="grid gap-2">
      <input
        className={controlClass}
        aria-label="Find a stock product"
        placeholder="Type a product name"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {showMatches ? (
      <div className="grid gap-1" role="listbox" aria-label="Matching products">
        {(compact ? matches.slice(0, 3) : matches).map((product) => (
          <button
            key={product.id}
            type="button"
            className={`min-h-11 rounded-2xl px-3 text-left text-sm ${product.id === value ? "bg-blush ring-1 ring-terracotta" : "bg-paper ring-1 ring-line"} ${mode === "android-admin" ? "flex items-center gap-3 py-2" : ""}`}
            onClick={() => { onChange(product.id); setQuery(""); }}
          >
            {mode === "android-admin" ? <ProductPhoto name={product.name} category={product.category} photoUri={product.photoUri} photoRemoved={product.photoRemoved} size="row" /> : null}
            <span>
              <span className="font-semibold">{product.name}</span>
              {compact ? null : <span className="mt-0.5 block text-ink">{stockLabel(product, mode === "android-admin")}{product.origin === "sample" ? " · Development sample" : product.status === "draft" ? " · Draft" : ""}</span>}
            </span>
          </button>
        ))}
        {matches.length === 0 ? <p className="text-sm text-ink">No product matches that name.</p> : null}
      </div>
      ) : null}
      {selected && !compact && mode !== "android-admin" ? <p className="text-sm">Selected: {selected.name}. {stockLabel(selected)}. Unit: {selected.baseUnit === "gram" ? "gram" : selected.baseUnit === "milliliter" ? "milliliter" : "piece"}. This is on hand, not sellable stock.</p> : null}
    </div>
  );
}
