import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";
import { FOLIO_LANGUAGE_HEADER, SUGGESTED_DAEMON_URL } from "@shared/dto/common.js";
import { mountAgentApi } from "./api/agent/rest.js";
import { mountHumanAgentControlsApi } from "./api/human/agent-controls.js";
import { mountHumanAttachmentsApi } from "./api/human/attachments.js";
import { mountHumanAuthApi } from "./api/human/auth.js";
import { mountHumanCommentsApi } from "./api/human/comments.js";
import { mountHumanConnectionsApi } from "./api/human/connections.js";
import type { AppEnv, FolioAppOptions } from "./api/human/context.js";
import { mountHumanDictationApi } from "./api/human/dictation.js";
import { mountHumanEventApi } from "./api/human/events.js";
import { mountHumanInsightsApi } from "./api/human/insights.js";
import { mountHumanOutboundWebhooksApi } from "./api/human/outbound-webhooks.js";
import { mountHumanLinksApi } from "./api/human/links.js";
import { mountHumanModelSwitchApi } from "./api/human/model-switch.js";
import { mountHumanPermissionsApi } from "./api/human/permissions.js";
import { mountHumanProjectsApi } from "./api/human/projects.js";
import { mountHumanReviewBriefsApi } from "./api/human/review-briefs.js";
import { mountHumanRolesApi } from "./api/human/roles.js";
import { mountHumanPromptTemplatesApi } from "./api/human/prompt-templates.js";
import { mountHumanSchedulesApi } from "./api/human/schedules.js";
import { mountHumanSettingsApi } from "./api/human/settings.js";
import { mountHumanSessionWatchesApi } from "./api/human/session-watches.js";
import { mountHumanSharesApi } from "./api/human/shares.js";
import { mountHumanStageChatApi } from "./api/human/stage-chat.js";
import { mountHumanTasksApi } from "./api/human/tasks.js";
import { mountHumanTaskTypesApi } from "./api/human/task-types.js";
import { mountHumanTemplatesApi } from "./api/human/templates.js";
import { mountHumanTokensApi } from "./api/human/tokens.js";
import { mountHumanWorkflowApi } from "./api/human/workflow.js";
import { mountHumanWorkspaceToolsApi } from "./api/human/workspace-tools.js";
import { mountHumanWorkspaceTerminalsApi } from "./api/human/workspace-terminals.js";
import { WorkspaceTerminalManager } from "./api/human/workspace-terminal-manager.js";
import { mountHumanWorkspacesApi } from "./api/human/workspaces.js";
import { reconcileDispatchAfterPermission } from "./domain/dispatch.js";
import { ExternalHttpError, HttpError, httpError } from "./errors.js";
import { AGENT_LANGUAGE, browserLanguage, errorBody, LEGACY_LANGUAGE, requestLanguage } from "./i18n.js";
import { DictationManager } from "./paseo/dictation.js";
import { HumanPermissionProxy } from "./paseo/permission-proxy.js";
import { ownerHashKey } from "./site-passphrase.js";
import { isAcceptedRequestHost } from "./url.js";
import { readAppVersion } from "./version.js";

export type { FolioAppOptions };

export function createApp(opts: FolioAppOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const waitTimeoutMs = opts.waitTimeoutMs ?? 10 * 60 * 1000;
  const observability = opts.store.observability;

  app.onError((error, c) => {
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    if (error instanceof HttpError) {
      return c.json({ error: errorBody(error, language, error instanceof ExternalHttpError) }, error.status as 400);
    }
    console.error("[folio]", error instanceof Error ? error.name : "error");
    return c.json({ error: errorBody(httpError(500, "internal", "http.internal"), language) }, 500);
  });

  app.use("*", async (c, next) => {
    const method = normalizeMethod(c.req.method);
    const started = performance.now();
    let status = 500;
    observability.httpRequestStarted();
    try {
      const pathname = c.req.path;
      if (pathname.startsWith("/api/agent/")) {
        c.set("requestLanguage", AGENT_LANGUAGE);
      } else if (pathname.startsWith("/api/") && !pathname.startsWith("/api/hooks/")) {
        c.set("requestLanguage", requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER)));
      }
      c.header("X-Content-Type-Options", "nosniff");
      c.set("allowedHosts", opts.allowedHosts);
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Frame-Options", "DENY");
      c.header("Cache-Control", "no-store");
      const urlHost = new URL(c.req.url).hostname;
      const headerHost = c.req.header("host");
      if (!isAcceptedRequestHost(urlHost, opts.allowedHosts) || (headerHost && !isAcceptedRequestHost(headerHost, opts.allowedHosts))) {
        throw httpError(403, "loopback_only", "http.loopback_only");
      }
      await next();
      status = c.res?.status ?? 404;
    } catch (error) {
      status = error instanceof HttpError ? error.status : 500;
      throw error;
    } finally {
      observability.httpRequestFinished();
      observability.observeHttpRequest({
        method,
        route: metricRoute(c),
        status,
        durationMs: performance.now() - started,
      });
    }
  });

  const appVersion = opts.appVersion ?? readAppVersion();

  const capabilities = {
    reviewBriefs: 1,
    reviewBriefAttachments: 1,
    reviewBriefApproveAnnotations: 1,
    adminAccept: true,
    fineGrainedTokens: 1,
    sessionWatches: 1,
    sessionWatchHandoff: 1,
  };
  const siteId = () => opts.store.sessionWatches.siteId();

  app.get("/health", (c) => c.json({
    ok: true,
    demo: opts.demo,
    sdk: opts.sdkVersion,
    version: appVersion,
    siteId: siteId(),
    capabilities,
  }));

  app.get("/api/meta", (c) =>
    c.json({
      name: "Folio",
      demo: opts.demo,
      authRequired: opts.demo || Boolean(opts.store.settings.getSetting(ownerHashKey)),
      dataDirName: opts.dataDirName,
      appVersion,
      sdkVersion: opts.sdkVersion,
      sdkPin: opts.sdkPin,
      sdkOk: opts.sdkVersion === opts.sdkPin,
      suggestedUrl: SUGGESTED_DAEMON_URL,
      siteId: siteId(),
      capabilities,
    }),
  );

  const permissionProxy = new HumanPermissionProxy({
    store: opts.store,
    bridge: opts.bridge,
    demo: opts.demo,
    verifyDelaysMs: opts.permissionVerifyDelaysMs,
    onDispatchResolved: (resolved) => {
      reconcileDispatchAfterPermission({
        store: opts.store,
        bridge: opts.bridge,
        taskId: resolved.taskId,
        dispatchId: resolved.dispatchId,
        connectionId: resolved.connectionId,
        agentId: resolved.agentId,
        observedAgent: resolved.observedAgent,
        waitTimeoutMs,
      });
    },
  });

  const dictation = opts.dictation ?? new DictationManager({ bridge: opts.bridge, ...opts.dictationOptions });
  const terminals = opts.terminals ?? new WorkspaceTerminalManager(opts.terminalOptions);

  mountHumanAuthApi(app, {
    ...opts,
    onSessionDeleted: (sessionId) => {
      permissionProxy.invalidateSession(sessionId);
      dictation.cancelSession(sessionId);
      void terminals.invalidateSession(sessionId);
    },
  });
  mountHumanSettingsApi(app, opts);
  mountHumanProjectsApi(app, opts);
  mountHumanInsightsApi(app, opts);
  mountHumanTasksApi(app, opts, waitTimeoutMs);
  mountHumanPermissionsApi(app, opts, permissionProxy);
  mountHumanReviewBriefsApi(app, opts);
  mountHumanTaskTypesApi(app, opts);
  mountHumanWorkflowApi(app, opts);
  mountHumanTemplatesApi(app, opts);
  mountHumanRolesApi(app, opts);
  mountHumanPromptTemplatesApi(app, opts);
  mountHumanCommentsApi(app, opts);
  mountHumanStageChatApi(app, opts);
  mountHumanLinksApi(app, opts);
  mountHumanAttachmentsApi(app, opts);
  mountHumanConnectionsApi(app, {
    ...opts,
    onConnectionInvalidated: (connectionId) => {
      permissionProxy.invalidateConnection(connectionId);
      dictation.abortConnection(connectionId);
      void terminals.invalidateConnection(connectionId);
    },
  });
  mountHumanDictationApi(app, opts, dictation);
  mountHumanWorkspacesApi(app, opts);
  mountHumanWorkspaceToolsApi(app, opts);
  mountHumanWorkspaceTerminalsApi(app, opts, terminals);
  mountHumanAgentControlsApi(app, opts);
  mountHumanTokensApi(app, opts);
  mountHumanSessionWatchesApi(app, opts);
  mountHumanSchedulesApi(app, opts);
  mountHumanSharesApi(app, opts);
  mountHumanEventApi(app, opts);
  mountHumanOutboundWebhooksApi(app, opts);
  mountHumanModelSwitchApi(app, { store: opts.store, secrets: () => opts.bridge.knownSecrets() });
  mountAgentApi(app, opts);

  if (opts.serveClient && opts.clientDir) mountClient(app, opts.clientDir);
  return app;
}

function normalizeMethod(method: string): string {
  const upper = method.toUpperCase();
  return ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(upper) ? upper : "OTHER";
}

function metricRoute(c: Context<AppEnv>): string {
  const pathname = c.req.path;
  const apiPath = pathname === "/api" || pathname.startsWith("/api/") || pathname === "/health";
  const matched = routePath(c);
  if (!matched || matched.includes("*")) return apiPath ? "unmatched" : "static";
  return matched;
}

function mountClient(app: Hono<AppEnv>, clientDir: string): void {
  const root = path.resolve(clientDir);
  const index = path.join(root, "index.html");
  app.get("*", (c) => {
    const pathname = c.req.path;
    if (pathname === "/api" || pathname.startsWith("/api/") || pathname === "/health") return c.notFound();
    const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return c.notFound();
    if (existsSync(file) && statSync(file).isFile()) {
      const mime = contentType(file);
      const headers: Record<string, string> = { "content-type": mime };
      if (file === index || mime.startsWith("text/html")) {
        headers["Content-Security-Policy"] = "frame-src 'none'";
      }
      return c.body(readFileSync(file), 200, headers);
    }
    if (!existsSync(index)) {
      const language = browserLanguage(c.req.header("Accept-Language"));
      const message = language === "zh-CN" ? "还没有构建前端。先运行 npm run build，或用 npm run dev。"
        : "The front end has not been built. Run npm run build first, or use npm run dev.";
      return c.text(message, 503, { "Content-Language": language, Vary: "Accept-Language" });
    }
    return c.html(readFileSync(index, "utf8"), 200, { "Content-Security-Policy": "frame-src 'none'" });
  });
}

function contentType(file: string): string {
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}