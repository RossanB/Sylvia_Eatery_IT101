import { describe, expect, it } from "vitest";
import { currentShiftMinutes, searchProducts, shiftState, workedMinutes } from "@/domain/catalog";
import { MAX_QUANTITY } from "@/domain/schemas";
import type { Product } from "@/domain/types";
import { sampleProducts } from "./fixtures";
import { createPreviewStore } from "./preview-store";

function store() {
  return createPreviewStore(sampleProducts.map((product) => ({ ...product, batches: [...product.batches] })));
}

describe("preview store", () => {
  it("keeps a receipt off the shelf until the first count", () => {
    const preview = store();
    const result = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 4, note: "Delivery" });
    expect(result.ok).toBe(true);
    const product = preview.getState().products.find((item) => item.id === "sample-crackers");
    expect(product?.onHand).toBeNull();
    expect(product?.batches).toHaveLength(1);
    preview.countProduct("sample-crackers", 2);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(2);
  });

  it("sets a confirmed zero count apart from not counted", () => {
    const preview = store();
    expect(preview.countProduct("sample-crackers", 0).ok).toBe(false);
    preview.countProduct("sample-crackers", 0, { confirmZero: true });
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(0);
  });

  it("lets staff post the first count and holds a later difference", () => {
    const preview = store();
    preview.setRole("staff");
    expect(preview.countProduct("sample-crackers", 4).ok).toBe(true);
    const pending = preview.countProduct("sample-crackers", 1);
    expect(pending.ok && pending.pending).toBe(true);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
    expect(preview.getState().stocktakes[0]?.status).toBe("pending");
  });

  it("marks a count stale after stock leaves and returns", () => {
    const preview = store();
    preview.countProduct("sample-crackers", 4);
    preview.setRole("staff");
    preview.countProduct("sample-crackers", 9);
    const submission = preview.getState().stocktakes[0];
    preview.setRole("admin");
    preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 1, note: "Extra" });
    preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "Dropped" });
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
    const review = preview.reviewStocktake(submission!.id, "approved");
    expect(review.ok).toBe(false);
    expect(preview.getState().stocktakes[0]?.status).toBe("stale");
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
  });

  it("rejects blank-sized quantities and a repeated submission", () => {
    const preview = store();
    expect(preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 0, note: "None" }).ok).toBe(false);
    expect(preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 1.5, note: "Half" }).ok).toBe(false);
    const once = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Box", submissionId: "same" });
    const twice = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Box", submissionId: "same" });
    expect(once.ok && twice.ok && twice.duplicate).toBe(true);
    expect(preview.getState().movements).toHaveLength(1);
  });

  it("writes one POS task when a price changes and blocks staff", () => {
    const preview = store();
    preview.setRole("staff");
    expect(preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "", sellingPrice: "15" }, "sample-crackers").ok).toBe(false);
    preview.setRole("admin");
    expect(preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "", sellingPrice: "0" }, "sample-crackers").ok).toBe(false);
    preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "", sellingPrice: "15" }, "sample-crackers");
    expect(preview.getState().posTasks).toHaveLength(1);
    expect(preview.getState().posTasks[0]?.done).toBe(false);
  });

  it("blocks staff from supplier returns and disabled tracking", () => {
    const preview = store();
    preview.countProduct("sample-crackers", 3);
    preview.setTracking("sample-crackers", false);
    expect(preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "Broken" }).ok).toBe(false);
    preview.setTracking("sample-crackers", true);
    preview.setRole("staff");
    expect(preview.postMovement({ productId: "sample-crackers", type: "supplier_return", quantity: 1, note: "Return" }).ok).toBe(false);
  });

  it("closes the day only when every review is done", () => {
    const preview = store();
    preview.clock("in", "2026-12-16T01:00:00.000Z");
    expect(preview.finishClosing().ok).toBe(false);
    preview.setClosing({
      importSkipped: true,
      skipReason: "No file today",
      pendingProductsNoted: true,
      spoilageNoted: true,
      shiftsChecked: true,
      shiftException: true,
      shiftExceptionReason: "Sample still on duty",
      backupNoted: true,
    });
    expect(preview.finishClosing().ok).toBe(true);
    expect(preview.getState().closing.dayClosed).toBe(true);
    expect(preview.setClosing({ note: "later" }).ok).toBe(false);
  });

  it("keeps an open break out of worked time and preserves a correction", () => {
    const preview = store();
    preview.clock("in", "2026-12-16T01:00:00.000Z");
    preview.toggleBreak("2026-12-16T02:00:00.000Z");
    expect(shiftState(preview.getState().attendance.events)).toBe("break");
    expect(workedMinutes(preview.getState().attendance.events, Date.parse("2026-12-16T03:00:00.000Z"))).toBe(60);
    expect(preview.clock("out", "2026-12-16T03:00:00.000Z").ok).toBe(false);
    preview.setRole("staff");
    expect(preview.correctShift("Closed by admin").ok).toBe(false);
    preview.setRole("admin");
    expect(preview.correctShift("Closed by admin", "2026-12-16T03:00:00.000Z").ok).toBe(true);
    const kinds = preview.getState().attendance.events.map((event) => event.kind);
    expect(kinds).toContain("in");
    expect(kinds).toContain("break-start");
    expect(kinds).toContain("correction");
    expect(shiftState(preview.getState().attendance.events)).toBe("off");
  });

  it("returns every price match and skips drafts for staff", () => {
    const products = sampleProducts;
    expect(searchProducts(products, "sample", "admin").length).toBe(3);
    expect(searchProducts(products, "sample", "staff").map((product) => product.id)).toEqual(["sample-crackers", "sample-iced-tea"]);
    expect(searchProducts(products, "sample crackers", "staff")[0]?.id).toBe("sample-crackers");
  });

  it("does not expose adjustment and rejects staff closing changes", () => {
    const preview = store();
    preview.countProduct("sample-crackers", 4);
    expect("applyAdjustment" in preview).toBe(false);
    for (const type of ["adjustment", "opening", "verification"] as const) {
      expect(preview.postMovement({ productId: "sample-crackers", type, quantity: 1, note: "Force" }).ok).toBe(false);
    }
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
    preview.setRole("staff");
    const closing = preview.getState().closing;
    expect(preview.setClosing({ note: "staff note", dayClosed: true }).ok).toBe(false);
    expect(preview.finishClosing().ok).toBe(false);
    expect(preview.getState().closing).toEqual(closing);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
  });

  it("applies identical deliveries only when their operation ids differ", () => {
    const preview = store();
    const first = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Box", submissionId: "receipt-a" });
    const retry = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Box", submissionId: "receipt-a" });
    const second = preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Box", submissionId: "receipt-b" });
    expect(first.ok && retry.ok && retry.duplicate && second.ok && !second.duplicate).toBe(true);
    expect(preview.getState().movements.filter((movement) => movement.type === "receipt")).toHaveLength(2);
    preview.countProduct("sample-crackers", 4);
    const removal = preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "Box", submissionId: "remove-a" });
    const removalRetry = preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "Box", submissionId: "remove-a" });
    const removalAgain = preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "Box", submissionId: "remove-b" });
    expect(removal.ok && removalRetry.ok && removalRetry.duplicate && removalAgain.ok).toBe(true);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(2);
  });

  it("rejects overflow, blank reasons, and a bad expiry without changing stock", () => {
    const preview = store();
    preview.countProduct("sample-crackers", MAX_QUANTITY - 1);
    const before = preview.getState().inventoryRevision;
    expect(preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 2, note: "Too many" }).ok).toBe(false);
    expect(preview.postMovement({ productId: "sample-crackers", type: "damage", quantity: 1, note: "   " }).ok).toBe(false);
    expect(preview.postMovement({ productId: "sample-crackers", type: "receipt", quantity: 1, note: "Dated", expiryOn: "2026-02-31" }).ok).toBe(false);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(MAX_QUANTITY - 1);
    expect(preview.getState().inventoryRevision).toBe(before);
  });

  it("requires an explicit zero price and keeps a stale confirmation from forcing zero", () => {
    const preview = store();
    expect(preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "", sellingPrice: "0" }, "sample-crackers").ok).toBe(false);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.sellingPriceCentavos).toBeNull();
    expect(preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "", sellingPrice: "0", confirmZeroPrice: true }, "sample-crackers").ok).toBe(true);
    expect(preview.saveProduct({ name: "Sample crackers", category: "Snacks and chips", reviewNote: "Kept", sellingPrice: "15", confirmZeroPrice: true }, "sample-crackers").ok).toBe(true);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.sellingPriceCentavos).toBe(1500);
  });

  it("approves a draft without inventing price or count and then shows it to staff", () => {
    const draft: Product = {
      ...sampleProducts[0],
      id: "draft:printed",
      sourceLabel: "Printed crackers",
      name: "Printed crackers",
      status: "draft",
      origin: "local-draft",
      reviewStatus: "unverified",
      reviewNote: "Check the photo",
      reviewHistory: [],
      sellingPriceCentavos: null,
      onHand: null,
      restockTarget: null,
    };
    const archived: Product = { ...draft, id: "draft:old", status: "archived", name: "Old crackers" };
    const preview = createPreviewStore([draft, archived]);
    expect(searchProducts(preview.getState().products, "crackers", "staff")).toHaveLength(0);
    preview.setRole("staff");
    expect(preview.approveProduct(draft.id).ok).toBe(false);
    preview.setRole("admin");
    expect(preview.approveProduct(archived.id).ok).toBe(false);
    expect(preview.approveProduct(draft.id).ok).toBe(true);
    const approved = preview.getState().products.find((item) => item.id === draft.id);
    expect(approved?.status).toBe("active");
    expect(approved?.sourceLabel).toBe("Printed crackers");
    expect(approved?.reviewNote).toBe("Check the photo");
    expect(approved?.sellingPriceCentavos).toBeNull();
    expect(approved?.onHand).toBeNull();
    expect(approved?.reviewHistory.at(-1)?.note).toBe("Approved in this preview.");
    expect(searchProducts(preview.getState().products, "printed", "staff").map((item) => item.id)).toEqual([draft.id]);
    expect(searchProducts(preview.getState().products, "old", "staff")).toHaveLength(0);
  });

  it("rejects an approval after tracking is turned off and rejects a bad clock time", () => {
    const preview = store();
    preview.countProduct("sample-crackers", 4);
    preview.setRole("staff");
    preview.countProduct("sample-crackers", 9);
    const submission = preview.getState().stocktakes[0];
    preview.setRole("admin");
    preview.setTracking("sample-crackers", false);
    const review = preview.reviewStocktake(submission!.id, "approved");
    expect(review.ok).toBe(false);
    expect(preview.getState().stocktakes[0]?.status).toBe("pending");
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(4);
    expect(preview.clock("in", "not-a-time").ok).toBe(false);
    expect(preview.getState().attendance.events).toHaveLength(0);
    preview.clock("in", "2026-12-16T01:00:00.000Z");
    preview.clock("out", "2026-12-16T02:00:00.000Z");
    preview.clock("in", "2026-12-16T04:00:00.000Z");
    const at = Date.parse("2026-12-16T05:00:00.000Z");
    expect(currentShiftMinutes(preview.getState().attendance.events, at)).toBe(60);
    expect(workedMinutes(preview.getState().attendance.events, at)).toBe(120);
  });

  it("does not turn a restock tick into stock", () => {
    const preview = store();
    expect(preview.toggleRestock("sample-crackers").ok).toBe(false);
    preview.countProduct("sample-crackers", 2);
    expect(preview.toggleRestock("sample-crackers").ok).toBe(true);
    expect(preview.getState().products.find((item) => item.id === "sample-crackers")?.onHand).toBe(2);
  });
});
