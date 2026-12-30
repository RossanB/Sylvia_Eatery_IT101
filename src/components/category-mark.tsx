const illustrations: Record<string, string> = {
  Drinks: "bottle",
  Beverages: "bottle",
  "Bottled beverages": "bottle",
  "Siopao and pastries": "pastry",
  "Prepared food": "bowl",
  Noodles: "noodles",
  "Instant noodles": "noodles",
  "Snacks and chips": "snack",
  Snacks: "snack",
  "Biscuits and sweets": "biscuit",
  Biscuits: "biscuit",
  Candy: "candy",
  "Ice cream": "icecream",
  "Cooking oil": "oil",
  Milk: "dairy",
  Bread: "pastry",
  Pastries: "pastry",
  Crackers: "biscuit",
  Meals: "bowl",
  Dairy: "dairy",
  "Canned goods": "can",
  Condiments: "condiment",
  "Cooking ingredients": "ingredient",
  Coffee: "coffee",
  Rice: "rice",
  "Other and review": "box",
  Sample: "box",
};

function Glyph({ kind }: { kind: string }) {
  if (kind === "can") {
    return (
      <>
        <rect x="10" y="6" width="12" height="20" rx="2" />
        <path d="M10 10h12M10 22h12" />
      </>
    );
  }
  if (kind === "bottle") {
    return (
      <>
        <path d="M13 4h6v4l2 3v15H11V11l2-3z" />
        <path d="M13 14h6" />
      </>
    );
  }
  if (kind === "snack") {
    return (
      <>
        <path d="M8 9h16l-2 15H10L8 9z" />
        <path d="M11 6h10l1 3H10z" />
      </>
    );
  }
  if (kind === "noodles") {
    return (
      <>
        <path d="M8 10h16v12H8z" />
        <path d="M11 14c2 2 2 4 0 6M16 14c2 2 2 4 0 6M21 14c2 2 2 4 0 6" />
      </>
    );
  }
  if (kind === "coffee") {
    return (
      <>
        <path d="M9 12h12v8a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4z" />
        <path d="M21 14h2a3 3 0 0 1 0 6h-2" />
        <path d="M13 6c0 2 2 2 2 4M17 6c0 2 2 2 2 4" />
      </>
    );
  }
  if (kind === "rice") {
    return (
      <>
        <path d="M8 16c0-5 3.5-9 8-9s8 4 8 9-3.5 8-8 8-8-3-8-8z" />
        <path d="M12 15h8" />
      </>
    );
  }
  if (kind === "ingredient" || kind === "oil") {
    return (
      <>
        <path d="M9 11h14l-2 13H11L9 11z" />
        <path d="M12 7h8v4h-8z" />
      </>
    );
  }
  if (kind === "dairy" || kind === "icecream") {
    return (
      <>
        <path d="M11 8h10l1 16H10L11 8z" />
        <path d="M12 4h8v4h-8z" />
      </>
    );
  }
  if (kind === "biscuit") {
    return (
      <>
        <circle cx="16" cy="16" r="8" />
        <circle cx="13" cy="14" r="1" />
        <circle cx="18" cy="15" r="1" />
        <circle cx="15" cy="19" r="1" />
      </>
    );
  }
  if (kind === "condiment") {
    return (
      <>
        <path d="M13 5h6v3l2 3v13H11V11l2-3z" />
        <path d="M13 16h6" />
      </>
    );
  }
  if (kind === "pastry") {
    return <path d="M7 18c2-7 6-10 9-10s7 3 9 10c-4 3-14 3-18 0z" />;
  }
  if (kind === "bowl") {
    return (
      <>
        <path d="M7 14h18l-2 8H9l-2-8z" />
        <path d="M10 10h12" />
      </>
    );
  }
  if (kind === "candy") {
    return <path d="M10 12h12l-3 8H13l-3-8zm-3 0 3-4h2m10 4 3-4h-2" />;
  }
  return (
    <>
      <rect x="8" y="8" width="16" height="16" rx="2" />
      <path d="M12 13h8M12 17h5" />
    </>
  );
}

export function CategoryMark({ category, size = "md" }: { category: string | null; size?: "sm" | "md" | "lg" }) {
  const key = category && illustrations[category] ? category : category ? "Other and review" : "Sample";
  const kind = illustrations[key] ?? "box";
  const fill = size !== "sm";
  const box = fill ? "h-full w-full" : "h-10 w-10 rounded-2xl bg-[#F4E6D4]";
  const icon = size === "sm" ? "h-6 w-6" : size === "lg" ? "h-24 w-24" : "h-[4.5rem] w-[4.5rem]";
  return (
    <span data-kind={kind} className={`grid ${box} shrink-0 place-items-center text-terracotta`} aria-hidden="true">
      <svg viewBox="0 0 32 32" className={`${icon} fill-none stroke-current stroke-[1.7]`}>
        <Glyph kind={kind} />
      </svg>
    </span>
  );
}
