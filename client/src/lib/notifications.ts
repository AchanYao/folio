import type { InboxItemDto } from "@shared/dto/inbox";

const ENABLED_KEY = "folio.timeoutNotifications.enabled.v1";
const SEEN_KEY = "folio.timeoutNotifications.seen.v1";

export type NotificationPermissionState = "unsupported" | "default" | "granted" | "denied";

/** Browser notification support is optional; every caller degrades silently. */
export function notificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined" || !("Notification" in window) || !navigator.locks?.request) return "unsupported";
  const api = window.Notification;
  if (!api) return "unsupported";
  const permission = api.permission;
  return permission === "granted" || permission === "denied" ? permission : "default";
}

export function notificationsEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Only an explicit human click opts this origin in. Unsupported or denied
 * browsers keep the inbox and detail banners as the sole reminders.
 */
export async function enableNotifications(): Promise<NotificationPermissionState> {
  const current = notificationPermission();
  if (current === "unsupported" || current === "denied") return current;
  let permission: NotificationPermissionState = current;
  if (current === "default") {
    try {
      const request = window.Notification.requestPermission;
      if (typeof request !== "function") return "default";
      permission = await request.call(window.Notification) === "granted" ? "granted" : notificationPermission();
    } catch {
      return notificationPermission();
    }
  }
  if (permission === "granted") {
    try {
      localStorage.setItem(ENABLED_KEY, "1");
    } catch { /* Storage is optional. */ }
  }
  return permission;
}

/**
 * Claim each reminder before showing it. The origin lock serializes tabs;
 * unavailable browser features or storage leave the inbox as the only channel.
 */
export async function notifyStageTimeouts(items: InboxItemDto[]): Promise<void> {
  if (!notificationsEnabled() || notificationPermission() !== "granted"
    || !items.some((item) => item.reason === "stage_timeout" && item.timeout?.mode === "inbox_and_notify")) return;
  try {
    await navigator.locks.request(SEEN_KEY, () => {
      const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]");
      const seen = new Set(Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string") : []);
      const fresh: Array<{ item: InboxItemDto; key: string }> = [];
      for (const item of items) {
        if (item.reason !== "stage_timeout" || item.timeout?.mode !== "inbox_and_notify") continue;
        const key = `${item.taskId}|${item.timeout.runId}|${item.timeout.escalatedAt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push({ item, key });
      }
      if (fresh.length === 0) return;
      localStorage.setItem(SEEN_KEY, JSON.stringify([...seen]));
      const language = document.documentElement.lang === "en" ? "en" : "zh-CN";
      for (const { item, key } of fresh) {
        try { new window.Notification(item.title, { body: item.detailByLanguage?.[language] ?? item.detail, tag: key }); }
        catch { /* The same reminder remains visible in the inbox. */ }
      }
    });
  } catch { /* Permission and storage are optional. */ }
}
