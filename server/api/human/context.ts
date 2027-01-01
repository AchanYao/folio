import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { FolioActor } from "../../actors.js";
import { newId } from "../../crypto.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import type { OutboundWebhookDispatcher } from "../../domain/outbound-webhooks.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import type { WebhookDriverConfigs } from "../../drivers/webhook-config.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { humanName } from "../../human-name.js";
import type { RequestLanguage } from "../../i18n.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import type { DictationManager, DictationManagerOptions } from "../../paseo/dictation.js";
import type { ConnectionSecrets } from "../../secrets.js";
import type { AttachmentStorage } from "../../storage/attachments.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { requestHostname } from "../../url.js";
import type { WorkspaceTerminalManager, WorkspaceTerminalManagerOptions } from "./workspace-terminal-manager.js";

export const COOKIE = "folio_session";
const SESSION_MS = 1000 * 60 * 60 * 24 * 14;

export type FolioAppOptions = {
  store: FolioStore;
  bridge: PaseoBridge;
  secrets: ConnectionSecrets;
  webhookDrivers: WebhookDriverConfigs;
  demo: boolean;
  dataDirName: string;
  appVersion?: string;
  sdkVersion: string;
  sdkPin: string;
  waitTimeoutMs?: number;
  serveClient?: boolean;
  clientDir?: string;
  allowedHosts: Record<string, true>;
  storage: AttachmentStorage;
  engine: WorkflowEngine;
  outboundWebhooks: OutboundWebhookDispatcher;
  sessionWatches: SessionWatchService;
  paseoWebBaseUrl: string;
  beforeShareWrite?: () => void | Promise<void>;
  onPaseoWorkspaceLabelsSaved?: () => void;
  timeoutDiagnosticTimeoutMs?: number;
  permissionVerifyDelaysMs?: readonly number[];
  dictation?: DictationManager;
  dictationOptions?: Omit<DictationManagerOptions, "bridge">;
  terminals?: WorkspaceTerminalManager;
  terminalOptions?: WorkspaceTerminalManagerOptions;
};

export type Human = { kind: "human"; name: string };
export type StrictHumanSession = Human & { sessionId: string };

export type AppEnv = { Variables: { folioActor: FolioActor; allowedHosts: Record<string, true>; requestLanguage: RequestLanguage } };

export function requireHuman<E extends { Variables: object }>(c: Context<E>, store: FolioStore, forceWriteChecks = false): Human {
  const human = requireHumanSession(c, store, forceWriteChecks);
  return { kind: human.kind, name: human.name };
}

export function requireHumanSession<E extends { Variables: object }>(c: Context<E>, store: FolioStore, forceWriteChecks = false): StrictHumanSession {
  const session = requireSession(c, store);
  if (forceWriteChecks || (c.req.method !== "GET" && c.req.method !== "HEAD")) {
    assertOrigin(c);
    assertCsrf(c, session.csrf);
  }
  return { kind: "human", name: humanName(store), sessionId: session.id };
}

/**
 * Enforces G3: valid human cookie session + non-empty same-origin Origin header + matching CSRF token.
 */
export function requireStrictHumanSession<E extends { Variables: object }>(c: Context<E>, store: FolioStore): StrictHumanSession {
  const session = requireSession(c, store);
  if (!c.req.header("origin")?.trim()) throw httpError(403, "origin", "auth.origin_rejected");
  assertOrigin(c);
  assertCsrf(c, session.csrf);
  return { kind: "human", name: humanName(store), sessionId: session.id };
}

function requireSession(c: Context, store: FolioStore) {
  const session = readSession(c, store);
  if (!session) throw sessionRequired();
  return session;
}

export function sessionRequired() {
  return httpError(401, "unauthorized", "auth.session_required");
}

export function createSession(store: FolioStore) {
  const now = new Date();
  const session = {
    id: newId("ses"),
    csrf: newId("csrf"),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SESSION_MS).toISOString(),
  };
  store.auth.insertSession(session);
  return session;
}

export function setSessionCookie(c: Context, sessionId: string): void {
  setCookie(c, COOKIE, sessionId, { httpOnly: true, sameSite: "Strict", path: "/", secure: false, maxAge: SESSION_MS / 1000 });
}

export function readSession(c: Context, store: FolioStore) {
  const id = getCookie(c, COOKIE);
  if (!id) return null;
  const session = store.auth.getSession(id);
  if (!session) return null;
  if (Date.parse(session.expires_at) < Date.now()) {
    store.auth.deleteSession(session.id);
    return null;
  }
  return session;
}

export function assertCsrf(c: Context, csrf: string): void {
  const header = c.req.header("x-desk-csrf") ?? "";
  if (!header || header !== csrf) throw httpError(403, "csrf", "auth.csrf_invalid");
}

export function assertStrictRequestOrigin(input: {
  origin: string | undefined;
  hostHeader: string | undefined;
  requestUrl: string;
  allowedHosts: Record<string, true> | undefined;
}): void {
  const origin = input.origin?.trim();
  if (!origin) throw httpError(403, "origin", "auth.origin_rejected");
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw httpError(403, "origin", "auth.origin_rejected");
  }
  if (parsed.username || parsed.password) throw httpError(403, "origin", "auth.origin_rejected");
  const hostHeader = requestHostname(input.hostHeader);
  if (isExternalAllowedHost(hostHeader, input.allowedHosts)) {
    if (parsed.protocol === "https:" && parsed.hostname.toLowerCase() === hostHeader && explicitPort(parsed) === "443") return;
    throw httpError(403, "origin", "auth.origin_mismatch");
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(input.requestUrl);
  } catch {
    throw httpError(403, "origin", "auth.origin_rejected");
  }
  if (parsed.protocol === requestUrl.protocol && parsed.hostname.toLowerCase() === requestUrl.hostname.toLowerCase() && explicitPort(parsed) === explicitPort(requestUrl)) {
    return;
  }
  throw httpError(403, "origin", "auth.origin_mismatch");
}

export function assertOrigin(c: Context): void {
  const origin = c.req.header("origin");
  if (!origin) return;
  assertStrictRequestOrigin({
    origin,
    hostHeader: c.req.header("host"),
    requestUrl: c.req.url,
    allowedHosts: (c as Context<AppEnv>).get("allowedHosts"),
  });
}

function isExternalAllowedHost(host: string, allowed: Record<string, true> | undefined): boolean {
  if (!host || host === "127.0.0.1" || host === "localhost" || host === "::1") return false;
  return allowed?.[host] === true;
}

function explicitPort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

export async function readBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Strict reader for resource writes: oversized or malformed JSON is an error, not an empty body. */
export function readStrictBody(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

export function requireTask(store: FolioStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

export function record(store: FolioStore, taskId: string, actor: Human, kind: string, body: string, at = new Date().toISOString()): void {
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind,
    body,
    created_at: at,
  });
}

export function booleanOrUndefined(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value;
}

export function empty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function parseBooleanQuery(value: string | undefined, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw httpError(400, "bad_field", "agent.query_boolean_field", { field });
}