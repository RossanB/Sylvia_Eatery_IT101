"use client";

import { useState } from "react";
import { CategoryMark } from "@/components/category-mark";
import { demoProductPhoto } from "@/data/demo-product-photos";
import { cn } from "@/components/ui";

const sizes = {
  row: "h-14 w-14 rounded-2xl",
  grid: "aspect-square w-full rounded-[18px]",
  detail: "aspect-square w-[7.5rem] rounded-[22px]",
  hero: "aspect-square w-full max-w-[12.5rem] rounded-[24px]",
} as const;

function categoryFor(name: string, category: string | null) {
  if (/\b(ice cream|sorbetes)\b/i.test(name)) return "Ice cream";
  if (/\b(coffee|kopiko)\b/i.test(name)) return "Coffee";
  if (/\b(milk|bear brand|evaporada)\b/i.test(name)) return "Dairy";
  if (/\b(cooking oil|vegetable oil)\b/i.test(name)) return "Cooking oil";
  if (/\b(soy sauce|vinegar|catsup|ketchup)\b/i.test(name)) return "Condiments";
  if (/\b(crackers?|skyflakes|magic flakes|biscuits?)\b/i.test(name)) return "Biscuits";
  if (/\b(mami|pancit canton|noodles)\b/i.test(name)) return "Noodles";
  if (/\b(rice|sinandomeng)\b/i.test(name)) return "Rice";
  return category;
}

export function ProductPhoto({
  name,
  category,
  photoUri,
  photoRemoved = false,
  size = "grid",
}: {
  name: string;
  category: string | null;
  photoUri?: string | null;
  photoRemoved?: boolean;
  size?: keyof typeof sizes;
}) {
  const src = photoRemoved ? null : (photoUri || demoProductPhoto(name));
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = Boolean(src) && failedSrc === src;
  const fallbackSize = size === "row" ? "sm" : size === "hero" || size === "detail" ? "lg" : "md";
  if (!src || failed) {
    const fallbackCategory = categoryFor(name, category);
    return (
      <span className={cn("sylvia-photo-surface grid shrink-0 place-items-center", sizes[size])}>
        <CategoryMark category={fallbackCategory} size={fallbackSize} />
      </span>
    );
  }
  return (
    <span className={cn("sylvia-photo-surface relative flex shrink-0 items-center justify-center overflow-hidden p-2.5", sizes[size])}>
      {/* Local bundled files and private device photographs are not Next.js image routes. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        className="h-auto max-h-full w-auto max-w-full object-contain"
        onError={() => setFailedSrc(src)}
      />
    </span>
  );
}
