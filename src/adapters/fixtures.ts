import type { PrivateDraft, Product } from "@/domain/types";

export const sampleProducts: Product[] = [
  {
    id: "sample-crackers",
    sourceLabel: "Sample crackers",
    name: "Sample crackers",
    category: "Snacks and chips",
    status: "active",
    reviewNote: "Development sample. Not a shop product.",
    reviewHistory: [],
    sellingPriceCentavos: null,
    onHand: null,
    trackingEnabled: true,
    restockTarget: 12,
    batches: [],
    baseUnit: "piece",
    reviewStatus: null,
    origin: "sample",
  },
  {
    id: "sample-iced-tea",
    sourceLabel: "Sample iced tea",
    name: "Sample iced tea",
    category: "Drinks",
    status: "active",
    reviewNote: "Development sample. Not a shop product.",
    reviewHistory: [],
    sellingPriceCentavos: null,
    onHand: null,
    trackingEnabled: true,
    restockTarget: 6,
    batches: [],
    baseUnit: "piece",
    reviewStatus: null,
    origin: "sample",
  },
  {
    id: "sample-siopao",
    sourceLabel: "Sample siopao",
    name: "Sample siopao",
    category: "Siopao and pastries",
    status: "draft",
    reviewNote: "Development sample waiting for review.",
    reviewHistory: [],
    sellingPriceCentavos: null,
    onHand: null,
    trackingEnabled: true,
    restockTarget: null,
    batches: [],
    baseUnit: "piece",
    reviewStatus: null,
    origin: "sample",
  },
];

export function draftsToProducts(drafts: PrivateDraft[]): Product[] {
  return drafts.map((draft) => ({
    id: `draft:${draft.draftId}`,
    sourceLabel: draft.sourceLabel,
    name: draft.sourceLabel,
    category: draft.suggestedCategory || null,
    status: "draft",
    reviewStatus: draft.status,
    reviewNote: draft.reviewNote || null,
    reviewHistory: [],
    sellingPriceCentavos: null,
    onHand: null,
    trackingEnabled: true,
    restockTarget: null,
    batches: [],
    baseUnit: "piece",
    origin: "local-draft",
  }));
}

export const sampleImport = {
  fileLabel: "Development sample file",
  disclaimer: "These columns are made up for the preview. They are not a POS export.",
  headers: ["Item name", "Quantity", "Line amount"],
  rows: [
    {
      id: "row-1",
      item: "Sample crackers",
      quantity: "2",
      amount: "",
      match: "One possible match",
      status: "Matched to a sample",
    },
    {
      id: "row-2",
      item: "Sample twin snack",
      quantity: "1",
      amount: "",
      match: "Two possible matches",
      status: "Needs a person",
    },
    {
      id: "row-3",
      item: "New sample candy",
      quantity: "",
      amount: "",
      match: "No match",
      status: "Staged as a draft",
    },
  ],
};

export const restockSamples = [
  { id: "restock-crackers", name: "Sample crackers", target: "12 pieces", sellable: "Not counted" },
  { id: "restock-tea", name: "Sample iced tea", target: "6 pieces", sellable: "Not counted" },
];
