import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import type { ErrorKey } from "@shared/errors.js";
import {
  canonicalizeHostname,
  effectivePortForUrl,
  extractRawAuthorityHost,
  validateAndCanonicalizeHostname,
  type AllowedWebhookOrigin,
} from "./outbound-webhook-origins.js";

export type OutboundWebhookSecurityPolicy = {
  allowedOrigins: readonly AllowedWebhookOrigin[];
  selfPorts: readonly number[];
  selfAgentBaseUrl: string;
  selfAllowedHosts: readonly string[];
};

export type OutboundWebhookLookupAddress = {
  address: string;
  family: number;
};

export type OutboundWebhookLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<OutboundWebhookLookupAddress[]>;

export type PinnedWebhookSendInput = {
  url: string;
  signingSecret: string;
  eventType: string;
  execution?: boolean;
  customHeaders?: Readonly<Record<string, string>>;
  deliveryId: string;
  timestampSeconds: number;
  bodyBytes: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type OutboundWebhookSendResult = {
  ok: boolean;
  retryable: boolean;
  status: number | null;
  durationMs: number;
  errorSummary: string | null;
  blocked?: boolean;
  abortedByShutdown?: boolean;
};

type HttpResult = OutboundWebhookSendResult & { externalRunId?: string };
type DeliveryPhase = "pre_connect" | "in_flight" | "response";
export type PinnedWebhookSender = (input: PinnedWebhookSendInput) => Promise<HttpResult & { deliveryPhase: DeliveryPhase }>;

export type ValidatedOutboundWebhookUrl =
  | {
      ok: true;
      url: string;
      urlOrigin: string;
      hasUrlPathOrQuery: boolean;
      parsed: URL;
      canonicalHostname: string;
      effectivePort: number;
      allowlisted: boolean;
    }
  | {
      ok: false;
      code: "invalid" | "blocked" | "self_loop";
      errorKey: ErrorKey;
    };

export type IpClassification = "public" | "private" | "unconditional_block";

const WHITESPACE = /\s/;
const MAX_URL_LENGTH = 1000;
const MAX_RESPONSE_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 8_000;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const UNCONDITIONAL_BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
]);

export function signOutboundWebhookBody(signingSecret: string, bodyBytes: Buffer): string {
  return `sha256=${createHmac("sha256", signingSecret).update(bodyBytes).digest("hex")}`;
}

export function classifyIpAddress(rawIp: string): IpClassification {
  const ip = stripZoneIndex(rawIp.trim().toLowerCase());
  if (net.isIPv4(ip)) return classifyIpv4(ip);
  if (net.isIPv6(ip)) return classifyIpv6(ip);
  return "unconditional_block";
}

function stripZoneIndex(ip: string): string {
  const idx = ip.indexOf("%");
  return idx >= 0 ? ip.slice(0, idx) : ip;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

function classifyIpv4(ip: string): IpClassification {
  const v = parseIpv4(ip);
  if (v === null) return "unconditional_block";
  const a = (v >>> 24) & 0xff;
  const b = (v >>> 16) & 0xff;
  const c = (v >>> 8) & 0xff;
  // Unconditionally blocked metadata & special-use IPv4 blocks.
  if (a === 0) return "unconditional_block"; // 0.0.0.0/8
  if (a === 169 && b === 254) return "unconditional_block"; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a >= 224) return "unconditional_block"; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast

  // Default-blocked loopback / RFC1918 / CGNAT / benchmarking / documentation.
  if (a === 127) return "private"; // 127.0.0.0/8
  if (a === 10) return "private"; // 10.0.0.0/8
  if (a === 100 && (b & 0xc0) === 64) return "private"; // 100.64.0.0/10
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return "private"; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return "private"; // 192.0.2.0/24
  if (a === 192 && b === 168) return "private"; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return "private"; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return "private"; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return "private"; // 203.0.113.0/24
  return "public";
}

function parseIpv6BigInt(ip: string): bigint | null {
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function inV6Prefix(value: bigint, prefixHex: string, prefixBits: number): boolean {
  const prefix = parseIpv6BigInt(prefixHex);
  if (prefix === null) return false;
  const shift = BigInt(128 - prefixBits);
  return (value >> shift) === (prefix >> shift);
}

function classifyIpv6(ip: string): IpClassification {
  const value = parseIpv6BigInt(ip);
  if (value === null) return "unconditional_block";

  // Unconditionally blocked metadata, link-local, multicast, unspecified, and IPv4 translation/mapping blocks.
  if (value === 0n) return "unconditional_block"; // ::/128
  if (inV6Prefix(value, "fe80::", 10)) return "unconditional_block"; // fe80::/10
  if (inV6Prefix(value, "ff00::", 8)) return "unconditional_block"; // ff00::/8
  if (value === parseIpv6BigInt("fd00:ec2::254")) return "unconditional_block"; // AWS IMDSv2 IPv6
  if (inV6Prefix(value, "::ffff:0:0", 96)) return "unconditional_block"; // IPv4-mapped ::ffff:0:0/96
  if (inV6Prefix(value, "::ffff:0:0:0", 96)) return "unconditional_block"; // SIIT ::ffff:0:0:0/96
  if (inV6Prefix(value, "64:ff9b::", 96)) return "unconditional_block"; // NAT64 64:ff9b::/96
  if (inV6Prefix(value, "64:ff9b:1::", 48)) return "unconditional_block"; // NAT64 64:ff9b:1::/48
  if (inV6Prefix(value, "2002::", 16)) return "unconditional_block"; // 6to4 2002::/16
  if (inV6Prefix(value, "2001::", 32)) return "unconditional_block"; // Teredo 2001::/32

  // Default-blocked loopback / ULA / discard / documentation (allowed only on exact allowlisted origin).
  if (value === 1n) return "private"; // ::1/128
  if (inV6Prefix(value, "fc00::", 7)) return "private"; // fc00::/7
  if (inV6Prefix(value, "100::", 64)) return "private"; // 100::/64
  if (inV6Prefix(value, "2001:db8::", 32)) return "private"; // 2001:db8::/32

  // Only global unicast (2000::/3) is public.
  if (inV6Prefix(value, "2000::", 3)) return "public";
  return "unconditional_block";
}

function isUnconditionalBlockedHost(canonicalHostname: string): boolean {
  return (
    UNCONDITIONAL_BLOCKED_HOSTS.has(canonicalHostname)
    || canonicalHostname.endsWith(".metadata.google.internal")
  );
}

function isDefaultBlockedHost(canonicalHostname: string): boolean {
  return (
    canonicalHostname === "localhost"
    || canonicalHostname.endsWith(".localhost")
    || canonicalHostname.endsWith(".local")
    || canonicalHostname.endsWith(".internal")
  );
}

function isLoopbackIp(rawIp: string): boolean {
  const ip = stripZoneIndex(rawIp.trim().toLowerCase());
  if (net.isIPv4(ip)) {
    const v = parseIpv4(ip);
    return v !== null && ((v >>> 24) & 0xff) === 127;
  }
  if (net.isIPv6(ip)) {
    return parseIpv6BigInt(ip) === 1n;
  }
  return false;
}

function canonicalIpKey(rawIp: string): string {
  const ip = stripZoneIndex(rawIp.trim().toLowerCase());
  if (net.isIPv6(ip)) {
    const big = parseIpv6BigInt(ip);
    if (big !== null) return `v6:${big.toString(16)}`;
  }
  return ip;
}

function collectLocalInterfaceIps(): Set<string> {
  const ips = new Set<string>();
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry.address) continue;
      ips.add(canonicalIpKey(entry.address));
    }
  }
  return ips;
}

function matchesOrigin(
  origin: AllowedWebhookOrigin,
  protocol: string,
  canonicalHostname: string,
  effectivePort: number,
): boolean {
  return (
    origin.protocol === protocol
    && origin.hostname === canonicalHostname
    && origin.port === effectivePort
  );
}

function isSelfLoopOrigin(
  protocol: string,
  canonicalHostname: string,
  effectivePort: number,
  policy: OutboundWebhookSecurityPolicy,
  localIps: ReadonlySet<string>,
): boolean {
  const selfPortSet = new Set(policy.selfPorts.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  if (selfPortSet.has(effectivePort)) {
    if (
      canonicalHostname === "localhost"
      || canonicalHostname.endsWith(".localhost")
      || isLoopbackIp(canonicalHostname)
      || localIps.has(canonicalIpKey(canonicalHostname))
    ) {
      return true;
    }
  }
  if (policy.selfAgentBaseUrl) {
    try {
      const agentUrl = new URL(policy.selfAgentBaseUrl);
      if (
        agentUrl.protocol === protocol
        && canonicalizeHostname(agentUrl.hostname) === canonicalHostname
        && effectivePortForUrl(agentUrl) === effectivePort
      ) {
        return true;
      }
    } catch {
      /* ignore invalid selfAgentBaseUrl */
    }
  }
  for (const rawHost of policy.selfAllowedHosts) {
    let host: string;
    let explicitPort: number | null = null;
    try {
      const parsedSelf = new URL(`http://${rawHost}`);
      host = canonicalizeHostname(parsedSelf.hostname);
      if (parsedSelf.port) explicitPort = Number(parsedSelf.port);
    } catch {
      host = canonicalizeHostname(rawHost);
    }
    if (!host || host === "localhost" || isLoopbackIp(host)) continue;
    if (
      canonicalHostname === host
      && (
        (protocol === "https:" && effectivePort === 443)
        || (protocol === "http:" && effectivePort === 80)
        || selfPortSet.has(effectivePort)
        || (explicitPort !== null && effectivePort === explicitPort)
      )
    ) {
      return true;
    }
  }
  return false;
}

function isSelfLoopResolvedIp(
  resolvedIp: string,
  effectivePort: number,
  policy: OutboundWebhookSecurityPolicy,
  localIps: ReadonlySet<string>,
): boolean {
  const selfPortSet = new Set(policy.selfPorts.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  if (!selfPortSet.has(effectivePort)) return false;
  const canonicalIp = stripZoneIndex(resolvedIp.trim().toLowerCase());
  return isLoopbackIp(canonicalIp) || localIps.has(canonicalIpKey(canonicalIp));
}

export function validateOutboundWebhookUrl(
  rawUrl: string,
  policy: OutboundWebhookSecurityPolicy,
): ValidatedOutboundWebhookUrl {
  if (typeof rawUrl !== "string") {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length < 1
    || trimmed.length > MAX_URL_LENGTH
    || hasControlChar(trimmed)
    || WHITESPACE.test(trimmed)
    || trimmed.includes("#")
    || !/^https?:\/\/[^/?#\\]+(?:[/?].*)?$/i.test(trimmed)
  ) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  // Guard against raw `@` in authority even when username/password look empty (e.g. https://@example.com).
  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  const rawHost = extractRawAuthorityHost(authority);
  if (!rawHost || !validateAndCanonicalizeHostname(rawHost)) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }

  const canonicalHostname = validateAndCanonicalizeHostname(parsed.hostname);
  if (!canonicalHostname) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }
  const effectivePort = effectivePortForUrl(parsed);
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    return { ok: false, code: "invalid", errorKey: "outbound_webhook.url_invalid" };
  }

  const allowlisted = policy.allowedOrigins.some((origin) =>
    matchesOrigin(origin, parsed.protocol, canonicalHostname, effectivePort),
  );

  if (parsed.protocol === "http:" && !allowlisted) {
    return { ok: false, code: "blocked", errorKey: "outbound_webhook.url_blocked" };
  }
  if (isUnconditionalBlockedHost(canonicalHostname)) {
    return { ok: false, code: "blocked", errorKey: "outbound_webhook.url_blocked" };
  }

  const localIps = collectLocalInterfaceIps();
  if (isSelfLoopOrigin(parsed.protocol, canonicalHostname, effectivePort, policy, localIps)) {
    return { ok: false, code: "self_loop", errorKey: "outbound_webhook.url_self_loop" };
  }

  if (net.isIP(canonicalHostname) !== 0) {
    const cls = classifyIpAddress(canonicalHostname);
    if (cls === "unconditional_block" || (cls === "private" && !allowlisted)) {
      return { ok: false, code: "blocked", errorKey: "outbound_webhook.url_blocked" };
    }
  } else if (isDefaultBlockedHost(canonicalHostname) && !allowlisted) {
    return { ok: false, code: "blocked", errorKey: "outbound_webhook.url_blocked" };
  }

  const urlOrigin = `${parsed.protocol}//${parsed.host}`;
  const hasUrlPathOrQuery = parsed.pathname.length > 1 || parsed.search.length > 0;
  return {
    ok: true,
    url: parsed.href,
    urlOrigin,
    hasUrlPathOrQuery,
    parsed,
    canonicalHostname,
    effectivePort,
    allowlisted,
  };
}

function defaultLookup(
  hostname: string,
  options: { all: true; verbatim: true },
): Promise<OutboundWebhookLookupAddress[]> {
  return dnsLookup(hostname, options);
}

function classifyNetworkError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  if (code === "ECONNREFUSED") return "Connection refused";
  if (code === "ECONNRESET") return "Connection reset";
  if (code === "ETIMEDOUT") return "Request timed out";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL") return "DNS lookup failed";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "Host unreachable";
  if (code.startsWith("ERR_TLS") || code.includes("CERT") || code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return "TLS handshake failed";
  }
  return "Network request failed";
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createPinnedSignedHttpPost(options: {
  policy: OutboundWebhookSecurityPolicy;
  lookup?: OutboundWebhookLookup;
  timeoutMs?: number;
}): PinnedWebhookSender {
  const lookupFn = options.lookup ?? defaultLookup;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function send(input: PinnedWebhookSendInput, phase: (value: DeliveryPhase) => void): Promise<HttpResult> {
    const started = performance.now();
    const elapsed = () => Math.max(0, Math.round(performance.now() - started));

    const validated = validateOutboundWebhookUrl(input.url, options.policy);
    if (!validated.ok) {
      return {
        ok: false,
        retryable: false,
        status: null,
        durationMs: elapsed(),
        errorSummary: validated.code === "self_loop" ? "Self-loop target blocked" : "Blocked target address",
        blocked: true,
      };
    }

    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    let shutdownAborted = false;

    const onExternalAbort = () => {
      shutdownAborted = true;
      controller.abort();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        return {
          ok: false,
          retryable: true,
          status: null,
          durationMs: elapsed(),
          errorSummary: "Aborted",
          abortedByShutdown: true,
        };
      }
      input.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
      let resolved: OutboundWebhookLookupAddress[];
      const ipFamily = net.isIP(validated.canonicalHostname);
      if (ipFamily === 4 || ipFamily === 6) {
        resolved = [{ address: validated.canonicalHostname, family: ipFamily }];
      } else {
        try {
          resolved = await raceWithAbort(
            lookupFn(validated.canonicalHostname, { all: true, verbatim: true }),
            controller.signal,
          );
        } catch (error: unknown) {
          if (shutdownAborted) {
            return { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Aborted", abortedByShutdown: true };
          }
          if (timedOut) {
            return { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Request timed out" };
          }
          return { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: classifyNetworkError(error) };
        }
      }

      if (!Array.isArray(resolved) || resolved.length === 0) {
        return { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "DNS lookup failed" };
      }

      const localIps = collectLocalInterfaceIps();
      for (const entry of resolved) {
        const cls = classifyIpAddress(entry.address);
        if (cls === "unconditional_block" || (cls === "private" && !validated.allowlisted)) {
          return {
            ok: false,
            retryable: false,
            status: null,
            durationMs: elapsed(),
            errorSummary: "Blocked target address",
            blocked: true,
          };
        }
        if (isSelfLoopResolvedIp(entry.address, validated.effectivePort, options.policy, localIps)) {
          return {
            ok: false,
            retryable: false,
            status: null,
            durationMs: elapsed(),
            errorSummary: "Self-loop target blocked",
            blocked: true,
          };
        }
      }

      const pinned = resolved[0]!;
      const signature = signOutboundWebhookBody(input.signingSecret, input.bodyBytes);
      const headers: Record<string, string | number> = {
        ...input.customHeaders,
        Host: validated.parsed.host,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": input.bodyBytes.byteLength,
        "User-Agent": input.execution ? "Folio-ExecutionDriver/1.0" : "Folio-Webhook/1.0",
        "X-Folio-Event": input.eventType,
        "X-Folio-Delivery": input.deliveryId,
        "X-Folio-Timestamp": String(input.timestampSeconds),
        "X-Folio-Signature-256": signature,
        Connection: "close",
      };

      const isHttps = validated.parsed.protocol === "https:";
      const transport = isHttps ? https : http;
      const pinnedLookup: http.ClientRequestArgs["lookup"] = (_hostname, opts, callback) => {
        const cb = typeof opts === "function" ? opts : callback;
        const all = typeof opts === "object" && opts !== null && Boolean(opts.all);
        if (all) {
          (cb as unknown as (err: null, addresses: OutboundWebhookLookupAddress[]) => void)(null, [
            { address: pinned.address, family: pinned.family },
          ]);
          return;
        }
        (cb as (err: null, address: string, family: number) => void)(null, pinned.address, pinned.family);
      };

      const requestOptions: https.RequestOptions = {
        protocol: validated.parsed.protocol,
        hostname: validated.canonicalHostname,
        port: validated.effectivePort,
        path: `${validated.parsed.pathname || "/"}${validated.parsed.search}`,
        method: "POST",
        headers,
        agent: false,
        lookup: pinnedLookup,
        signal: controller.signal,
        ...(isHttps && ipFamily === 0 ? { servername: validated.canonicalHostname } : {}),
      };

      if (controller.signal.aborted) {
        return shutdownAborted
          ? { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Aborted", abortedByShutdown: true }
          : { ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Request timed out" };
      }

      return await new Promise<HttpResult>((resolve) => {
        let settled = false;
        let executionResponse: (() => void) | undefined;
        const finish = (result: HttpResult) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };

        const req = transport.request(requestOptions, (res) => {
          phase("response");
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            finish({
              ok: false,
              retryable: false,
              status,
              durationMs: elapsed(),
              errorSummary: "Redirect blocked",
              blocked: true,
            });
            return;
          }

          const responseChunks = input.execution && status >= 200 && status < 300 ? [] as Buffer[] : null;
          let readBytes = 0;
          let capped = false;
          const resolveStatus = (complete = false) => {
            if (status >= 200 && status < 300) {
              const externalRunId = complete && responseChunks && readBytes <= MAX_RESPONSE_BYTES ? readExternalRunId(responseChunks) : undefined;
              finish({ ok: true, retryable: false, status, durationMs: elapsed(), errorSummary: null, ...(externalRunId === undefined ? {} : { externalRunId }) });
            } else if (status === 408 || status === 429 || status >= 500) {
              finish({ ok: false, retryable: true, status, durationMs: elapsed(), errorSummary: `HTTP ${status}` });
            } else {
              finish({ ok: false, retryable: false, status, durationMs: elapsed(), errorSummary: `HTTP ${status}` });
            }
          };
          if (input.execution) executionResponse = resolveStatus;

          res.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            readBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
            if (responseChunks && readBytes <= MAX_RESPONSE_BYTES) responseChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
            if (readBytes >= MAX_RESPONSE_BYTES && !capped) {
              capped = true;
              res.destroy();
              resolveStatus(res.complete);
            }
          });
          res.on("end", () => {
            resolveStatus(true);
          });
          res.on("close", () => {
            if (settled) return;
            if (capped || input.execution) {
              resolveStatus();
              return;
            }
            if (shutdownAborted) {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Aborted", abortedByShutdown: true });
            } else if (timedOut) {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Request timed out" });
            } else if (res.complete) {
              resolveStatus();
            } else {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Connection reset" });
            }
          });
          res.on("error", (error: unknown) => {
            if (capped || input.execution) {
              resolveStatus();
              return;
            }
            if (shutdownAborted) {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Aborted", abortedByShutdown: true });
            } else if (timedOut) {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Request timed out" });
            } else {
              finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: classifyNetworkError(error) });
            }
          });
        });

        req.once("socket", (socket) => socket.once(isHttps ? "secureConnect" : "connect", () => phase("in_flight")));
        req.on("error", (error: unknown) => {
          if (executionResponse) {
            executionResponse();
          } else if (shutdownAborted) {
            finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Aborted", abortedByShutdown: true });
          } else if (timedOut) {
            finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: "Request timed out" });
          } else {
            finish({ ok: false, retryable: true, status: null, durationMs: elapsed(), errorSummary: classifyNetworkError(error) });
          }
        });

        req.end(input.bodyBytes);
      });
    } finally {
      clearTimeout(timer);
      if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
    }
  }

  return async (input) => {
    let deliveryPhase: DeliveryPhase = "pre_connect";
    try {
      const result = await send(input, (phase) => { deliveryPhase = phase; });
      return { ...result, deliveryPhase };
    } catch (error: unknown) {
      if (!input.execution) throw error;
      return { ok: false, retryable: false, status: null, durationMs: 0, errorSummary: classifyNetworkError(error), deliveryPhase };
    }
  };
}

function readExternalRunId(chunks: Buffer[]): string | undefined {
  try {
    const response: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const id = response && typeof response === "object" && "externalRunId" in response ? response.externalRunId : undefined;
    return typeof id === "string" && id.trim() && id.length <= 128 && !hasControlChar(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
