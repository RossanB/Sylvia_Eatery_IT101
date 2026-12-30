import Link from "next/link";

export function ShopActions({ staff = false }: { staff?: boolean }) {
  const actions = [
    ["/price-check", "Check price", "check-price"],
    ["/stock/receive", staff ? "Receive stock" : "Add stock", "add-stock"],
    ["/stocktakes", "Count stock", "count-stock"],
    ["/inventory", "Products", "products"],
  ];
  return (
    <section aria-label="Quick actions" className={staff ? "shop-actions staff-actions" : "shop-actions"}>
      {actions.map(([href, label, icon]) => (
        <Link key={href} href={href}>
          <span aria-hidden="true" style={{ backgroundImage: `url(/eatery/${icon}.webp)` }} />
          {label}
        </Link>
      ))}
    </section>
  );
}
