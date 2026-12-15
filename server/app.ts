import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { FOLIO_LANGUAGE_HEADER, SUGGESTED_DAEMON_URL } from "@shared/dto/common.js";
import { mountAgentApi } from "./api/agent/rest.js";
import { mountHumanAttachmentsApi } from "./api/human/attachments.js";
import { mountHumanAuthApi } from "./api/human/auth.js";
import { mountHumanCommentsApi } from "./api/human/comments.js";
import { mountHumanConnectionsApi } from "./api/human/connections.js";
import type { AppEnv, FolioAppOptions } from "./api/human/context.js";
import { mountHumanEventApi } from "./api/human/events.js";
import { mountHumanLinksApi } from "./api/human/links.js";
import { mountHumanModelSwitchApi } from "./api/human/model-switch.js";
import { mountHumanProjectsApi } from "./api/human/projects.js";
import { mountHumanSchedulesApi } from "./api/human/schedules.js";
import { mountHumanSettingsApi } from "./api/human/settings.js";
import { mountHumanSharesApi } from "./api/human/shares.js";
import { mountHumanTasksApi } from "./api/human/tasks.js";
import { mountHumanTemplatesApi } from "./api/human/templates.js";
import { mountHumanTokensApi } from "./api/human/tokens.js";
import { mountHumanWorkflowApi } from "./api/human/workflow.js";
import { ExternalHttpError, HttpError, httpError } from "./errors.js";
import { AGENT_LANGUAGE, browserLanguage, errorBody, LEGACY_LANGUAGE, requestLanguage } from "./i18n.js";
import { ownerHashKey } from "./site-passphrase.js";
import { isAcceptedRequestHost } from "./url.js";

export type { FolioAppOptions };

export function createApp(opts: FolioAppOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const waitTimeoutMs = opts.waitTimeoutMs ?? 10 * 60 * 1000;

  app.onError((error, c) => {
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    if (error instanceof HttpError) {
      return c.json({ error: errorBody(error, language, error instanceof ExternalHttpError) }, error.status as 400);
    }
    console.error("[folio]", error instanceof Error ? error.name : "error");
    return c.json({ error: errorBody(httpError(500, "internal", "http.internal"), language) }, 500);
  });

  app.use("*", async (c, next) => {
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
  });

  app.get("/health", (c) => c.json({ ok: true, demo: opts.demo, sdk: opts.sdkVersion }));

  app.get("/api/meta", (c) =>
    c.json({
      name: "Folio",
      demo: opts.demo,
      authRequired: opts.demo || Boolean(opts.store.settings.getSetting(ownerHashKey)),
      dataDirName: opts.dataDirName,
      sdkVersion: opts.sdkVersion,
      sdkPin: opts.sdkPin,
      sdkOk: opts.sdkVersion === opts.sdkPin,
      suggestedUrl: SUGGESTED_DAEMON_URL,
    }),
  );

  mountHumanAuthApi(app, opts);
  mountHumanSettingsApi(app, opts);
  mountHumanProjectsApi(app, opts);
  mountHumanTasksApi(app, opts, waitTimeoutMs);
  mountHumanWorkflowApi(app, opts);
  mountHumanTemplatesApi(app, opts);
  mountHumanCommentsApi(app, opts);
  mountHumanLinksApi(app, opts);
  mountHumanAttachmentsApi(app, opts);
  mountHumanConnectionsApi(app, opts);
  mountHumanTokensApi(app, opts);
  mountHumanSchedulesApi(app, opts);
  mountHumanSharesApi(app, opts);
  mountHumanEventApi(app, opts);
  mountHumanModelSwitchApi(app, { store: opts.store, secrets: () => opts.bridge.knownSecrets() });
  mountAgentApi(app, opts);

  if (opts.serveClient && opts.clientDir) mountClient(app, opts.clientDir);
  return app;
}

function mountClient(app: Hono<AppEnv>, clientDir: string): void {
  const root = path.resolve(clientDir);
  app.get("*", (c) => {
    const pathname = c.req.path;
    if (pathname === "/api" || pathname.startsWith("/api/") || pathname === "/health") return c.notFound();
    const file = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    const relative = path.relative(root, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return c.notFound();
    if (existsSync(file) && statSync(file).isFile()) {
      return c.body(readFileSync(file), 200, { "content-type": contentType(file) });
    }
    const index = path.join(root, "index.html");
    if (!existsSync(index)) {
      const language = browserLanguage(c.req.header("Accept-Language"));
      const message = language === "zh-CN" ? "还没有构建前端。先运行 npm run build，或用 npm run dev。"
        : "The front end has not been built. Run npm run build first, or use npm run dev.";
      return c.text(message, 503, { "Content-Language": language, Vary: "Accept-Language" });
    }
    return c.html(readFileSync(index, "utf8"));
  });
}

function contentType(file: string): string {
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}