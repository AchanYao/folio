import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import { serve } from "@hono/node-server";
import type { ViteDevServer } from "vite";
import { openDesk } from "./open.js";
import { resolveListenHost, resolvePaseoWebBaseUrl } from "./url.js";
import { assertAttachmentStorageEnv } from "./storage/attachments.js";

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
const desk = openDesk(process.env, { serveClient: !dev });

if (dev) {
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
} else {
  const server = serve({ fetch: desk.app.fetch, hostname: host, port });
  console.log(`[folio] http://${shownHost}:${port}`);
  if (host === "0.0.0.0") {
    console.log("[folio] 容器模式在容器内监听所有接口。宿主端口应只映射到 127.0.0.1。非环回 Host 仍会被拒绝。");
  }
  void desk.start();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void desk.close().finally(() => {
      server.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (dev) void desk.start();

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  listener: (req: IncomingMessage, res: ServerResponse) => void,
  getVite: () => ViteDevServer | undefined,
): Promise<void> {
  const url = req.url?.split("?")[0] ?? "/";
  if (url.startsWith("/api") || url === "/health") {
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
