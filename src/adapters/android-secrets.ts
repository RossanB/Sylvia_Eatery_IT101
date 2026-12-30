import { SecureStoragePlugin } from "capacitor-secure-storage-plugin";

export const SYNTHETIC_SECRET_KEY = "sylvia.feasibility.synthetic";
export const AUTH_STORAGE_PREFIX = "sylvia.feasibility.auth.";

export async function writeSyntheticSecret(value: string): Promise<void> {
  await SecureStoragePlugin.set({ key: SYNTHETIC_SECRET_KEY, value });
}

export async function readSyntheticSecret(): Promise<string | null> {
  try {
    const result = await SecureStoragePlugin.get({ key: SYNTHETIC_SECRET_KEY });
    return result.value ?? null;
  } catch {
    return null;
  }
}

export async function clearSyntheticSecret(): Promise<void> {
  try {
    await SecureStoragePlugin.remove({ key: SYNTHETIC_SECRET_KEY });
  } catch {
    // Missing keys are already cleared.
  }
}

export async function secretKeyList(): Promise<string[]> {
  try {
    const result = await SecureStoragePlugin.keys();
    return result.value ?? [];
  } catch {
    return [];
  }
}

export function createSecureAuthStorage() {
  return {
    async getItem(key: string): Promise<string | null> {
      try {
        const result = await SecureStoragePlugin.get({ key: `${AUTH_STORAGE_PREFIX}${key}` });
        return result.value ?? null;
      } catch {
        return null;
      }
    },
    async setItem(key: string, value: string): Promise<void> {
      await SecureStoragePlugin.set({ key: `${AUTH_STORAGE_PREFIX}${key}`, value });
    },
    async removeItem(key: string): Promise<void> {
      try {
        await SecureStoragePlugin.remove({ key: `${AUTH_STORAGE_PREFIX}${key}` });
      } catch {
        // Sign-out still succeeds if the key is already gone.
      }
    },
  };
}

export async function clearAuthSecrets(): Promise<void> {
  const keys = await secretKeyList();
  for (const key of keys) {
    if (key.startsWith(AUTH_STORAGE_PREFIX) || key === SYNTHETIC_SECRET_KEY) {
      try {
        await SecureStoragePlugin.remove({ key });
      } catch {
        // Continue clearing the remaining synthetic secrets.
      }
    }
  }
}

export function webViewContainsSecret(secret: string): boolean {
  if (typeof window === "undefined") return false;
  const stores = [window.localStorage, window.sessionStorage];
  for (const store of stores) {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key) continue;
      const value = store.getItem(key) ?? "";
      if (key.includes(secret) || value.includes(secret)) return true;
    }
  }
  return document.cookie.includes(secret);
}
