import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  FOLIO_CONTEXT_RUN_HEADER,
  FOLIO_CONTEXT_TASK_HEADER,
  FOLIO_SOURCE_AGENT_HEADER,
  normalizeSourceHeader,
} from "../shared/dto/common.js";
import {
  attachmentEnvBaseUrl,
  attachmentEnvToken,
  hasStageContext,
  legacyAttachmentEnvWarning,
  stageInjectedBaseUrl,
  stageInjectedToken,
  trimmedEnv,
} from "../shared/env-contract.js";

export type CliSink = {
  write(chunk: string | Uint8Array): unknown;
  once?(event: "drain" | "error", listener: (value?: unknown) => void): unknown;
  off?(event: "drain" | "error", listener: (value?: unknown) => void): unknown;
};

export type CliDeps = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  homedir: string;
  stdout: CliSink;
  stderr: CliSink;
  fetchImpl?: (input: string, init: RequestInit & { duplex?: "half" }) => Promise<Response>;
};

export type Config = { baseUrl: string; token: string };

export const CONFIG_HELP_DETAILS = `配置（只认这两处，不读 mcp_servers.json）:
  环境变量 FOLIO_BASE_URL、FOLIO_TOKEN（也接受已弃用的 DESK_URL、DESK_TOKEN）
  地址和令牌都在环境变量里时，不读配置文件
  缺一项才读 ~/.config/folio/config.json，形如 {"baseUrl":"http://folio.private","token":"..."}
  FOLIO_CONFIG_PATH 可改配置文件路径
  若已有 FOLIO_TASK_ID 或 FOLIO_STAGE_RUN_ID：
    已注入 FOLIO_TOKEN 时，只认 FOLIO_BASE_URL 与 FOLIO_TOKEN，不读个人配置，不用 DESK_URL / DESK_TOKEN
    未注入 FOLIO_TOKEN 时，成对改用个人配置文件里的 baseUrl 与 token，忽略阶段里的 FOLIO_BASE_URL，不用 DESK_URL / DESK_TOKEN
地址必须是 http:// 或 https://，末尾的 / 会去掉。输出里不会打印令牌。`;

export function createGuardedDeps(deps: CliDeps): { safe: CliDeps; secrets: Set<string> } {
  const secrets = new Set<string>();
  remember(secrets, deps.env.FOLIO_TOKEN);
  remember(secrets, deps.env.DESK_TOKEN);
  return {
    safe: {
      ...deps,
      stdout: guardingSink(deps.stdout, secrets),
      stderr: guardingSink(deps.stderr, secrets),
    },
    secrets,
  };
}

export async function loadConfig(deps: CliDeps, secrets: Set<string>): Promise<Config> {
  if (hasStageContext(deps.env)) {
    const token = stageInjectedToken(deps.env);
    if (token) return injectedStageConfig(token, deps, secrets);
    return stageFallbackConfig(deps, secrets);
  }
  const legacyWarning = legacyAttachmentEnvWarning(deps.env);
  if (legacyWarning) deps.stderr.write(`${legacyWarning}\n`);
  const envBase = attachmentEnvBaseUrl(deps.env);
  const envToken = attachmentEnvToken(deps.env);
  if (envBase && envToken) {
    const baseUrl = normalizeBase(envBase);
    if (!baseUrl) throw new Error("Folio 地址必须是 http:// 或 https://。");
    remember(secrets, envToken);
    return { baseUrl, token: envToken };
  }
  const configPath = trimmedEnv(deps.env, ["FOLIO_CONFIG_PATH"]) ?? path.join(deps.homedir, ".config", "folio", "config.json");
  const file = await readConfigFile(configPath);
  remember(secrets, file?.token);
  const baseRaw = envBase ?? file?.baseUrl ?? "";
  const token = envToken ?? file?.token ?? "";
  remember(secrets, token);
  if (!baseRaw || !token) {
    throw new Error(
      "缺少 Folio 地址或令牌。设置 FOLIO_BASE_URL 与 FOLIO_TOKEN（也接受 DESK_URL / DESK_TOKEN），或写入 ~/.config/folio/config.json：{\"baseUrl\":\"http://folio.private\",\"token\":\"...\"}。可用 FOLIO_CONFIG_PATH 指定配置文件。不会读取 mcp_servers.json。",
    );
  }
  const baseUrl = normalizeBase(baseRaw);
  if (!baseUrl) throw new Error("Folio 地址必须是 http:// 或 https://。");
  remember(secrets, token);
  return { baseUrl, token };
}

function injectedStageConfig(token: string, deps: CliDeps, secrets: Set<string>): Config {
  const baseRaw = stageInjectedBaseUrl(deps.env);
  if (!baseRaw) {
    throw new Error("阶段运行已有 FOLIO_TOKEN，但缺少 FOLIO_BASE_URL。不会改用个人配置或 DESK_URL。");
  }
  const baseUrl = normalizeBase(baseRaw);
  if (!baseUrl) throw new Error("Folio 地址必须是 http:// 或 https://。");
  remember(secrets, token);
  return { baseUrl, token };
}

async function stageFallbackConfig(deps: CliDeps, secrets: Set<string>): Promise<Config> {
  const configPath = trimmedEnv(deps.env, ["FOLIO_CONFIG_PATH"]) ?? path.join(deps.homedir, ".config", "folio", "config.json");
  const file = await readConfigFile(configPath);
  remember(secrets, file?.token);
  if (!file) {
    throw new Error(
      `阶段运行未注入 FOLIO_TOKEN，个人配置文件不存在：${configPath}。无法从 config.json 取得完整凭证。不会使用 DESK_URL 或 DESK_TOKEN。`,
    );
  }
  const baseRaw = file.baseUrl ?? "";
  const token = file.token ?? "";
  if (!baseRaw || !token) {
    throw new Error(
      `阶段运行未注入 FOLIO_TOKEN，无法从个人配置文件取得完整凭证：${configPath}。需要同时提供 baseUrl 与 token。不会使用 FOLIO_BASE_URL、DESK_URL 或 DESK_TOKEN。`,
    );
  }
  const baseUrl = normalizeBase(baseRaw);
  if (!baseUrl) throw new Error("Folio 地址必须是 http:// 或 https://。");
  remember(secrets, token);
  // 个人令牌只发到配置文件里的地址，避免打到阶段注入的 FOLIO_BASE_URL。
  deps.stderr.write(`未注入 FOLIO_TOKEN，已改用个人配置：${configPath}\n`);
  return { baseUrl, token };
}

async function readConfigFile(file: string): Promise<{ baseUrl?: string; token?: string } | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new Error(`读不到配置文件：${file}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`配置文件不是合法的 JSON：${file}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件需要是 JSON 对象：${file}`);
  }
  const record = parsed as Record<string, unknown>;
  return {
    baseUrl: typeof record.baseUrl === "string" ? record.baseUrl.trim() : undefined,
    token: typeof record.token === "string" ? record.token.trim() : undefined,
  };
}

export function normalizeBase(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}${url.search}`;
}

export function stageContextHeaders(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const headers: Record<string, string> = {};
  const taskId = env.FOLIO_TASK_ID?.trim();
  const runId = env.FOLIO_STAGE_RUN_ID?.trim();
  if (taskId) headers[FOLIO_CONTEXT_TASK_HEADER] = taskId;
  if (runId) headers[FOLIO_CONTEXT_RUN_HEADER] = runId;
  return headers;
}

export function dispatchSourceHeaders(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const agentId = normalizeSourceHeader(env.PASEO_AGENT_ID);
  return agentId ? { [FOLIO_SOURCE_AGENT_HEADER]: agentId } : {};
}

export function httpError(status: number, text: string, token: string): string {
  let code = "";
  let message = "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error && typeof parsed.error === "object") {
      if ("code" in parsed.error && typeof parsed.error.code === "string") code = parsed.error.code;
      if ("message" in parsed.error && typeof parsed.error.message === "string") message = parsed.error.message;
    }
  } catch {
    message = "";
  }
  const detail = redact(message, token) || "请求失败。";
  return code ? `HTTP ${status} (${code}): ${detail}` : `HTTP ${status}: ${detail}`;
}

export function containsToken(value: unknown, token: string): boolean {
  if (!token) return false;
  if (typeof value === "string") return value.includes(token);
  if (Array.isArray(value)) return value.some((item) => containsToken(item, token));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, item]) => key.includes(token) || containsToken(item, token));
  }
  return false;
}

export function redactJson(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === "string") return redact(value, token);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, token));
  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) redacted[redact(key, token)] = redactJson(item, token);
    return redacted;
  }
  return value;
}

// 不引用 server/redact.ts：轻量 CLI 必须能脱离服务端运行。
// 这里只把本次已知令牌换成 ***；服务端脱敏用 [REDACTED]，并覆盖私钥、URL 凭证和密钥前缀。
export function redact(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("***");
}

export function remember(secrets: Set<string>, value: string | undefined): void {
  const token = value?.trim();
  if (token) secrets.add(token);
}

export function redactTokens(text: string, secrets: ReadonlySet<string>): string {
  const tokens = [...secrets].filter((token) => token.length > 0).sort((left, right) => right.length - left.length);
  let out = text;
  for (const token of tokens) out = out.split(token).join("***");
  return out;
}

export function guardingSink(inner: CliSink, secrets: ReadonlySet<string>): CliSink {
  return {
    write(chunk) {
      if (typeof chunk !== "string") return inner.write(chunk);
      return inner.write(redactTokens(chunk, secrets));
    },
    once(event, listener) {
      return inner.once?.(event, listener);
    },
    off(event, listener) {
      return inner.off?.(event, listener);
    },
  };
}

export function bearerToken(init: RequestInit): string {
  const authorization = new Headers(init.headers).get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)/i.exec(authorization);
  return match?.[1] ?? "";
}

export async function writeOut(stream: CliSink, chunk: string | Uint8Array): Promise<void> {
  let accepted: unknown;
  try {
    accepted = stream.write(chunk);
  } catch (error) {
    throw new Error("输出写入失败。", { cause: error });
  }
  if (accepted !== false) return;
  const once = stream.once;
  if (typeof once !== "function") throw new Error("输出已阻塞。");
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      stream.off?.("error", onError);
      resolve();
    };
    const onError = (error?: unknown) => {
      stream.off?.("drain", onDrain);
      reject(error instanceof Error ? error : new Error("输出写入失败。"));
    };
    once("error", onError);
    once("drain", onDrain);
  });
}

export function sink(stream: NodeJS.WriteStream): CliSink {
  return {
    write(chunk) {
      return stream.write(chunk);
    },
    once(event, listener) {
      stream.once(event, listener as () => void);
    },
    off(event, listener) {
      stream.off(event, listener as () => void);
    },
  };
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
