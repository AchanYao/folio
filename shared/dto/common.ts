import type { TokenPermission, TokenScope, TokenStatus } from "../token-permissions.js";

const FOLIO_LANGUAGES = ["zh-CN", "en"] as const; // eslint-disable-line @typescript-eslint/no-unused-vars -- type-only union source

export type FolioLanguage = (typeof FOLIO_LANGUAGES)[number];

/** Request header carrying the human UI language to Folio's human API. */
export const FOLIO_LANGUAGE_HEADER = "x-folio-language";

/** Request headers carrying per-call stage session context for admin tokens. */
export const FOLIO_CONTEXT_TASK_HEADER = "x-folio-task-id";
export const FOLIO_CONTEXT_RUN_HEADER = "x-folio-stage-run-id";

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

export const SDK_PIN = "0.20.3";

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
  capabilities?: {
    reviewBriefs?: number;
    reviewBriefAttachments?: number;
    adminAccept?: boolean;
    fineGrainedTokens?: number;
  };
};

export type SessionDto = { humanName: string; csrf: string; demo: boolean; authRequired: boolean };
