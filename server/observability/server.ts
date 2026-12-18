import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { MetricsRegistry } from "./registry.js";

export type MetricsServerOptions = {
  registry: MetricsRegistry;
  port: number;
  host: string;
};

export type MetricsServerHandle = {
  host: string;
  port: number;
  close: () => Promise<void>;
};

const TEXT_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export async function startMetricsServer(options: MetricsServerOptions): Promise<MetricsServerHandle> {
  const { registry, port, host } = options;
  const server = createServer((request, response) => respond(request, response, registry));
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  const listening = Promise.withResolvers<void>();
  const onError = (error: Error) => {
    server.off("listening", onListening);
    listening.reject(error);
  };
  const onListening = () => {
    server.off("error", onError);
    listening.resolve();
  };
  server.once("error", onError);
  server.once("listening", onListening);
  server.listen(port, host);
  await listening.promise.catch((error: unknown) => {
    if (server.listening) server.close();
    throw error;
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  let closed = false;
  return {
    host,
    port: actualPort,
    close: async () => {
      if (closed) return;
      closed = true;
      if (!server.listening) return;
      const done = once(server, "close");
      server.close();
      server.closeIdleConnections();
      const deadline = setTimeout(() => server.closeAllConnections(), 500);
      deadline.unref();
      try {
        await done;
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

function respond(request: IncomingMessage, response: ServerResponse, registry: MetricsRegistry): void {
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    response.writeHead(405, { ...TEXT_HEADERS, allow: "GET, HEAD" });
    response.end("Method Not Allowed\n");
    return;
  }
  const pathname = (request.url ?? "/").split("?")[0];
  if (pathname !== "/metrics") {
    response.writeHead(404, TEXT_HEADERS);
    response.end(method === "HEAD" ? undefined : "Not Found\n");
    return;
  }
  const body = registry.render();
  response.writeHead(200, {
    "content-type": "text/plain; version=0.0.4; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body),
  });
  response.end(method === "HEAD" ? undefined : body);
}