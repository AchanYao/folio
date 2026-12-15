import { renderError, renderErrorHint, type ErrorKey } from "@shared/errors.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

type DaemonUrlFailure = { ok: false; message: string; hint: string; errorKey: ErrorKey };

export function validateDaemonUrl(input: string): { ok: true; url: string } | DaemonUrlFailure {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return daemonUrlError("daemon.url_invalid");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    return daemonUrlError("daemon.url_scheme");
  }
  if (url.username || url.password) {
    return daemonUrlError("daemon.url_credentials");
  }
  if (!LOOPBACK.has(url.hostname)) {
    return daemonUrlError("daemon.loopback_only");
  }
  if (!url.pathname.endsWith("/ws")) {
    return daemonUrlError("daemon.url_path");
  }
  return { ok: true, url: url.toString() };
}

/** The key travels with the rejection so callers can render English from the catalog. */
function daemonUrlError(errorKey: ErrorKey): DaemonUrlFailure {
  return { ok: false, message: renderError(errorKey, "zh"), hint: renderErrorHint(errorKey, "zh") ?? "", errorKey };
}

export function requestHostname(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  return hostHeader.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

export function allowedRequestHosts(extra: string | undefined): Record<string, true> {
  const allowed: Record<string, true> = { "127.0.0.1": true, localhost: true, "::1": true };
  for (const part of (extra ?? "").split(",")) {
    const host = requestHostname(part);
    if (!host || host === "*" || host.includes("/") || host.includes(" ") || host.includes("@")) continue;
    allowed[host] = true;
  }
  return allowed;
}

export function isAcceptedRequestHost(hostHeader: string | undefined, allowed: Record<string, true>): boolean {
  const hostname = requestHostname(hostHeader);
  return hostname !== "" && allowed[hostname] === true;
}

const LOOPBACK_BIND: Record<string, true> = { "127.0.0.1": true, localhost: true, "::1": true };

export type ListenHostResult =
  | { ok: true; host: string }
  | { ok: false; message: string };

export function resolveListenHost(env: { DESK_BIND?: string; DESK_CONTAINER?: string }): ListenHostResult {
  const host = (env.DESK_BIND ?? "").trim() || "127.0.0.1";
  if (Object.hasOwn(LOOPBACK_BIND, host)) return { ok: true, host };
  if (env.DESK_CONTAINER === "1" && host === "0.0.0.0") return { ok: true, host };
  if (host === "0.0.0.0") {
    return {
      ok: false,
      message: "[folio] 拒绝监听 0.0.0.0。默认只绑定环回地址。容器要发布端口时设置 DESK_CONTAINER=1，并把宿主端口映射到 127.0.0.1。",
    };
  }
  return {
    ok: false,
    message: `[folio] 拒绝监听 ${host}。只接受 127.0.0.1、localhost、::1；容器模式另接受 0.0.0.0。`,
  };
}

const DEFAULT_PASEO_WEB_URL = "https://app.paseo.sh";

export function resolvePaseoWebBaseUrl(env: { FOLIO_PASEO_WEB_URL?: string }): string {
  const raw = env.FOLIO_PASEO_WEB_URL;
  if (raw == null || raw.trim() === "") return DEFAULT_PASEO_WEB_URL;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("FOLIO_PASEO_WEB_URL 不是合法的 URL。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("FOLIO_PASEO_WEB_URL 只能是 http:// 或 https://。");
  }
  if (url.username || url.password) {
    throw new Error("FOLIO_PASEO_WEB_URL 不能包含用户名或密码。");
  }
  if (url.search || url.hash) {
    throw new Error("FOLIO_PASEO_WEB_URL 不能包含 query 或 hash。");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}
