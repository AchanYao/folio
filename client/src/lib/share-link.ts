export const SHARE_POLL_MS = 20_000;
const MAX_TIMER_MS = 2_147_483_647;

export function shareTokenFromHash(hash: string): string {
  if (!hash.startsWith("#")) return "";
  const raw = hash.slice(1);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return "";
  }
}

export function shareExpired(expiresAt: string, now: number): boolean {
  const at = Date.parse(expiresAt);
  return !Number.isFinite(at) || at <= now;
}

export function sharePageUrl(token: string): string {
  return `${window.location.origin}/share#${token}`;
}

export function shareAudience(hostname: string): "loopback" | "remote" {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "loopback";
  return "remote";
}

export function shareExpiryDelay(expiresAt: string, now: number): number {
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return 0;
  const remaining = at - now;
  if (remaining <= 0) return 0;
  return Math.min(remaining, MAX_TIMER_MS);
}
