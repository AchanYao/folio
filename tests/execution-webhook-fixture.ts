import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { OutboundWebhookLookup } from "../server/outbound-webhook-sender.js";
import { fixturePassphrase, type FakeSession } from "./helpers.js";

export type Envelope = { task: { id: string }; run: { id: string }; stage: { prompt: string }; callback: Record<string, string> };
type Captured = { body: Buffer; headers: IncomingHttpHeaders; response: ServerResponse; path: string | undefined };
export const site = "http://127.0.0.1:47321";

export type Worker = {
  requests: Captured[];
  target: string;
  desk: OpenedFolio;
  human: (path: string, method?: string, body?: unknown) => Promise<Response>;
  agent: (url: string, token: string, body?: unknown) => Promise<Response>;
  restart(): Promise<void>;
};

export async function withWorker(test: (worker: Worker) => Promise<void>, { timeoutMs = 1500, cannedStatus, demo = false, lookup, session, passwordProtected }: {
  timeoutMs?: number; cannedStatus?: number; demo?: boolean; lookup?: OutboundWebhookLookup; session?: FakeSession; passwordProtected?: boolean;
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), demo ? "folio-webhook-demo-" : "folio-webhook-worker-"));
  const requests: Captured[] = [];
  const server = createServer((req, response) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ body: Buffer.concat(chunks), headers: req.headers, response, path: req.url });
      if (cannedStatus !== undefined) response.writeHead(cannedStatus).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("worker listener unavailable");
  const target = `http://127.0.0.1:${address.port}`;
  const env = { DESK_DATA_DIR: demo ? path.join(dir, "demo") : dir, DESK_PORT: "0", FOLIO_AGENT_BASE_URL: site, FOLIO_WEBHOOK_ALLOWED_ORIGINS: target,
    ...(demo ? { DESK_DEMO: "1" } : {}) };
  const options = { timerPollMs: 0, outboundWebhookTimeoutMs: timeoutMs, outboundWebhookLookup: lookup,
    ...(session ? { opener: () => session } : {}) };
  let desk = openFolio(env, options);
  let headers: Record<string, string>;
  const authenticate = async () => {
    const me = demo || passwordProtected
      ? await desk.app.request(`${site}/api/auth/login`, { method: "POST", headers: { origin: site, "content-type": "application/json" }, body: JSON.stringify({ passphrase: demo ? "demo-owner" : fixturePassphrase(desk.store) }) })
      : await desk.app.request(`${site}/api/auth/me`);
    const { csrf } = await me.json() as { csrf: string };
    headers = { cookie: me.headers.get("set-cookie")!.split(";")[0]!, origin: site, "x-desk-csrf": csrf, "content-type": "application/json" };
  };
  try {
    await authenticate();
    await test({ requests, target, get desk() { return desk; },
      human: async (url, method = "GET", body) => desk.app.request(`${site}/api${url}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      agent: async (url, token, body) => desk.app.request(url, { method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      async restart() { await desk.close(); desk = openFolio(env, options); await desk.start(); await authenticate(); },
    });
  } finally {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
    await desk.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

export async function createTarget(worker: Worker, fields: Record<string, unknown> = {}) {
  const url = `${worker.target}/work/private-stage-route?key=old-query`;
  const response = await worker.human("/connections", "POST", { driverType: "webhook", name: "External worker", url,
    customHeaders: { "x-worker-credential": "old-header-value" }, ...fields });
  expect(response.status).toBe(201);
  return { url, ...await response.json() as { connection: { id: string }; signingSecret: string } };
}

export async function createTask(worker: Worker, connectionId: string, fields?: Record<string, unknown>) {
  const response = await worker.human("/templates", "POST", { name: "External execution", stages: [
    { kind: "agent", name: "External", connectionId, promptTemplate: "Quote \"these\" instructions", autoAdvance: true, ...fields },
  ] });
  expect(response.status, `template ${await response.clone().text()}`).toBe(201);
  const { template } = await response.json() as { template: { id: string } };
  const task = await worker.human("/tasks", "POST", { title: "External execution fixture", templateId: template.id });
  expect(task.status).toBe(201);
  return (await task.json() as { task: { id: string } }).task.id;
}

export async function capture(worker: Worker, index: number): Promise<{ request: Captured; envelope: Envelope }> {
  await vi.waitFor(() => expect(worker.requests.length).toBeGreaterThan(index));
  const request = worker.requests[index]!;
  return { request, envelope: JSON.parse(request.body.toString("utf8")) as Envelope };
}

export async function callMcp(worker: Worker, envelope: Envelope, name: string, args: Record<string, unknown>) {
  return await worker.agent(envelope.callback.mcpUrl!, envelope.callback.token!, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: { taskId: envelope.task.id, ...args } } });
}
