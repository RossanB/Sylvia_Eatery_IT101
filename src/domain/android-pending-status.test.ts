import { describe, expect, it } from "vitest";
import { pendingActionMessage, pendingHistoryMessage } from "./android-pending-status";

describe("android pending status copy", () => {
  it("describes persisted local changes without claiming automatic upload", () => {
    expect(pendingHistoryMessage(0)).toBe("No changes are saved on this device.");
    expect(pendingHistoryMessage(1)).toBe("1 change is saved on this device and has not been synchronized.");
    expect(pendingHistoryMessage(2)).toBe("2 changes are saved on this device and have not been synchronized.");
    expect(pendingHistoryMessage(2)).not.toMatch(/waiting to sync|upload automatically|will upload/i);
  });

  it("keeps action feedback distinct from persisted history", () => {
    expect(pendingActionMessage({ ok: true, operationId: "op-1" })).toMatch(/saved on this device and has not been synchronized/);
    expect(pendingActionMessage({ ok: true, duplicate: true })).toMatch(/still local and has not been synchronized/);
    expect(pendingActionMessage({ ok: false, error: "Writes are refused." })).toBe("Writes are refused.");
  });
});
