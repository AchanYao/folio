export function formatWhen(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const delta = Date.now() - time;
  if (delta >= 0 && delta < 60_000) return "刚刚";
  if (delta >= 0 && delta < 60 * 60_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(time);
}

export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `idem_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
