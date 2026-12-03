import { translate, type Language } from "./messages";

export function quoteTitle(title: string, language: Language): string {
  return language === "en" ? `“${title}”` : `「${title}」`;
}

export function formatWhen(iso: string, language: Language = "zh-CN", mode: "relative" | "absolute" = "relative"): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const delta = Date.now() - time;
  if (mode === "relative" && delta >= 0 && delta < 60_000) return translate(language, "justNow");
  if (mode === "relative" && delta >= 0 && delta < 60 * 60_000) return translate(language, "minutesAgo", Math.floor(delta / 60_000));
  return new Intl.DateTimeFormat(language, {
    year: mode === "absolute" ? "numeric" : undefined,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(time);
}

export function formatWaitDuration(iso: string, language: Language, nowMs = Date.now()): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return translate(language, "inboxWaitUnderMinute");
  if (minutes < 60) return translate(language, "inboxWaitMinutes", minutes);
  if (minutes < 48 * 60) return translate(language, "inboxWaitHours", Math.floor(minutes / 60));
  return translate(language, "inboxWaitDays", Math.floor(minutes / (24 * 60)));
}

export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `idem_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
