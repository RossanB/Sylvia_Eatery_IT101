import { describe, expect, it } from "vitest";
import { adminGreeting, manilaDayPart, formatStockCount, isDurableAdminNotice, screenActionNotice, stockAttentionClass, stockCardAttention, stockQuantityLabel } from "./android-admin-ui";
import type { Product } from "./types";

describe("android administrator presentation", () => {
  it("uses the same Manila boundaries for greeting and artwork", () => {
    for (const [time, part] of [["03:59", "morning"], ["04:00", "afternoon"], ["09:59", "afternoon"], ["10:00", "evening"], ["16:00", "morning"]]) {
      const period = manilaDayPart(new Date(`2026-12-29T${time}:00Z`));
      expect(period).toBe(part);
      expect(adminGreeting("Sylvia", period)).toBe(`Good ${part}, Sylvia`);
    }
  });

  it("formats singular and plural piece counts", () => {
    expect(formatStockCount(1, "piece")).toBe("1 pc");
    expect(formatStockCount(2, "piece")).toBe("2 pcs");
    expect(formatStockCount(1, "gram")).toBe("1 g");
    expect(formatStockCount(2, "milliliter")).toBe("2 ml");
  });

  it("keeps durable status notices and clears transient action feedback", () => {
    expect(isDurableAdminNotice("This phone is offline. Local work stays here until it reconnects.")).toBe(true);
    expect(isDurableAdminNotice("Photo saved on this phone.")).toBe(false);
    expect(screenActionNotice("Photo saved on this phone.")).toBe("Photo saved on this phone.");
    expect(screenActionNotice("This phone is offline. Local work stays here until it reconnects.")).toBeNull();
  });

  it("keeps low stock, out of stock, and not counted visually distinct", () => {
    expect(stockAttentionClass("Out of stock")).toBe("text-terracotta");
    expect(stockAttentionClass("Running low")).toBe("text-amber");
    expect(stockAttentionClass("Not counted")).toBe("text-ink");
  });

  it("shows Not counted once and keeps counted zero distinct from unknown quantity", () => {
    const base = {
      trackingEnabled: true,
      restockTarget: 4,
      baseUnit: "piece",
    } as Product;
    expect(stockQuantityLabel({ ...base, onHand: null })).toBe("Not counted");
    expect(stockCardAttention({ ...base, onHand: null })).toBeNull();
    expect(stockQuantityLabel({ ...base, onHand: 0 })).toBe("On hand: 0 pcs");
    expect(stockCardAttention({ ...base, onHand: 0 })).toBe("Out of stock");
    expect(stockQuantityLabel({ ...base, onHand: 3 })).toBe("On hand: 3 pcs");
    expect(stockCardAttention({ ...base, onHand: 3 })).toBe("Running low");
    expect(stockCardAttention({ ...base, onHand: 8 })).toBeNull();
  });
});
