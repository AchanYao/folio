import type { PaseoLogger } from "@getpaseo/client";
import { renderError, renderErrorHint, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import { SDK_PIN } from "@shared/dto/common.js";
import { HttpError } from "../errors.js";

export type ExplainedError = { code: string; message: string; hint: string };

export function redactingLogger(): PaseoLogger {
  const write = (level: "info" | "warn" | "error", msg?: string) => {
    if (!msg) return;
    const safe = msg
      .replace(
        /(password|token|authorization|passphrase|daemonPublicKeyB64)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
        "$1$2[redacted]",
      )
      .replace(/([?&](?:key|password)=)[^&\s]+/gi, "$1[redacted]");
    console[level](`[paseo] ${safe}`);
  };
  return {
    debug() {},
    info(_obj, msg) { write("info", msg); },
    warn(_obj, msg) { write("warn", msg); },
    error(_obj, msg) { write("error", msg); },
  };
}

/**
 * Catalog metadata for an explained error. It is kept off the object so the
 * DTO that the connections view serializes stays exactly `{ code, message, hint }`.
 */
type ExplainedMeta = {
  messageKey: ErrorKey;
  messageParams?: ErrorParams;
  hintKey?: ErrorKey;
  hintParams?: ErrorParams;
};

const META = new WeakMap<ExplainedError, ExplainedMeta>();
const COMPAT_WARNINGS = new WeakMap<object, ExplainedError>();

export function explainedMeta(error: ExplainedError): ExplainedMeta | undefined {
  return META.get(error);
}

/** Attaches the catalog-backed compatibility warning to a view object without adding a serialized field. */
export function setCompatWarningError(view: object, error: ExplainedError): void {
  COMPAT_WARNINGS.set(view, error);
}

export function compatWarningErrorOf(view: object): ExplainedError | undefined {
  return COMPAT_WARNINGS.get(view);
}

/** Builds an explained error from one catalog entry, its optional hint included. */
export function explainedError(code: string, messageKey: ErrorKey, params?: ErrorParams): ExplainedError {
  return explainedWithHint(code, messageKey, params, undefined, undefined);
}

/** Builds an explained error whose hint comes from another catalog entry. */
function explainedWithHint(
  code: string,
  messageKey: ErrorKey,
  params?: ErrorParams,
  hintKey?: ErrorKey,
  hintParams?: ErrorParams,
): ExplainedError {
  const hint = hintKey
    ? renderError(hintKey, "zh", hintParams ?? params)
    : renderErrorHint(messageKey, "zh", params) ?? "";
  const error: ExplainedError = { code, message: renderError(messageKey, "zh", params), hint };
  META.set(error, { messageKey, messageParams: params, hintKey, hintParams });
  return error;
}

/** The HTTP error a human route raises from an explained failure, metadata included. */
export function explainedToHttpError(status: number, explained: ExplainedError): HttpError {
  const error = new HttpError(status, explained.code, explained.message, explained.hint || undefined);
  const meta = META.get(explained);
  if (meta) {
    error.errorKey = meta.messageKey;
    error.errorParams = meta.messageParams;
    error.hintKey = meta.hintKey;
    error.hintParams = meta.hintParams;
  }
  return error;
}

/** Copies the hint of an explained failure onto `target`, English rendering included. */
export function adoptExplainedHint(target: HttpError, explained: ExplainedError | null | undefined): HttpError {
  if (!explained) return target;
  const meta = META.get(explained);
  target.hint = explained.hint || undefined;
  target.hintKey = meta ? meta.hintKey ?? meta.messageKey : undefined;
  target.hintParams = meta ? meta.hintKey ? meta.hintParams : meta.messageParams : undefined;
  return target;
}

/** Rewrites every rendered string, catalog parameters included, and keeps the metadata. */
export function rewriteExplained(error: ExplainedError, rewrite: (text: string) => string): ExplainedError {
  const meta = META.get(error);
  const next: ExplainedError = { ...error, message: rewrite(error.message), hint: rewrite(error.hint) };
  if (meta) META.set(next, rewriteMeta(meta, rewrite));
  return next;
}

function rewriteMeta(meta: ExplainedMeta, rewrite: (text: string) => string): ExplainedMeta {
  const rewriteParams = (params: ErrorParams | undefined) => {
    if (!params) return undefined;
    return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "string" ? rewrite(value) : value]));
  };
  return {
    ...meta,
    messageParams: rewriteParams(meta.messageParams),
    hintParams: rewriteParams(meta.hintParams),
  };
}

function scrubSensitive(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/folio_run_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bdesk_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]");
}

export function scrubExplained(error: ExplainedError, secret?: string | Array<string | undefined>): ExplainedError {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter((item): item is string => Boolean(item));
  return rewriteExplained(error, (value) => secrets.reduce((text, item) => text.split(item).join("[redacted]"), scrubSensitive(value)));
}

export function readExplained(error: unknown): ExplainedError | null {
  if (!error || typeof error !== "object" || !("explained" in error)) return null;
  const explained = error.explained;
  if (!explained || typeof explained !== "object") return null;
  if (!("code" in explained) || !("message" in explained) || typeof explained.code !== "string" || typeof explained.message !== "string") {
    return null;
  }
  if ("hint" in explained && typeof explained.hint === "string") return explained as ExplainedError;
  return { code: explained.code, message: explained.message, hint: "" };
}

export function explainConnectError(error: unknown): ExplainedError {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  if (lower.includes("public key") || lower.includes("invalid key")) {
    return explainedError("relay_key_invalid", "host.relay_key_invalid");
  }
  if (
    lower.includes("relay") ||
    lower.includes("e2ee") ||
    lower.includes("daemonpublickey") ||
    lower.includes("handshake")
  ) {
    return explainedError("relay_failed", "host.relay_failed");
  }
  if (lower.includes("econnrefused") || lower.includes("connect econnrefused") || lower.includes("connection refused")) {
    return explainedError("daemon_unreachable", "host.daemon_unreachable");
  }
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("password") ||
    lower.includes("auth failed")
  ) {
    return explainedError("auth_rejected", "host.auth_rejected");
  }
  if (lower.includes("update the host") || lower.includes("update the paseo host") || lower.includes("unsupported")) {
    return explainedError("daemon_capability", "host.daemon_capability", capabilityParams(raw));
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return explainedError("connect_timeout", "host.connect_timeout");
  }
  const detail = clip(raw);
  return detail
    ? explainedWithHint("connect_failed", "host.connect_failed", undefined, "host.raw_detail", { raw: detail })
    : explainedWithHint("connect_failed", "host.connect_failed", undefined, "host.connect_failed_detail");
}

function capabilityParams(raw: string): ErrorParams {
  return { sdk: `@getpaseo/client@${SDK_PIN}`, raw: clip(raw) };
}

export function isCapabilityError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  return lower.includes("update the host") || lower.includes("update the paseo host") || lower.includes("unsupported");
}

function clip(value: string): string {
  return value.replace(/\s+/g, " ").slice(0, 400);
}

export function isScheduleCapabilityFailure(error: unknown): boolean {
  if (isCapabilityError(error)) return true;
  if (isScheduleProtocolMismatch(error)) return true;
  const name = error instanceof Error ? error.name : "";
  if (name === "ZodError") return true;
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const lower = raw.toLowerCase();
  return (
    lower.includes("unknown message") ||
    lower.includes("unrecognized") ||
    lower.includes("not support") ||
    lower.includes("unsupported") ||
    lower.includes("schema mismatch") ||
    lower.includes("invalid_union") ||
    lower.includes("invalid_type") ||
    lower.includes("unrecognized_keys") ||
    lower.includes("invalid enum") ||
    lower.includes("capability") ||
    lower.includes("method not found") ||
    lower.includes("unknown type")
  );
}

export function isScheduleProtocolMismatch(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = "code" in current && typeof current.code === "string" ? current.code : "";
    const name = current instanceof Error ? current.name : "";
    const message = current instanceof Error ? current.message : "";
    if (name === "DaemonProtocolError" || code === "invalid_response" || message.includes("Response validation failed")) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export function isScheduleTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (code === "schedule_list_timeout") return false;
  if (code === "schedule_timeout") return true;
  const name = error instanceof Error ? error.name : "";
  if (name === "PingTimeoutError" || name === "TimeoutError") return true;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  return lower.includes("timed out") || lower.includes("timeout");
}

export function explainScheduleError(error: unknown): ExplainedError {
  if (isScheduleProtocolMismatch(error)) {
    return explainedError("schedule_unsupported", "host.schedule_unsupported", capabilityParams(error instanceof Error ? error.message : String(error)));
  }
  const base = explainConnectError(error);
  if (base.code !== "daemon_capability" && !isScheduleCapabilityFailure(error)) return base;
  return explainedError(
    "daemon_capability",
    "host.schedule_capability",
    capabilityParams(error instanceof Error ? error.message : String(error)),
  );
}