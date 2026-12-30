export const voidableEventTypes = new Set(["stock_receipt", "stock_damage", "stock_spoilage", "stock_supplier_return", "stock_manual_removal"]);
export const acceptableCommandTypes = new Set(["price_change", "cost_change", "product_upsert", "draft_upsert"]);

export type ConflictChoice = {
  reason: string;
  eventType?: string | null;
  commandType?: string | null;
  eventId?: string | null;
  commandId?: string | null;
  cloudVoidConfirmed?: number | boolean;
};

export function conflictExplanation(reason: string): string {
  if (reason === "version" || reason === "version_conflict") return "The cloud record changed before this edit was accepted. Compare the local and remote values, then retry or keep the remote record.";
  if (reason === "sequence_void") return "The cloud voided this event. The local stock change stays until you reverse it.";
  if (reason === "count") return "This count cannot be applied from here. It stays held.";
  if (reason === "attendance") return "This attendance change is not reversed from this screen. It stays held.";
  if (reason === "missing") return "The local record this command needs is missing. It stays held.";
  if (reason === "unversioned_import_review") return "This import review has no version. It stays held until an administrator releases the confirmed cloud void or refuses the unversioned command.";
  if (reason === "generation_recovery_hold") return "Generation recovery could not safely reconcile this event. It stays held for an administrator.";
  return "This conflict stays held until the local records and the cloud sequence agree.";
}

export function conflictField(eventType: string | null | undefined): "price" | "name" | "quantity" | null {
  if (eventType === "price_change") return "price";
  if (eventType === "product_upsert") return "name";
  if (eventType && voidableEventTypes.has(eventType)) return "quantity";
  return null;
}

export function conflictActions(conflict: ConflictChoice): { correct: boolean; void: boolean; accept: boolean; release: boolean } {
  if (conflict.reason === "generation_recovery_hold") {
    return { correct: false, void: false, accept: false, release: false };
  }
  const field = conflictField(conflict.eventType);
  const confirmed = conflict.cloudVoidConfirmed === 1 || conflict.cloudVoidConfirmed === true;
  return {
    correct: !confirmed && Boolean(conflict.eventId) && field !== null,
    void: confirmed && Boolean(conflict.eventType && voidableEventTypes.has(conflict.eventType)),
    accept: !confirmed && Boolean(conflict.commandId) && Boolean(conflict.commandType && acceptableCommandTypes.has(conflict.commandType)),
    release: conflict.reason === "unversioned_import_review" && conflict.eventType === "import_row_reviewed" && Boolean(conflict.eventId),
  };
}

export function replacementReady(field: "price" | "name" | "quantity" | null, value: string, confirmZero = false): boolean {
  const trimmed = value.trim();
  if (field === "name") return trimmed !== "";
  if (!/^\d+$/.test(trimmed)) return false;
  const amount = Number(trimmed);
  if (!Number.isInteger(amount)) return false;
  if (field === "price") {
    if (amount < 0 || amount >= 10_000_000_000) return false;
    if (amount === 0 && !confirmZero) return false;
    return true;
  }
  if (field === "quantity") return amount > 0 && amount < 1_000_000_000;
  return false;
}

export function reconciliationOutcome(result: { ok: true; held?: boolean } | { ok: false; error: string }, action: "correct" | "void" | "accept-remote" | "release-unversioned-import-review" | "refuse-unversioned-import-command"): string {
  if (!result.ok) return "The reconciliation failed. This conflict is still held.";
  if (result.held) return "This conflict is still held.";
  if (action === "release-unversioned-import-review") return "The unversioned import review was released. The original event was not changed.";
  if (action === "void") return "The local records were reversed.";
  if (action === "accept-remote") return "The remote record was applied.";
  return "The local record was corrected. Sync again to send it.";
}
