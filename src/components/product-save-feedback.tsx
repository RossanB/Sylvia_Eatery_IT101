"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

type Save = { id: string; message: string };
const SavedProduct = createContext<Save | null>(null);
const ReportSave = createContext<(save: Save) => void>(() => {});

// Bridge the form-to-details navigation without putting a success flag in the URL.
export function ProductSaveProvider({ children }: { children: ReactNode }) {
  const [saved, setSaved] = useState<Save | null>(null);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(null), 4500);
    return () => window.clearTimeout(timer);
  }, [saved]);

  return (
    <ReportSave.Provider value={setSaved}>
      <SavedProduct.Provider value={saved}>{children}</SavedProduct.Provider>
    </ReportSave.Provider>
  );
}

export function useReportSave() {
  return useContext(ReportSave);
}

export function ProductSaveFeedback({ id }: { id: string }) {
  const saved = useContext(SavedProduct);
  return saved?.id === id ? <span role="status" className="shop-saved">{saved.message}</span> : null;
}
