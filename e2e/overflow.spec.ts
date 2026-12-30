import { expect, test } from "@playwright/test";

const widths = [320, 360, 375, 390, 412];

async function measure(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const body = document.body;
    const names = ["Home", "Inventory", "Price", "Stock", "Attendance", "More", "Sign in"];
    const shown = (node: Element) => {
      const box = node.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      let current: Element | null = node;
      while (current) {
        const style = getComputedStyle(current);
        if (style.display === "none" || style.visibility === "hidden") return false;
        current = current.parentElement;
      }
      return true;
    };
    const controls = names.flatMap((name) => {
      const node = [...document.querySelectorAll("a, button, select")].find((item) => shown(item) && ((item.textContent ?? "").includes(name) || item.getAttribute("aria-label") === name));
      if (!node) return [];
      const box = node.getBoundingClientRect();
      return [{
        name,
        visible: true,
        left: box.left,
        right: box.right,
        width: box.width,
        height: box.height,
      }];
    });
    return {
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      controls,
    };
  });
}

for (const width of widths) {
  test(`preview layout fits ${width}px without page-level horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await page.goto("/dashboard/");
    await page.getByRole("heading").first().waitFor();
    const metrics = await measure(page);
    expect(metrics.scrollWidth, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.clientWidth);
    expect(metrics.bodyScrollWidth, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.bodyClientWidth);
    if (width < 768) {
      for (const name of ["Home", "Inventory", "Price", "Attendance"]) {
        const link = page.getByRole("navigation", { name: "Mobile" }).getByRole("link", { name });
        await expect(link).toBeVisible();
        const box = await link.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
    }
  });
}
