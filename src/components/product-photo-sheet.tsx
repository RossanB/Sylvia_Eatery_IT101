"use client";

import { useState } from "react";
import { demoProductPhoto } from "@/data/demo-product-photos";
import { ProductPhoto } from "@/components/product-photo";
import { Button } from "@/components/ui";
import type { Product } from "@/domain/types";
import { usePreview } from "@/components/preview-provider";

export function ProductPhotoSheet({
  product,
  open,
  onClose,
}: {
  product: Product;
  open: boolean;
  onClose: () => void;
}) {
  const { store, mode } = usePreview();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  if (!open || mode !== "android-admin") return null;

  const original = demoProductPhoto(product.name);
  const choose = async (source?: "original") => {
    setError("");
    setBusy(true);
    try {
      const result = await store.pickProductPhoto?.(product.id, source);
      if (!result?.ok) { setError(result?.error ?? "Photo unavailable."); return; }
      if (!result.cancelled) {
        setToken(result.token);
        setPreviewUri(result.previewUri);
      }
    } finally {
      setBusy(false);
    }
  };
  const resetPreview = () => {
    if (token) store.discardProductPhoto?.(token);
    setToken(null);
    setPreviewUri(null);
  };

  return (
    <div className="fixed inset-0 z-50 grid content-end bg-espresso/35 p-3 pb-[calc(var(--sylvia-safe-bottom)+0.75rem)]" role="presentation" onClick={() => { if (!busy) { resetPreview(); onClose(); } }}>
      <div
        className="grid max-h-[85dvh] gap-3 overflow-y-auto rounded-[24px] bg-paper p-4 ring-1 ring-line"
        role="dialog"
        aria-modal="true"
        aria-label={`Photo for ${product.name}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-2xl">Product photo</h2>
            <p className="mt-1 text-sm text-ink">{product.name}</p>
          </div>
          <button disabled={busy} type="button" className="min-h-11 rounded-full px-3 text-sm font-semibold" onClick={() => { resetPreview(); onClose(); }}>Close</button>
        </div>
        <div className="grid justify-items-center gap-2">
          <ProductPhoto
            name={product.name}
            category={product.category}
            photoUri={previewUri ?? product.photoUri}
            photoRemoved={previewUri ? false : product.photoRemoved}
            size="detail"
          />
          {previewUri ? <p className="text-sm text-ink">Preview before saving on this phone.</p> : null}
        </div>
        {error ? <p className="text-sm text-terracotta">{error}</p> : null}
        <div className="grid gap-2">
          {!previewUri ? (
            <>
              <Button
                type="button"
                disabled={busy}
                onClick={() => choose()}
              >
                {product.photoUri ? "Choose another photo" : "Add photo"}
              </Button>
              {original && product.photoUri !== original ? (
                <Button type="button" tone="quiet" disabled={busy} onClick={() => choose("original")}>
                  Use original photo
                </Button>
              ) : null}
              {product.photoUri ? (
                <Button
                  type="button"
                  tone="quiet"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setBusy(true);
                    void store.removeProductPhoto?.(product.id).then((result) => {
                      setBusy(false);
                      if (!result?.ok) { setError(result?.error ?? "The photo could not be removed."); return; }
                      onClose();
                    });
                  }}
                >
                  Remove photo
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <Button
                type="button"
                disabled={busy || !token}
                onClick={() => {
                  if (!token) return;
                  setError("");
                  setBusy(true);
                  void store.commitProductPhoto?.(product.id, token).then((result) => {
                    setBusy(false);
                    if (!result?.ok) { setError(result?.error ?? "The photo could not be saved."); return; }
                    setToken(null);
                    setPreviewUri(null);
                    onClose();
                  });
                }}
              >
                Save photo
              </Button>
              <Button type="button" tone="quiet" disabled={busy} onClick={() => { resetPreview(); setError(""); }}>
                Cancel preview
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}