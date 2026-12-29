import { pathToFileURL } from "node:url";
import { readCliAppVersion } from "./app-version.js";
import { discoverTools, callTool, toolEnvFromProcess, type ToolEnv } from "./mcp-tools.js";

type StdioMode = "unknown" | "frames" | "lines";

type StdioBuffer = { buffer: Buffer; mode: StdioMode; replyMode: "frames" | "lines" };

export function createStdioBuffer(): StdioBuffer {
  return { buffer: Buffer.alloc(0), mode: "unknown", replyMode: "lines" };
}

export function pushStdio(state: StdioBuffer, chunk: Buffer, onBody: (body: string) => void): void {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  if (state.mode === "unknown") {
    const newline = state.buffer.indexOf("\n");
    const head = state.buffer.subarray(0, newline === -1 ? state.buffer.length : newline).toString("utf8");
    if (newline === -1 && state.buffer.length < 80 && !head.trimStart().startsWith("{")) return;
    state.mode = /^\s*Content-Length:/i.test(head) ? "frames" : "lines";
    state.replyMode = state.mode === "frames" ? "frames" : "lines";
  }
  if (state.mode === "frames") drainFrames(state, onBody);
  else drainLines(state, onBody);
}

export function encodeReply(payload: string, mode: "frames" | "lines"): string {
  if (mode === "lines") return `${payload}\n`;
  return `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
}

let cachedProcessEnv: ToolEnv | undefined;

function processToolEnv(): ToolEnv {
  cachedProcessEnv ??= toolEnvFromProcess();
  return cachedProcessEnv;
}

export async function handleStdioMessage(body: string, reply: (payload: string) => void, active: ToolEnv = processToolEnv()): Promise<void> {
  let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } };
  try {
    message = JSON.parse(body) as typeof message;
  } catch {
    return;
  }
  if (!message.method) return;
  if (message.method === "notifications/initialized") {
    if (message.id === undefined) return;
    reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    const requested = message.params?.protocolVersion;
    const protocolVersion = requested === "2025-03-26" || requested === "2024-11-05" ? requested : "2025-03-26";
    reply(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "folio", version: readCliAppVersion(import.meta.url) } },
    }));
    return;
  }
  if (message.method === "ping") {
    reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
    return;
  }
  if (message.method === "tools/list") {
    try {
      reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: await discoverTools(active) } }));
    } catch (error) {
      reply(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: (error instanceof Error && error.message) || "The stage tool catalog is temporarily unavailable." },
      }));
    }
    return;
  }
  if (message.method === "tools/call") {
    try {
      const result = await callTool(message.params?.name ?? "", message.params?.arguments ?? {}, active);
      reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: result }] } }));
    } catch (error) {
      reply(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: (error instanceof Error && error.message) || "Tool call failed." }], isError: true },
      }));
    }
    return;
  }
  reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found." } }));
}

function drainFrames(state: StdioBuffer, onBody: (body: string) => void): void {
  while (true) {
    const headerEnd = state.buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const header = state.buffer.subarray(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      state.buffer = state.buffer.subarray(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (state.buffer.length < start + length) return;
    const body = state.buffer.subarray(start, start + length).toString("utf8");
    state.buffer = state.buffer.subarray(start + length);
    onBody(body);
  }
}

function drainLines(state: StdioBuffer, onBody: (body: string) => void): void {
  while (true) {
    const newline = state.buffer.indexOf("\n");
    if (newline === -1) return;
    const line = state.buffer.subarray(0, newline).toString("utf8").replace(/\r$/, "");
    state.buffer = state.buffer.subarray(newline + 1);
    if (line.trim()) onBody(line);
  }
}

function startStdio(): void {
  const state = createStdioBuffer();
  process.stdin.on("data", (chunk: Buffer | string) => {
    const next = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    pushStdio(state, next, (body) => {
      void handleStdioMessage(body, (payload) => {
        process.stdout.write(encodeReply(payload, state.replyMode));
      });
    });
  });
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === entry) startStdio();
