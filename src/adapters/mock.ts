import { privateCatalog } from "@/data/empty-catalog";
import { draftsToProducts, sampleProducts } from "./fixtures";
import { createPreviewStore } from "./preview-store";
import type { Repository } from "./types";

const products = [...draftsToProducts(privateCatalog), ...sampleProducts].map((product) => ({ ...product }));

export const previewStore = createPreviewStore(products);

export function getRepository(): Repository {
  return previewStore;
}
