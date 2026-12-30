import { SecureStoragePlugin } from "capacitor-secure-storage-plugin";

export const PERSON_AUTH_PREFIX = "sylvia.admin.person.";
export const DEVICE_AUTH_PREFIX = "sylvia.admin.device.";
export const DEVICE_SECRET_KEY = "sylvia.admin.device.secret";
export const DEVICE_EMAIL_KEY = "sylvia.admin.device.email";
export const BOUND_PROFILE_KEY = "sylvia.admin.bound.profile";
export const LAST_SYNC_KEY = "sylvia.admin.last.sync";
export const DISPLAY_NAME_KEY = "sylvia.admin.display.name";
export const BOUND_ROLE_KEY = "sylvia.admin.bound.role";

function storage(prefix: string) {
  return {
    async getItem(key: string): Promise<string | null> {
      try {
        const result = await SecureStoragePlugin.get({ key: `${prefix}${key}` });
        return result.value ?? null;
      } catch {
        return null;
      }
    },
    async setItem(key: string, value: string): Promise<void> {
      await SecureStoragePlugin.set({ key: `${prefix}${key}`, value });
    },
    async removeItem(key: string): Promise<void> {
      try {
        await SecureStoragePlugin.remove({ key: `${prefix}${key}` });
      } catch {
        // Missing keys are already cleared.
      }
    },
  };
}

export function createPersonAuthStorage() {
  return storage(PERSON_AUTH_PREFIX);
}

export function createDeviceAuthStorage() {
  return storage(DEVICE_AUTH_PREFIX);
}

export async function writeAdminSecret(key: string, value: string): Promise<void> {
  await SecureStoragePlugin.set({ key, value });
}

export async function readAdminSecret(key: string): Promise<string | null> {
  try {
    const result = await SecureStoragePlugin.get({ key });
    return result.value ?? null;
  } catch {
    return null;
  }
}

export async function clearAdminSecrets(): Promise<void> {
  try {
    const keys = (await SecureStoragePlugin.keys()).value ?? [];
    for (const key of keys) {
      if (key.startsWith("sylvia.admin.")) {
        try {
          await SecureStoragePlugin.remove({ key });
        } catch {
          // Continue clearing the remaining operational secrets.
        }
      }
    }
  } catch {
    // Sign-out still succeeds if secure storage is already empty.
  }
}

export async function clearPersonSecrets(): Promise<void> {
  try {
    const keys = (await SecureStoragePlugin.keys()).value ?? [];
    for (const key of keys) {
      if (key.startsWith(PERSON_AUTH_PREFIX)) {
        try {
          await SecureStoragePlugin.remove({ key });
        } catch {
          // Continue clearing the remaining person secrets.
        }
      }
    }
  } catch {
    // Sign-out still succeeds if secure storage is already empty.
  }
}
