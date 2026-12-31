import type { TokenPermission, TokenScope, TokenStatus } from "../token-permissions.js";

const FOLIO_LANGUAGES = ["zh-CN", "en"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source

export type FolioLanguage = (typeof FOLIO_LANGUAGES)[number];

/** Request header carrying the human UI language to Folio's human API. */
export const FOLIO_LANGUAGE_HEADER = "x-folio-language";

/** Request headers carrying per-call stage session context for admin tokens. */
export const FOLIO_CONTEXT_TASK_HEADER = "x-folio-task-id";
export const FOLIO_CONTEXT_RUN_HEADER = "x-folio-stage-run-id";

/** Optional request headers hinting the triggering source host for auto-detect dispatch. */
export const FOLIO_SOURCE_SERVER_HEADER = "x-folio-source-server-id";
export const FOLIO_SOURCE_AGENT_HEADER = "x-folio-source-agent-id";

const MAX_SOURCE_HEADER_LENGTH = 200;

/** Trim an optional source-affinity header; drop empty, oversized, or control-character values. */
export function normalizeSourceHeader(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_HEADER_LENGTH) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  return trimmed;
}

/** Authenticated JSON and template-share cap. Inbound webhooks use MAX_HOOK_BYTES in server/http-body.ts; raising this must not widen that pre-auth body limit. */
export const MAX_JSON_BYTES = 1024 * 1024;

export type LocalizedTextDto = { message: string; hint?: string };

export type ErrorTranslationsDto = { "zh-CN": LocalizedTextDto; en: LocalizedTextDto };

export type TokenDto = {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  revokedAt: string | null;
  expiresAt: string | null;
  status: TokenStatus;
  scope: TokenScope;
  permissions: TokenPermission[];
  canApproveHumanStages: boolean;
};

export const SUGGESTED_DAEMON_URL = "ws://127.0.0.1:6767/ws";

export const SDK_PIN = "0.22.4";

export type ExplainedError = { code: string; message: string; hint: string; translations?: ErrorTranslationsDto };

export type MetaDto = {
  name: string;
  demo: boolean;
  authRequired: boolean;
  dataDirName: string;
  appVersion?: string;
  sdkVersion: string;
  sdkPin: string;
  sdkOk: boolean;
  suggestedUrl: string;
  siteId?: string;
  capabilities?: {
    reviewBriefs?: number;
    reviewBriefAttachments?: number;
    reviewBriefApproveAnnotations?: number;
    adminAccept?: boolean;
    fineGrainedTokens?: number;
    sessionWatches?: number;
    sessionWatchHandoff?: number;
  };
};

export type SessionDto = { humanName: string; csrf: string; demo: boolean; authRequired: boolean };
