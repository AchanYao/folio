import {
  parseConnectionOfferFromUrl,
  type ConnectionOffer,
} from "@getpaseo/protocol/connection-offer";
import {
  buildRelayWebSocketUrl,
  parseRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";
import type { FolioLanguage } from "@shared/types.js";
import { validateDaemonUrl } from "../url.js";

export type ResolvedConnection =
  | { ok: true; transport: "direct"; url: string }
  | {
      ok: true;
      transport: "relay";
      url: string;
      endpoint: string;
      serverId: string;
      daemonPublicKeyB64: string;
      minimumSecurityMode: "protected" | null;
      password?: string;
    }
  | { ok: false; message: string; hint: string };

const RELAY_HINT =
  "在那台设备上运行 paseo daemon pair，或在 Paseo 桌面端打开「配对设备」并启用 relay，然后把完整配对链接粘贴到这里。钥匙不会回显。本机守护进程仍用环回地址上的 ws://…/ws。";

export function resolveConnectionTarget(input: string): ResolvedConnection {
  const trimmed = input.trim().replace(/\s+/g, "");
  if (!trimmed) {
    return {
      ok: false,
      message: "端点不能为空。",
      hint: "本机填 WebSocket。其他设备粘贴配对链接。",
    };
  }
  if (trimmed.includes("#offer=") || trimmed.startsWith("offer=")) {
    return fromOffer(trimmed.startsWith("offer=") ? `#${trimmed}` : trimmed);
  }
  if (trimmed.startsWith("relay:") || trimmed.includes("#connect=")) {
    return fromRelayUri(trimmed);
  }
  const direct = validateDaemonUrl(trimmed);
  if (!direct.ok) {
    if (direct.message.includes("环回")) {
      return {
        ok: false,
        message: "这台机器以外的守护进程请用中继配对链接。",
        hint: RELAY_HINT,
      };
    }
    return direct;
  }
  return { ok: true, transport: "direct", url: direct.url };
}

export function relayPlace(url: string, language: FolioLanguage = "zh-CN"): string {
  const label = language === "en" ? "Relay" : "中继";
  try {
    const parsed = new URL(url);
    const serverId = parsed.searchParams.get("serverId") ?? "";
    const port = parsed.port || (parsed.protocol === "wss:" ? "443" : "80");
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    const short = serverId ? serverId.slice(0, 8) : language === "en" ? "Unknown session" : "未知会话";
    return `${label} ${host}:${port} · ${short}`;
  } catch {
    return label;
  }
}

function fromOffer(input: string): ResolvedConnection {
  try {
    const offer = parseConnectionOfferFromUrl(input);
    if (!offer) {
      return {
        ok: false,
        message: "配对链接里没有 offer。",
        hint: "链接里需要有 #offer=。请重新从那台设备复制完整链接。",
      };
    }
    return materialize(offer);
  } catch {
    return {
      ok: false,
      message: "配对链接无法解析。",
      hint: "请粘贴完整链接，形如 https://app.paseo.sh/#offer=…。不要只粘贴一半，也不要把钥匙写进普通的 ws:// 地址。",
    };
  }
}

function fromRelayUri(input: string): ResolvedConnection {
  try {
    const parsed = parseRelayConnectionUri(input);
    const relay = materialize(parsed.offer);
    if (!relay.ok || relay.transport !== "relay") return relay;
    if (!parsed.password) return relay;
    return { ...relay, password: parsed.password };
  } catch {
    return {
      ok: false,
      message: "中继地址无法解析。",
      hint: "使用配对链接，或官方的 relay://主机:端口/会话?key=… 形式。",
    };
  }
}

function materialize(offer: ConnectionOffer): ResolvedConnection {
  try {
    const endpoint = offer.relay.endpoint;
    const useTls = offer.relay.useTls ?? shouldUseTlsForDefaultHostedRelay(endpoint);
    const url = buildRelayWebSocketUrl({
      endpoint,
      useTls,
      serverId: offer.serverId,
      role: "client",
    });
    return {
      ok: true,
      transport: "relay",
      url,
      endpoint,
      serverId: offer.serverId,
      daemonPublicKeyB64: offer.daemonPublicKeyB64,
      minimumSecurityMode: offer.minimumSecurityMode ?? null,
    };
  } catch {
    return {
      ok: false,
      message: "配对链接里的中继地址无效。",
      hint: "中继端点需要是主机和端口，例如 relay.paseo.sh:443。请在那台设备上重新生成配对链接。",
    };
  }
}
