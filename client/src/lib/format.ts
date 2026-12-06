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

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const grouped = new Intl.NumberFormat("en-US");

/** Compact token counts: 134k, 1.05M. Plain grouping below 10k. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "—";
  return tokens >= 10_000 ? compact.format(tokens).replace(/K$/, "k") : grouped.format(tokens);
}

/** Reported USD only. Callers render "unavailable" for null instead. */
export function formatUsd(value: number): string {
  if (value > 0 && value < 0.0001) return "<$0.0001";
  const fractionDigits = value > 0 && value < 0.01 ? 4 : 2;
  return `$${value.toFixed(fractionDigits)}`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "—";
  return `${Math.round(Math.max(ratio, 0) * 100)}%`;
}

/** Elapsed spans stay unit-suffixed so both languages read the same numbers. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function elapsedMs(startedAt: string, finishedAt: string | null): number {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return 0;
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  return Math.max(0, (Number.isNaN(end) ? Date.now() : end) - start);
}
