import type { Repository } from "./types";

export function createKioskRepository(): Repository {
  throw new Error("The local kiosk adapter is not connected in this preview.");
}
