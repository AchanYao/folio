import {
  parseConnectionOfferFromUrl,
  type ConnectionOffer,
} from "@getpaseo/protocol/connection-offer";
import {
  buildRelayWebSocketUrl,
  parseRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";
import { renderError, renderErrorHint, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import type { FolioLanguage } from "@shared/dto/common.js";
import { validateDaemonUrl } from "../url.js";

type ResolvedConnectionFailure = {
  ok: false;
  message: string;
  hint: string;
  errorKey: ErrorKey;
  errorParams?: ErrorParams;
};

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
  | ResolvedConnectionFailure;

export function resolveConnectionTarget(input: string): ResolvedConnection {
  const trimmed = input.trim().replace(/\s+/g, "");
  if (!trimmed) return targetError("connection.endpoint_empty");
  if (trimmed.includes("#offer=") || trimmed.startsWith("offer=")) {
    return fromOffer(trimmed.startsWith("offer=") ? `#${trimmed}` : trimmed);
  }
  if (trimmed.startsWith("relay:") || trimmed.includes("#connect=")) {
    return fromRelayUri(trimmed);
  }
  const direct = validateDaemonUrl(trimmed);
  if (!direct.ok) {
    if (direct.errorKey === "daemon.loopback_only") return targetError("connection.relay_required");
    return direct;
  }
  return { ok: true, transport: "direct", url: direct.url };
}

/** The key travels with the rejection so callers can render English from the catalog. */
function targetError(errorKey: ErrorKey): ResolvedConnectionFailure {
  return { ok: false, message: renderError(errorKey, "zh"), hint: renderErrorHint(errorKey, "zh") ?? "", errorKey };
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
    if (!offer) return targetError("connection.offer_missing");
    return materialize(offer);
  } catch {
    return targetError("connection.offer_unparsable");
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
    return targetError("connection.relay_uri_unparsable");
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
    return targetError("connection.relay_endpoint_invalid");
  }
}
