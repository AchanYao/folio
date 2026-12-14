export const INBOX_AFTER_ACTION_KEY = "folio.inbox.afterAction";
export const INBOX_PREFERENCE_EVENT = "folio:inbox-preference";
export type InboxAfterAction = "stay" | "auto_next";

export function readInboxAfterAction(storage: Pick<Storage, "getItem"> | null = safeStorage()): InboxAfterAction {
  try {
    return storage?.getItem(INBOX_AFTER_ACTION_KEY) === "auto_next" ? "auto_next" : "stay";
  } catch {
    return "stay";
  }
}

export function writeInboxAfterAction(value: InboxAfterAction, storage: Pick<Storage, "setItem"> | null = safeStorage()) {
  storage?.setItem(INBOX_AFTER_ACTION_KEY, value);
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(INBOX_PREFERENCE_EVENT, { detail: value }));
}

function safeStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}
