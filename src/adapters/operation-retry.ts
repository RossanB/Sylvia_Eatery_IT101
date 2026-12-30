export type RetryRecord = { id: string; fingerprint: string };

export type RetryMemory = {
  read(): Record<string, RetryRecord>;
  write(value: Record<string, RetryRecord>): void;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    entries.sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function fingerprintOf(value: unknown): string {
  const text = canonical(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function createRetryMap(memory: RetryMemory, newId: () => string) {
  let entries = memory.read();
  const persist = () => memory.write(entries);
  return {
    idFor(intent: string, body: unknown) {
      const fingerprint = fingerprintOf(body);
      const existing = entries[intent];
      if (existing?.fingerprint === fingerprint) return existing.id;
      const id = newId();
      entries = { ...entries, [intent]: { id, fingerprint } };
      persist();
      return id;
    },
    clear(intent: string) {
      if (!entries[intent]) return;
      const next = { ...entries };
      delete next[intent];
      entries = next;
      persist();
    },
    clearAll() {
      entries = {};
      persist();
    },
  };
}

export function mutationOutcome(status: number, payload: Record<string, unknown>, stillCurrent: boolean) {
  if (!stillCurrent) return { ok: false as const, error: "That session is no longer active.", session: "stale" as const };
  if (status === 423) return { ok: false as const, error: "This session is locked.", session: "locked" as const };
  if (status === 401) return { ok: false as const, error: "Sign in again.", session: "unauthenticated" as const };
  if (status >= 400 || payload.ok === false) {
    return { ok: false as const, error: typeof payload.error === "string" ? payload.error : "The kiosk request failed.", session: "failed" as const };
  }
  return { ok: true as const, payload };
}
