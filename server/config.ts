import path from "node:path";
import { DEFAULT_PORT, definedEnv, loopbackHttpOrigin } from "@shared/env-contract.js";
import { allowedRequestHosts, resolveListenHost, resolvePaseoWebBaseUrl, type ListenHostResult } from "./url.js";
import { parseOutboundWebhookAllowedOrigins, type AllowedWebhookOrigin } from "./outbound-webhook-origins.js";

export { DEFAULT_PORT };

/**
 * Frozen server environment contract (AGENTS.md).
 * `aliases` are legacy names tried before the canonical key, in listed order.
 * A present alias, including an empty string, wins over later aliases and the
 * canonical name. Server variables currently have no legacy aliases.
 * CLI dual names (`FOLIO_BASE_URL` / `DESK_URL`, `FOLIO_TOKEN` / `DESK_TOKEN`)
 * are intentionally absent and live in `shared/env-contract.ts`.
 */
export const SERVER_ENV_CONTRACT = {
  DESK_BIND: { aliases: [] as readonly string[] },
  DESK_CONTAINER: { aliases: [] as readonly string[] },
  DESK_PORT: { aliases: [] as readonly string[] },
  DESK_DEV: { aliases: [] as readonly string[] },
  DESK_DEMO: { aliases: [] as readonly string[] },
  DESK_DATA_DIR: { aliases: [] as readonly string[] },
  DESK_ALLOWED_HOSTS: { aliases: [] as readonly string[] },
  FOLIO_AGENT_BASE_URL: { aliases: [] as readonly string[] },
  FOLIO_PASEO_WEB_URL: { aliases: [] as readonly string[] },
  FOLIO_ATTACHMENT_STORAGE: { aliases: [] as readonly string[] },
  FOLIO_S3_BUCKET: { aliases: [] as readonly string[] },
  FOLIO_S3_REGION: { aliases: [] as readonly string[] },
  FOLIO_S3_ACCESS_KEY_ID: { aliases: [] as readonly string[] },
  FOLIO_S3_SECRET_ACCESS_KEY: { aliases: [] as readonly string[] },
  FOLIO_S3_PREFIX: { aliases: [] as readonly string[] },
  FOLIO_S3_FORCE_PATH_STYLE: { aliases: [] as readonly string[] },
  FOLIO_S3_ENDPOINT: { aliases: [] as readonly string[] },
  FOLIO_METRICS_PORT: { aliases: [] as readonly string[] },
  FOLIO_METRICS_BIND: { aliases: [] as readonly string[] },
  FOLIO_WEBHOOK_ALLOWED_ORIGINS: { aliases: [] as readonly string[] },
};

export type ServerEnvName = keyof typeof SERVER_ENV_CONTRACT;

const PORT_ERROR = "[folio] DESK_PORT 不是有效端口。";
const SEGMENT = /^[A-Za-z0-9_-]+$/;

export type S3AttachmentOptions = {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle: boolean;
  prefix: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

export type AttachmentStorageConfig =
  | { backend: "local" }
  | { backend: "s3"; s3: S3AttachmentOptions };

export type StartupConfig = {
  /** Environment this config was parsed from. Pass it to `openFolio` instead of reading again. */
  env: NodeJS.ProcessEnv;
  listen: ListenHostResult;
  port: { ok: true; value: number } | { ok: false; message: string };
  metrics: MetricsStartupConfig;
  dev: boolean;
  /** `DESK_DATA_DIR` before applying the default directory. Empty string stays empty. */
  rawDataDir: string | undefined;
};

export type MetricsStartupConfig =
  | { enabled: false }
  | { enabled: true; ok: true; port: number; host: string }
  | { enabled: true; ok: false; message: string };

export type ServerOpenConfig = {
  demo: boolean;
  rawDataDir: string | undefined;
  dataDir: string;
  /** Port text for instance opening. `"0"` is kept; startup validation is separate. */
  portText: string;
  agentBaseUrl: string;
  allowedHosts: Record<string, true>;
  paseoWebBaseUrl: string;
  webhookAllowedOrigins: AllowedWebhookOrigin[];
};

class AttachmentStorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentStorageConfigError";
  }
}

export function readProcessEnv(): NodeJS.ProcessEnv {
  return process.env;
}

function serverEnv(env: NodeJS.ProcessEnv, name: ServerEnvName): string | undefined {
  const aliased = definedEnv(env, SERVER_ENV_CONTRACT[name].aliases);
  return aliased !== undefined ? aliased : env[name];
}

/** Listen, port, and dev flags. Does not reject `DESK_PORT=0` callers of `openFolio`, and does not throw on storage or web URL. */
export function loadStartupConfig(env: NodeJS.ProcessEnv = readProcessEnv()): StartupConfig {
  const port = Number(serverEnv(env, "DESK_PORT") ?? DEFAULT_PORT);
  const portResult = Number.isInteger(port) && port >= 1 && port <= 65535
    ? { ok: true as const, value: port }
    : { ok: false as const, message: PORT_ERROR };
  return {
    env,
    listen: resolveListenHost({
      DESK_BIND: serverEnv(env, "DESK_BIND"),
      DESK_CONTAINER: serverEnv(env, "DESK_CONTAINER"),
    }),
    port: portResult,
    metrics: loadMetricsConfig(env, portResult.ok ? portResult.value : undefined),
    dev: serverEnv(env, "DESK_DEV") === "1",
    rawDataDir: serverEnv(env, "DESK_DATA_DIR"),
  };
}

/** Attachment storage and Paseo web URL checks performed after listen and port validation. */
export function assertStartupRuntime(env: NodeJS.ProcessEnv): void {
  readAttachmentConfig(env);
  resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: serverEnv(env, "FOLIO_PASEO_WEB_URL") });
  parseOutboundWebhookAllowedOrigins(serverEnv(env, "FOLIO_WEBHOOK_ALLOWED_ORIGINS"));
  const metrics = loadMetricsConfig(env);
  if (metrics.enabled && !metrics.ok) throw new Error(metrics.message);
}

/** Independent metrics listener configuration. Disabled unless FOLIO_METRICS_PORT is non-empty. */
export function loadMetricsConfig(env: NodeJS.ProcessEnv, mainPort?: number): MetricsStartupConfig {
  const raw = serverEnv(env, "FOLIO_METRICS_PORT");
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { enabled: false };
  const port = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { enabled: true, ok: false, message: "[folio] FOLIO_METRICS_PORT 不是有效端口。" };
  }
  const deskPort = mainPort ?? Number(serverEnv(env, "DESK_PORT") ?? DEFAULT_PORT);
  if (Number.isInteger(deskPort) && deskPort === port) {
    return { enabled: true, ok: false, message: "[folio] FOLIO_METRICS_PORT 不能与 DESK_PORT 相同。" };
  }
  const listen = resolveListenHost({
    DESK_BIND: serverEnv(env, "FOLIO_METRICS_BIND"),
    DESK_CONTAINER: serverEnv(env, "DESK_CONTAINER"),
  });
  if (!listen.ok) return { enabled: true, ok: false, message: listen.message.replace("[folio] ", "[folio] FOLIO_METRICS_BIND：") };
  return { enabled: true, ok: true, port, host: listen.host };
}

/** Instance opening values. Does not apply listen-host rejection or the 1..65535 port check. */
export function loadOpenConfig(env: NodeJS.ProcessEnv): ServerOpenConfig {
  const demo = serverEnv(env, "DESK_DEMO") === "1";
  const rawDataDir = serverEnv(env, "DESK_DATA_DIR");
  const dataDir = path.resolve(rawDataDir ?? (demo ? path.join("data", "demo") : path.join("data", "desk")));
  const portText = serverEnv(env, "DESK_PORT") ?? String(DEFAULT_PORT);
  const configuredBase = serverEnv(env, "FOLIO_AGENT_BASE_URL")?.trim();
  const agentBaseUrl = (configuredBase && configuredBase.length > 0 ? configuredBase : loopbackHttpOrigin(portText)).replace(/\/$/, "");
  return {
    demo,
    rawDataDir,
    dataDir,
    portText,
    agentBaseUrl,
    allowedHosts: allowedRequestHosts(serverEnv(env, "DESK_ALLOWED_HOSTS")),
    paseoWebBaseUrl: resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: serverEnv(env, "FOLIO_PASEO_WEB_URL") }),
    webhookAllowedOrigins: parseOutboundWebhookAllowedOrigins(serverEnv(env, "FOLIO_WEBHOOK_ALLOWED_ORIGINS")),
  };
}

export function readAttachmentConfig(env: NodeJS.ProcessEnv): AttachmentStorageConfig {
  const raw = (serverEnv(env, "FOLIO_ATTACHMENT_STORAGE") ?? "local").trim() || "local";
  if (raw !== "local" && raw !== "s3") {
    throw new AttachmentStorageConfigError("FOLIO_ATTACHMENT_STORAGE 只能是 local 或 s3。");
  }
  if (raw === "local") return { backend: "local" };
  const bucket = serverEnv(env, "FOLIO_S3_BUCKET")?.trim() ?? "";
  const region = serverEnv(env, "FOLIO_S3_REGION")?.trim() ?? "";
  if (!bucket) throw new AttachmentStorageConfigError("S3 附件存储需要 FOLIO_S3_BUCKET。");
  if (!region) throw new AttachmentStorageConfigError("S3 附件存储需要 FOLIO_S3_REGION。");
  const accessKeyId = serverEnv(env, "FOLIO_S3_ACCESS_KEY_ID") ?? "";
  const secretAccessKey = serverEnv(env, "FOLIO_S3_SECRET_ACCESS_KEY") ?? "";
  if ((accessKeyId === "") !== (secretAccessKey === "")) {
    throw new AttachmentStorageConfigError("FOLIO_S3_ACCESS_KEY_ID 和 FOLIO_S3_SECRET_ACCESS_KEY 必须同时设置或同时省略。");
  }
  const prefix = (serverEnv(env, "FOLIO_S3_PREFIX") ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (prefix && prefix.split("/").some((part) => !SEGMENT.test(part))) {
    throw new AttachmentStorageConfigError("FOLIO_S3_PREFIX 无效。");
  }
  const force = (serverEnv(env, "FOLIO_S3_FORCE_PATH_STYLE") ?? "").trim();
  return {
    backend: "s3",
    s3: {
      bucket,
      region,
      endpoint: s3Endpoint(serverEnv(env, "FOLIO_S3_ENDPOINT")),
      forcePathStyle: force === "1" || force === "true",
      prefix,
      accessKeyId: accessKeyId || undefined,
      secretAccessKey: secretAccessKey || undefined,
    },
  };
}

function s3Endpoint(value: string | undefined): string | undefined {
  const endpoint = value?.trim() ?? "";
  if (!endpoint) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 不是合法的 URL。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 只能是 http 或 https。");
  }
  if (url.username || url.password) {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 不能包含用户名或密码。");
  }
  return endpoint;
}
