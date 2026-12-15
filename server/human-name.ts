import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";

export function humanName(store: { settings: { getSetting(key: string): string | null } }): string {
  const stored = store.settings.getSetting("human_name")?.trim() ?? "";
  return stored || HUMAN_ACTOR_NAME;
}
