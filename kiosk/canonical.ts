import { createHash } from "node:crypto";

// PostgreSQL jsonb text: keys ordered by length, then bytes, with a space after
// each colon and comma. This is the payload-hash text shared with
// app_private.canonical_event_text. Do not hash JSON.stringify output.

function pgKeySort(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function jsonbText(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("The payload hash cannot include that number.");
    return Number.isInteger(value) ? String(value) : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => jsonbText(item)).join(", ")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(pgKeySort);
    return `{${keys.map((key) => `${JSON.stringify(key)}: ${jsonbText(record[key])}`).join(", ")}}`;
  }
  throw new Error("The payload hash cannot include that value.");
}

export function eventText(event: Record<string, unknown>): string {
  return jsonbText({
    event_id: event.event_id == null ? null : String(event.event_id),
    type: event.type == null ? null : String(event.type),
    actor_profile_id: event.actor_profile_id == null ? null : String(event.actor_profile_id),
    device_id: event.device_id == null ? null : String(event.device_id),
    generation: event.generation == null ? null : Number(event.generation),
    device_seq: event.device_seq == null ? null : Number(event.device_seq),
    payload_version: event.payload_version == null ? null : Number(event.payload_version),
    schema_version: event.schema_version == null ? null : Number(event.schema_version),
    base_version: event.base_version == null ? null : Number(event.base_version),
    created_at: event.created_at == null ? null : String(event.created_at),
    payload: event.payload ?? null,
  });
}

export function eventHash(event: Record<string, unknown>): string {
  return createHash("sha256").update(eventText(event)).digest("hex");
}
