import { z } from "zod";

export const MAX_QUANTITY = 1_000_000_000;
export const MAX_CENTAVOS = 10_000_000_000;

export const loginSchema = z.object({
  username: z.string().trim().min(1, "Enter a name"),
  password: z.string().min(1, "Enter a password"),
});

export const productSchema = z.object({
  name: z.string().trim().min(1, "Enter a product name"),
  category: z.string().trim(),
  reviewNote: z.string().trim(),
  sellingPrice: z
    .string()
    .trim()
    .refine((value) => value === "" || /^\d+(\.\d{1,2})?$/.test(value), "Use a peso amount or leave it blank"),
  confirmZeroPrice: z.boolean().optional(),
  barcode: z.string().trim().optional(),
});

const wholeNumber = z
  .string()
  .trim()
  .min(1, "Enter a whole number")
  .refine((value) => /^\d+$/.test(value), "Enter a whole number, not a fraction");

export const stockSchema = z.object({
  productId: z.string().min(1, "Choose a product"),
  quantity: wholeNumber.refine((value) => Number(value) > 0, "Enter a whole number greater than zero").refine((value) => Number(value) < MAX_QUANTITY, "That quantity is too large"),
  note: z.string().trim().min(1, "Add a short note"),
  expiryOn: z.string().trim().optional(),
  submissionId: z.string().optional(),
});

export const countSchema = z.object({
  productId: z.string().min(1, "Choose a product"),
  counted: wholeNumber.refine((value) => Number(value) < MAX_QUANTITY, "That quantity is too large"),
  confirmZero: z.boolean().optional(),
});

export function pesosToCentavos(value: string): number | null | "invalid" {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return "invalid";
  const centavos = Math.round(Number(trimmed) * 100);
  if (!Number.isSafeInteger(centavos) || centavos >= MAX_CENTAVOS) return "invalid";
  return centavos;
}

export function isProductId(value: string | null): value is string {
  return Boolean(value && /^[A-Za-z0-9:_-]{1,80}$/.test(value));
}

export function parseWhole(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const quantity = Number(trimmed);
  if (!Number.isSafeInteger(quantity) || quantity >= MAX_QUANTITY) return null;
  return quantity;
}
