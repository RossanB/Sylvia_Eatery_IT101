export function pendingHistoryMessage(count: number): string {
  if (count <= 0) return "No changes are saved on this device.";
  if (count === 1) return "1 change is saved on this device and has not been synchronized.";
  return `${count} changes are saved on this device and have not been synchronized.`;
}

export function pendingActionMessage(result: { ok: true; duplicate?: boolean; operationId?: string } | { ok: false; error: string }): string {
  if (!result.ok) return result.error;
  if (result.duplicate) return "The same operation identity was reused. The saved change is still local and has not been synchronized.";
  return "The change is saved on this device and has not been synchronized.";
}
