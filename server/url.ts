const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function validateDaemonUrl(
  input: string,
): { ok: true; url: string } | { ok: false; message: string; hint: string } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return {
      ok: false,
      message: "端点不是合法的 URL。",
      hint: "建议格式是 ws://127.0.0.1:6767/ws。这只是官方文档里的默认值，请改成你本机 Paseo 实际监听的地址。",
    };
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    return {
      ok: false,
      message: "只接受 ws:// 或 wss://。",
      hint: "官方 SDK 通过 WebSocket 连接守护进程，路径以 /ws 结尾。",
    };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      message: "不要把密码写进 URL。",
      hint: "密码填在单独的密码栏。它只写在服务器的 secrets 文件里，不会回到浏览器。",
    };
  }
  if (!LOOPBACK.has(url.hostname)) {
    return {
      ok: false,
      message: "只连接环回地址上的守护进程。",
      hint: "Folio 不会去连公网或其他机器。请使用 127.0.0.1、localhost 或 ::1。",
    };
  }
  if (!url.pathname.endsWith("/ws")) {
    return {
      ok: false,
      message: "路径需要以 /ws 结尾。",
      hint: "例如 ws://127.0.0.1:6767/ws。端口以你本机的 Paseo 配置为准，6767 不是已确认的值。",
    };
  }
  return { ok: true, url: url.toString() };
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return LOOPBACK.has(requestHostname(hostHeader));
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

export function resolveListenHost(env: { DESK_BIND?: string; DESK_CONTAINER?: string }):
  { ok: true; host: string } | { ok: false; message: string } {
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

export const DEFAULT_PASEO_WEB_URL = "https://app.paseo.sh";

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
