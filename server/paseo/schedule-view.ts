import type { ScheduleDetailDto, ScheduleRunDto, ScheduleSummaryDto, ScheduleTargetDto } from "@shared/dto/schedules.js";
import { redactSensitiveText } from "../redact.js";
import type { ScheduleRecordRaw, ScheduleRunRaw, ScheduleTargetRaw } from "./schedule-session.js";

const SENSITIVE_KEY = /authorization|token|secret|password|passwd|api[_-]?key|cookie|credential|private[_-]?key|access[_-]?key/i;
const URL_IN_TEXT = /(?:https?|wss?):\/\/[^\s<>"'`]+/gi;
const SENSITIVE_QUERY: Record<string, true> = {
  token: true,
  key: true,
  apikey: true,
  api_key: true,
  secret: true,
  access_token: true,
  auth: true,
  sig: true,
  signature: true,
  password: true,
};

export function presentSchedule(connectionId: string, connectionName: string, raw: ScheduleRecordRaw, secrets: readonly string[]): ScheduleDetailDto {
  return {
    ...presentSummary(connectionId, connectionName, raw, secrets),
    runs: (raw.runs ?? []).map((run) => presentRun(run, secrets)),
  };
}

export function presentSummary(connectionId: string, connectionName: string, raw: ScheduleRecordRaw, secrets: readonly string[]): ScheduleSummaryDto {
  const rawPrompt = raw.prompt ?? "";
  const prompt = redactText(rawPrompt, secrets);
  return {
    id: raw.id,
    connectionId,
    connectionName,
    name: raw.name == null ? null : redactText(raw.name, secrets),
    prompt,
    promptRedacted: prompt !== rawPrompt,
    cadence: presentCadence(raw.cadence, secrets),
    target: presentTarget(raw.target, secrets),
    status: raw.status,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    nextRunAt: raw.nextRunAt,
    lastRunAt: raw.lastRunAt,
    pausedAt: raw.pausedAt,
    expiresAt: raw.expiresAt,
    maxRuns: raw.maxRuns,
  };
}

export function presentRun(run: ScheduleRunRaw, secrets: readonly string[]): ScheduleRunDto {
  return {
    id: run.id,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    status: run.status,
    agentId: run.agentId,
    workspaceId: run.workspaceId ?? null,
    output: run.output == null ? null : redactText(run.output, secrets),
    error: run.error == null ? null : redactText(run.error, secrets),
  };
}

function presentTarget(target: ScheduleTargetRaw, secrets: readonly string[]): ScheduleTargetDto {
  if (!target || target.type === "agent") return { type: "agent", agentId: redactText(target?.agentId ?? "", secrets) };
  const config = target.config ?? { provider: "", cwd: "" };
  const next: Extract<ScheduleTargetDto, { type: "new-agent" }>["config"] = {
    provider: redactText(config.provider ?? "", secrets),
    cwd: redactText(config.cwd ?? "", secrets),
  };
  if (config.model !== undefined) next.model = config.model == null ? null : redactText(config.model, secrets);
  if (config.modeId !== undefined) next.modeId = config.modeId == null ? null : redactText(config.modeId, secrets);
  if (config.thinkingOptionId !== undefined) next.thinkingOptionId = config.thinkingOptionId == null ? null : redactText(config.thinkingOptionId, secrets);
  if (config.archiveOnFinish !== undefined) next.archiveOnFinish = config.archiveOnFinish;
  if (config.isolation !== undefined) next.isolation = config.isolation;
  if (config.title !== undefined) next.title = config.title == null ? null : redactText(config.title, secrets);
  if (config.systemPrompt !== undefined) next.systemPrompt = config.systemPrompt == null ? null : redactText(config.systemPrompt, secrets);
  if (config.mcpServers) next.mcpServers = redactMcpServers(config.mcpServers, secrets);
  return { type: "new-agent", config: next };
}

function redactMcpServers(servers: Record<string, unknown>, secrets: readonly string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers)) {
    out[redactText(name, secrets)] = redactMcpRecord(asRecord(server) ?? {}, secrets);
  }
  return out;
}

function redactMcpRecord(record: Record<string, unknown>, secrets: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const safeKey = redactText(key, secrets);
    const lowered = key.toLowerCase();
    if (lowered === "headers" || lowered === "env") {
      out[safeKey] = redactHeaderEnv(value, secrets);
      continue;
    }
    if (SENSITIVE_KEY.test(key)) {
      out[safeKey] = "[redacted]";
      continue;
    }
    if (lowered === "url" && typeof value === "string") {
      out[safeKey] = redactText(value, secrets);
      continue;
    }
    if (lowered === "args" && Array.isArray(value)) {
      out[safeKey] = value.map((item) => redactMcpValue(item, secrets));
      continue;
    }
    if ((lowered === "type" || lowered === "command") && typeof value === "string") {
      out[safeKey] = redactText(value, secrets);
      continue;
    }
    out[safeKey] = redactMcpValue(value, secrets);
  }
  return out;
}

function redactBag(record: Record<string, unknown>, secrets: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(record)) out[redactText(key, secrets)] = "[redacted]";
  return out;
}

function redactHeaderEnv(value: unknown, secrets: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => headerEnvElement(item, secrets));
  const record = asRecord(value);
  if (record) return redactBag(record, secrets);
  return "[redacted]";
}

function headerEnvElement(item: unknown, secrets: readonly string[]): string {
  if (typeof item === "string") {
    const named = headerName(item);
    return named ? redactText(named, secrets) : "[redacted]";
  }
  if (Array.isArray(item)) {
    const key = item[0];
    if (typeof key === "string" || typeof key === "number") return redactText(String(key), secrets);
    return "[redacted]";
  }
  const record = asRecord(item);
  if (!record) return "[redacted]";
  const key = record.name ?? record.key ?? record.header;
  if (typeof key === "string" && key.trim() !== "") return redactText(key, secrets);
  return "[redacted]";
}

function headerName(value: string): string | null {
  const colon = value.indexOf(":");
  const eq = value.indexOf("=");
  const cut = colon >= 0 && (eq < 0 || colon < eq) ? colon : eq;
  if (cut <= 0) return null;
  const name = value.slice(0, cut).trim();
  if (!name || /\s/.test(name)) return null;
  return name;
}

function redactMcpValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || value == null) return value;
  if (Array.isArray(value)) return value.map((item) => redactMcpValue(item, secrets));
  const record = asRecord(value);
  if (!record) return redactText(String(value), secrets);
  return redactMcpRecord(record, secrets);
}

function redactText(value: string, secrets: readonly string[]): string {
  return redactScheduleText(value, secrets);
}

export function redactScheduleText(value: string, secrets: readonly string[]): string {
  return redactSensitiveText(redactEmbeddedUrls(value), secrets);
}

function presentCadence(cadence: ScheduleRecordRaw["cadence"], secrets: readonly string[]): ScheduleDetailDto["cadence"] {
  if (cadence.type === "every") return { type: "every", everyMs: cadence.everyMs };
  return {
    type: "cron",
    expression: redactText(cadence.expression, secrets),
    ...(cadence.timezone !== undefined ? { timezone: redactText(cadence.timezone, secrets) } : {}),
  };
}

function redactEmbeddedUrls(value: string): string {
  return value.replace(URL_IN_TEXT, (match) => redactOneUrl(match));
}

function redactOneUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = "[redacted]";
      url.password = "";
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY[key.toLowerCase()]) url.searchParams.set(key, "[redacted]");
    }
    return url.toString();
  } catch {
    return raw
      .replace(/^((?:https?|wss?):\/\/)[^/\s@]+@/i, "$1[redacted]@")
      .replace(/([?&])(token|key|apikey|api_key|secret|access_token|auth|sig|signature|password)=[^&#\s]*/gi, "$1$2=[redacted]");
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
