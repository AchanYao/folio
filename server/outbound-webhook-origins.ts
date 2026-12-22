import net from "node:net";

export type AllowedWebhookOrigin = {
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  origin: string;
};

const ORIGIN_ONLY = /^https?:\/\/[^/?#\\]+$/i;
const NUMERIC_OR_HEX_LABEL = /^(?:0x[0-9a-f]+|[0-9]+)$/i;
const ASCII_ONLY = /^[\x21-\x7e]+$/;

export function extractRawAuthorityHost(authority: string): string | null {
  if (!authority) return null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return null;
    const rest = authority.slice(close + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return authority.slice(0, close + 1);
  }
  const colon = authority.lastIndexOf(":");
  if (colon >= 0) {
    const portPart = authority.slice(colon + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return authority.slice(0, colon);
  }
  return authority;
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function canonicalizeHostname(rawHostname: string): string {
  const unbracketed = rawHostname.startsWith("[") && rawHostname.endsWith("]")
    ? rawHostname.slice(1, -1)
    : rawHostname;
  const lowered = unbracketed.toLowerCase();
  return lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
}

/**
 * Validates and canonicalizes a URL/origin hostname strictly:
 * - Allows at most a single trailing dot on domain names (never on IP literals, never `..` or leading `.`).
 * - Rejects obfuscated numeric/octal/hex/shorthand IPv4 forms (e.g. `0x7f000001.`, `0177.0.0.1.`, `127.1.`, `0251.0376.0251.0376..`).
 */
export function validateAndCanonicalizeHostname(rawHostname: string): string | null {
  if (!rawHostname || hasControlOrSpace(rawHostname) || rawHostname.includes("\\")) return null;
  if (rawHostname.startsWith("[") || rawHostname.endsWith("]")) {
    if (!rawHostname.startsWith("[") || !rawHostname.endsWith("]")) return null;
    const inner = rawHostname.slice(1, -1).toLowerCase();
    return net.isIPv6(inner) ? inner : null;
  }
  const lowered = rawHostname.toLowerCase();
  if (lowered.startsWith(".") || lowered.includes("..")) return null;
  const hadTrailingDot = lowered.endsWith(".");
  const stripped = hadTrailingDot ? lowered.slice(0, -1) : lowered;
  if (!stripped || stripped.endsWith(".")) return null;
  if (net.isIP(stripped) !== 0) {
    return hadTrailingDot ? null : stripped;
  }
  const labels = stripped.split(".");
  if (labels.some((label) => label.length === 0)) return null;
  if (labels.every((label) => NUMERIC_OR_HEX_LABEL.test(label))) return null;
  if (ASCII_ONLY.test(stripped)) {
    try {
      if (new URL(`http://${stripped}`).hostname !== stripped) return null;
    } catch {
      return null;
    }
  }
  return stripped;
}

export function effectivePortForUrl(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

export function parseOutboundWebhookAllowedOrigins(raw: string | undefined): AllowedWebhookOrigin[] {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return [];
  const entries = trimmed.split(",");
  const seen = new Set<string>();
  const result: AllowedWebhookOrigin[] = [];
  for (const part of entries) {
    const item = part.trim();
    if (!item) {
      throw new Error("[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 包含空项。");
    }
    if (item.includes("*") || hasControlOrSpace(item) || !ORIGIN_ONLY.test(item)) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 格式非法（仅允许精确 scheme://host[:port]，禁止通配符、路径或参数）：${item}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(item);
    } catch {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 不是合法的 origin：${item}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 仅允许 http 或 https：${item}`);
    }
    if (parsed.username || parsed.password || item.includes("@")) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 不能包含用户名或密码：${item}`);
    }
    if (parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 不能包含路径、查询参数或锚点：${item}`);
    }
    const rawAuthority = item.slice(item.indexOf("://") + 3);
    const rawHost = extractRawAuthorityHost(rawAuthority);
    if (!rawHost || !validateAndCanonicalizeHostname(rawHost)) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 缺少有效主机名：${item}`);
    }
    const hostname = validateAndCanonicalizeHostname(parsed.hostname);
    if (!hostname) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 缺少有效主机名：${item}`);
    }
    const port = effectivePortForUrl(parsed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`[folio] FOLIO_WEBHOOK_ALLOWED_ORIGINS 端口非法：${item}`);
    }
    const key = `${parsed.protocol}//${hostname}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      protocol: parsed.protocol,
      hostname,
      port,
      origin: `${parsed.protocol}//${parsed.host}`,
    });
  }
  return result;
}
