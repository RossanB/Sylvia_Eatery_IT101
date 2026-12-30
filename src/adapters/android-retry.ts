export type StoredOperation = {
  productId: string;
  quantity: number;
};

export type IncomingOperation = {
  productId: string;
  quantity: number;
};

export type RetryDecision = "new" | "duplicate" | "mismatch";

export function parseStoredOperation(text: string | null | undefined): StoredOperation | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { productId?: unknown; quantity?: unknown };
    if (typeof parsed.productId !== "string" || !Number.isInteger(parsed.quantity)) return null;
    return { productId: parsed.productId, quantity: Number(parsed.quantity) };
  } catch {
    return null;
  }
}

export function classifyRetry(stored: StoredOperation | null, incoming: IncomingOperation, existingIdentity: boolean): RetryDecision {
  if (!existingIdentity) return "new";
  if (!stored) return "mismatch";
  if (stored.productId === incoming.productId && stored.quantity === incoming.quantity) return "duplicate";
  return "mismatch";
}

export const MISMATCHED_RETRY_ERROR = "Operation identity was reused with a different product or quantity.";
export const INJECTED_FAILURE_MESSAGE = "Injected failure between the business write and the outbox write.";
