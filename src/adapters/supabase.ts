import { createHostedStore } from "./hosted-store";
import type { Repository } from "./types";

export function createHostedRepository(): Repository {
  const mode = process.env.NEXT_PUBLIC_SYLVIA_MODE === "production" ? "production" : "local";
  return createHostedStore(mode);
}
