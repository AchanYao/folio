import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import type { ViteDevServer } from "vite";
import { openDesk, type OpenedDesk } from "./open.js";
import { resolveListenHost, resolvePaseoWebBaseUrl } from "./url.js";
import { assertAttachmentStorageEnv } from "./storage/attachments.js";
import { dataFingerprint, dataFlag, instanceFlag, instanceHeader, instanceIdPattern, lockSite, openSiteControl, removeSite, siteLog, siteUrl, trackDirectNonLoopback, writeSite, type SiteControl } from "./site-instance.js";
import { isLoopbackListenHost } from "./site-passphrase.js";

const listen = resolveListenHost(process.env);
if (!listen.ok) {
  console.error(listen.message);
  process.exit(1);
}
const host = listen.host;
const shownHost = host === "0.0.0.0" ? "127.0.0.1" : host;

const port = Number(process.env.DESK_PORT ?? 47321);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("[folio] DESK_PORT 不是有效端口。");
  process.exit(1);
}

const dev = process.env.DESK_DEV === "1";
try {
  assertAttachmentStorageEnv(process.env);
  resolvePaseoWebBaseUrl(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : "附件存储配置无效。");
  process.exit(1);
}
if (dev) {
  const desk = openDesk(process.env, { serveClient: false, listenHost: host });
  const viteHolder: { current?: ViteDevServer } = {};
  const listener = getRequestListener(desk.app.fetch);
  const server = createServer((req, res) => {
    void route(req, res, listener, () => viteHolder.current);
  });
  // vite is a devDependency and is pruned from the container image.
  const { createServer: createViteServer } = await import("vite");
  viteHolder.current = await createViteServer({
    configFile: path.resolve("vite.config.ts"),
    server: { middlewareMode: true, hmr: { server } },
    appType: "custom",
  });
  server.listen(port, host, () => {
    trackDirectBinding(server, desk);
    console.log(`[folio] ${desk.demo ? "示例模式" : "日常模式"} http://${shownHost}:${port}`);
    console.log(`[folio] 数据目录 ${desk.dataDir}`);
    if (desk.demo) console.log("[folio] 示例库有明显标记，不会写入 data/desk。口令是 demo-owner。");
  });
  const shutdown = async () => {
    await viteHolder.current?.close();
    await desk.close();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  void desk.start();
} else {
  await runProduction();
}

async function runProduction(): Promise<void> {
  // Only the site CLI launches main with both an IPC channel and these arguments.
  const nonce = process.argv[2]?.slice(instanceFlag.length);
  const dataDir = process.env.DESK_DATA_DIR;
  const instanceId = process.send && dataDir && nonce && instanceIdPattern.test(nonce) &&
    process.argv[2] === `${instanceFlag}${nonce}` && process.argv[3] === `${dataFlag}${dataFingerprint(dataDir)}`
    ? nonce : undefined;
  const url = siteUrl(host, port);
  let desk: OpenedDesk | undefined;
  let ready = false;
  let stopping = false;
  let release: (() => void) | undefined;
  let control: SiteControl | undefined;
  let published = false;
  const server = createServer(getRequestListener(async (req) => {
    if (!ready || !desk) return new Response("Folio is not ready", { status: 503 });
    const response = await desk.app.fetch(req);
    if (instanceId && response.ok && new URL(req.url).pathname === "/health") response.headers.set(instanceHeader, instanceId);
    return response;
  }, { hostname: host }));

  async function shutdown(code: number) {
    if (stopping) return;
    stopping = true;
    ready = false;
    try {
      control?.close();
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        // A request that becomes idle after close() can otherwise keep the listener open.
        const drainDeadline = setTimeout(() => server.closeAllConnections(), 1_000).unref();
        try { await closed; } finally { clearTimeout(drainDeadline); }
      } else {
        server.close();
      }
      await desk?.close();
    } finally {
      try {
        if (published && dataDir) removeSite(dataDir);
      } finally {
        release?.();
        process.exit(code);
      }
    }
  }

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  if (instanceId) {
    let retained = false;
    process.on("message", (message) => { if (message === "retain") retained = true; });
    process.on("disconnect", () => { if (!retained) void shutdown(1); });
    // The channel can already be closed by the time module loading finishes.
    if (!process.connected) return shutdown(1);
  }

  try {
    if (instanceId && dataDir) {
      if (process.platform !== "win32") process.umask(0o077);
      release = lockSite(dataDir);
      if (!release) throw new Error("该数据目录的 Folio 正在启动、运行或停止；请先运行 folio status。");
      removeSite(dataDir);
    }
    const listening = once(server, "listening");
    server.listen(port, host);
    await listening;
    // An occupied port must not open, reconcile or migrate the daily database.
    if (stopping) return;
    desk = openDesk(process.env, { serveClient: true, listenHost: host });
    if (instanceId && dataDir) {
      const state = { pid: process.pid, host, port, dataDir, instanceId, startedAt: new Date().toISOString(),
        commandHint: fileURLToPath(import.meta.url), logFile: siteLog(dataDir),
        ...(process.platform === "win32" ? { controlToken: randomBytes(32).toString("hex") } : {}) };
      control = openSiteControl(state, () => void shutdown(0));
      await control.listening;
      if (stopping) return;
      writeSite(state);
      published = true;
    } else {
      trackDirectBinding(server, desk);
    }
    ready = true;
    console.log(`[folio] ${url}`);
    console.log(`[folio] 数据目录 ${desk.dataDir}`);
    if (host === "0.0.0.0") {
      console.log("[folio] 容器模式在容器内监听所有接口。宿主端口应只映射到 127.0.0.1。未许可的 Host 仍会被拒绝。");
    }
    if (instanceId && process.connected) process.send?.({ ready: true });
    void desk.start();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = code === "EADDRINUSE" ? `端口 ${host}:${port} 已被占用；请更换端口。`
      : code ? `无法启动 ${url}（${code}）。`
      : error instanceof Error ? error.message : "启动失败。";
    console.error(`[folio] ${message}`);
    if (instanceId && process.connected) {
      if (process.platform === "win32" && process.send) {
        const flushed = Promise.withResolvers<void>();
        process.send({ error: message }, () => flushed.resolve());
        await flushed.promise;
      } else process.send?.({ error: message });
    }
    await shutdown(1);
  }
}

function trackDirectBinding(server: Server, desk: OpenedDesk): void {
  if (desk.demo || isLoopbackListenHost(host)) return;
  try {
    server.once("close", trackDirectNonLoopback(desk.dataDir));
  } catch (error) {
    console.warn("[folio] 无法记录非环回监听；清除口令命令可能无法识别运行中的实例。", error instanceof Error ? error.name : "error");
  }
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  listener: (req: IncomingMessage, res: ServerResponse) => void,
  getVite: () => ViteDevServer | undefined,
): Promise<void> {
  const url = req.url?.split("?")[0] ?? "/";
  if (url === "/api" || url.startsWith("/api/") || url === "/health") {
    listener(req, res);
    return;
  }
  const vite = getVite();
  if (!vite) {
    res.statusCode = 503;
    res.end("dev server is not ready");
    return;
  }
  vite.middlewares(req, res, async () => {
    try {
      const template = readFileSync(path.resolve("client/index.html"), "utf8");
      const html = await vite.transformIndexHtml(req.url ?? "/", template);
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(html);
    } catch (error) {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : "dev server error");
    }
  });
}
