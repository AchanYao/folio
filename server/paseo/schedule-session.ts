import { renderError, type ErrorKey } from "@shared/errors.js";
import { AGENT_LANGUAGE, explainedErrorBody } from "../i18n.js";
import { redactSensitiveText } from "../redact.js";
import { explainedError, explainScheduleError, isScheduleCapabilityFailure, isScheduleProtocolMismatch, isScheduleTimeout, readExplained, rewriteExplained, scrubExplained, type ExplainedError } from "./explain.js";

type ScheduleCadenceRaw =
  | { type: "cron"; expression: string; timezone?: string }
  | { type: "every"; everyMs: number };

type ScheduleNewAgentConfig = {
  provider: string;
  model?: string | null;
  cwd: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  archiveOnFinish?: boolean;
  isolation?: "local" | "worktree";
  title?: string | null;
  systemPrompt?: string | null;
  providerOptions?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
};

export type ScheduleTargetRaw =
  | { type: "agent"; agentId: string }
  | { type: "new-agent"; config: ScheduleNewAgentConfig };

export type ScheduleRunRaw = {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "succeeded" | "failed";
  agentId: string | null;
  workspaceId?: string | null;
  output: string | null;
  error: string | null;
};

export type ScheduleRecordRaw = {
  id: string;
  name: string | null;
  prompt: string;
  cadence: ScheduleCadenceRaw;
  target: ScheduleTargetRaw;
  status: "active" | "paused" | "completed";
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
  runs?: ScheduleRunRaw[];
};

export type ScheduleCreateInput = {
  prompt: string;
  name?: string | null;
  cadence: { type: "cron"; expression: string; timezone?: string };
  target: { type: "new-agent"; config: ScheduleNewAgentConfig } | { type: "agent"; agentId: string };
  maxRuns?: number;
  expiresAt?: string;
  runOnCreate?: boolean;
};

export type ScheduleUpdateInput = {
  name?: string | null;
  prompt?: string;
  cadence?: { type: "cron"; expression: string; timezone?: string };
  newAgentConfig?: {
    provider?: string;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
    archiveOnFinish?: boolean;
    isolation?: "local" | "worktree";
    cwd?: string;
  };
  maxRuns?: number | null;
  expiresAt?: string | null;
};

type ScheduleRpc = { error: string | null };
type ScheduleListRpc = ScheduleRpc & { schedules: unknown[] };
type ScheduleSingleRpc = ScheduleRpc & { schedule: object | null };
type ScheduleLogsRpc = ScheduleRpc & { runs: unknown[] };
type ScheduleId = { id: string };

type ScheduleDaemon = {
  scheduleList(): Promise<ScheduleListRpc>;
  scheduleInspect(input: ScheduleId): Promise<ScheduleSingleRpc>;
  scheduleLogs(input: ScheduleId): Promise<ScheduleLogsRpc>;
  scheduleCreate(input: Omit<ScheduleCreateInput, "target" | "name"> & {
    name?: string;
    target: { type: "agent"; agentId: string } | { type: "new-agent"; config: ReturnType<typeof wireNewAgent> };
  }): Promise<ScheduleSingleRpc>;
  scheduleUpdate(input: ScheduleId & Omit<ScheduleUpdateInput, "newAgentConfig"> & {
    newAgentConfig?: NonNullable<ScheduleUpdateInput["newAgentConfig"]>;
  }): Promise<ScheduleSingleRpc>;
  schedulePause(input: ScheduleId): Promise<ScheduleSingleRpc>;
  scheduleResume(input: ScheduleId): Promise<ScheduleSingleRpc>;
  scheduleRunOnce(input: ScheduleId): Promise<ScheduleSingleRpc>;
  scheduleDelete(input: ScheduleId): Promise<ScheduleRpc>;
};

export function splitProviderModel(provider: string, model?: string | null): { provider: string; model?: string } {
  const explicit = model?.trim();
  if (explicit) return { provider: provider.trim(), model: explicit };
  const raw = provider.trim();
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  return { provider: raw };
}

function assertNoScheduleMcp(config: { mcpServers?: unknown } | null | undefined): void {
  if (config && Object.prototype.hasOwnProperty.call(config, "mcpServers")) {
    throw Object.assign(new Error(renderError("paseo.schedule_mcp_servers", "zh")), { code: "mcp_injection_disabled" });
  }
}

export function normalizeNewAgentConfig(config: ScheduleNewAgentConfig): ScheduleNewAgentConfig {
  assertNoScheduleMcp(config);
  const split = splitProviderModel(config.provider, config.model);
  return {
    provider: split.provider,
    cwd: config.cwd,
    ...(split.model ? { model: split.model } : {}),
    ...(config.modeId ? { modeId: config.modeId } : {}),
    ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
    ...(typeof config.archiveOnFinish === "boolean" ? { archiveOnFinish: config.archiveOnFinish } : {}),
    ...(config.isolation ? { isolation: config.isolation } : {}),
    ...(config.title ? { title: config.title } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    ...(config.providerOptions ? { providerOptions: config.providerOptions } : {}),
  };
}

function asScheduleError(error: unknown): Error {
  if (isScheduleTimeout(error)) {
    const explained = explainedError("schedule_timeout", "paseo.schedule_timeout");
    return Object.assign(new Error(explained.message), { explained, code: "schedule_timeout", cause: error });
  }
  if (!isScheduleCapabilityFailure(error) && !isScheduleProtocolMismatch(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const explained = explainScheduleError(error);
  return Object.assign(new Error(explained.message), { explained, code: explained.code, cause: error });
}

async function callSchedule<T extends ScheduleRpc>(work: Promise<T>, kind: "read" | "write" = "read"): Promise<T> {
  try {
    const payload = await work;
    if (payload.error) throw new Error(payload.error);
    return payload;
  } catch (error) {
    if (kind === "read" && isScheduleTimeout(error)) throw error instanceof Error ? error : new Error(String(error));
    throw asScheduleError(error);
  }
}

function daemonOf(daemon: ScheduleDaemon | null): ScheduleDaemon {
  if (daemon) return daemon;
  throw asScheduleError(new Error("unsupported schedule rpc"));
}

function readSchedule(value: unknown): ScheduleRecordRaw {
  if (!value || typeof value !== "object") throw new Error(renderError("paseo.schedule_missing", "zh"));
  return value as ScheduleRecordRaw;
}

function readRuns(value: unknown): ScheduleRunRaw[] {
  if (!Array.isArray(value)) return [];
  return value as ScheduleRunRaw[];
}

export async function listDaemonSchedules(daemon: ScheduleDaemon | null): Promise<ScheduleRecordRaw[]> {
  const payload = await callSchedule(daemonOf(daemon).scheduleList());
  return (payload.schedules ?? []).map(readSchedule);
}

export async function inspectDaemonSchedule(daemon: ScheduleDaemon | null, scheduleId: string): Promise<ScheduleRecordRaw> {
  const payload = await callSchedule(daemonOf(daemon).scheduleInspect({ id: scheduleId }));
  return readSchedule(payload.schedule);
}

export async function daemonScheduleLogs(daemon: ScheduleDaemon | null, scheduleId: string): Promise<ScheduleRunRaw[]> {
  const payload = await callSchedule(daemonOf(daemon).scheduleLogs({ id: scheduleId }));
  return readRuns(payload.runs);
}

export async function createDaemonSchedule(daemon: ScheduleDaemon | null, input: ScheduleCreateInput): Promise<ScheduleRecordRaw> {
  const target = input.target.type === "agent"
    ? { type: "agent" as const, agentId: input.target.agentId }
    : { type: "new-agent" as const, config: wireNewAgent(input.target.config) };
  const payload = await callSchedule(daemonOf(daemon).scheduleCreate({
    prompt: input.prompt,
    cadence: input.cadence,
    target,
    ...(input.name ? { name: input.name } : {}),
    ...(typeof input.maxRuns === "number" ? { maxRuns: input.maxRuns } : {}),
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    ...(typeof input.runOnCreate === "boolean" ? { runOnCreate: input.runOnCreate } : {}),
  }), "write");
  return readSchedule(payload.schedule);
}

export async function updateDaemonSchedule(daemon: ScheduleDaemon | null, scheduleId: string, input: ScheduleUpdateInput): Promise<ScheduleRecordRaw> {
  const payload = await callSchedule(daemonOf(daemon).scheduleUpdate({
    id: scheduleId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.cadence !== undefined ? { cadence: input.cadence } : {}),
    ...(input.newAgentConfig !== undefined ? { newAgentConfig: wireUpdate(input.newAgentConfig) } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  }), "write");
  return readSchedule(payload.schedule);
}

export async function pauseDaemonSchedule(daemon: ScheduleDaemon | null, scheduleId: string): Promise<ScheduleRecordRaw> {
  const payload = await callSchedule(daemonOf(daemon).schedulePause({ id: scheduleId }), "write");
  return readSchedule(payload.schedule);
}

export async function resumeDaemonSchedule(daemon: ScheduleDaemon | null, scheduleId: string): Promise<ScheduleRecordRaw> {
  const payload = await callSchedule(daemonOf(daemon).scheduleResume({ id: scheduleId }), "write");
  return readSchedule(payload.schedule);
}

export type ScheduleRunOnceResult = {
  schedule: ScheduleRecordRaw;
  triggered: true;
  run: ScheduleRunRaw | null;
};

export async function runDaemonScheduleOnce(daemon: ScheduleDaemon | null, scheduleId: string): Promise<ScheduleRunOnceResult> {
  let before: ScheduleRunRaw[] | null;
  try {
    before = await daemonScheduleLogs(daemon, scheduleId);
  } catch {
    before = null;
  }
  const payload = await callSchedule(daemonOf(daemon).scheduleRunOnce({ id: scheduleId }), "write");
  const schedule = readSchedule(payload.schedule);
  const known = new Set((before ?? []).map((run) => run.id));
  const added = before ? (schedule.runs ?? []).filter((run) => run.id && !known.has(run.id)) : [];
  return { schedule, triggered: true, run: added.length === 1 ? added[0] ?? null : null };
}

export async function deleteDaemonSchedule(daemon: ScheduleDaemon | null, scheduleId: string): Promise<void> {
  await callSchedule(daemonOf(daemon).scheduleDelete({ id: scheduleId }), "write");
}

function wireNewAgent(config: ScheduleNewAgentConfig): {
  provider: string;
  cwd: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  archiveOnFinish?: boolean;
  isolation?: "local" | "worktree";
  title?: string | null;
  systemPrompt?: string;
  providerOptions?: Record<string, unknown>;
} {
  const normalized = normalizeNewAgentConfig(config);
  return {
    provider: normalized.provider,
    cwd: normalized.cwd,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.modeId ? { modeId: normalized.modeId } : {}),
    ...(normalized.thinkingOptionId ? { thinkingOptionId: normalized.thinkingOptionId } : {}),
    ...(typeof normalized.archiveOnFinish === "boolean" ? { archiveOnFinish: normalized.archiveOnFinish } : {}),
    ...(normalized.isolation ? { isolation: normalized.isolation } : {}),
    ...(normalized.title ? { title: normalized.title } : {}),
    ...(normalized.systemPrompt ? { systemPrompt: normalized.systemPrompt } : {}),
    ...(normalized.providerOptions ? { providerOptions: normalized.providerOptions } : {}),
  };
}

export type HostScheduleFailure = {
  error: string;
  errorByLanguage?: { "zh-CN": string; en: string };
};

export function hostScheduleCatalogError(
  key: ErrorKey,
  language: "zh" | "en",
  includeTranslations: boolean,
): HostScheduleFailure {
  const zh = renderError(key, "zh");
  const en = renderError(key, "en");
  return {
    error: language === "en" ? en : zh,
    ...(includeTranslations ? { errorByLanguage: { "zh-CN": zh, en } } : {}),
  };
}

export function formatHostScheduleFailure(
  error: unknown,
  language: "zh" | "en",
  includeTranslations: boolean,
  secrets: readonly string[],
): HostScheduleFailure {
  const attached = readExplained(error);
  if (attached || isScheduleCapabilityFailure(error) || isScheduleProtocolMismatch(error)) {
    const base = attached ?? explainScheduleError(error);
    const cleaned: ExplainedError = rewriteExplained(scrubExplained(base, [...secrets]), (text) => redactSensitiveText(text, secrets));
    const zh = cleaned.message;
    const en = explainedErrorBody(cleaned, AGENT_LANGUAGE).message;
    return {
      error: language === "en" ? en : zh,
      ...(includeTranslations ? { errorByLanguage: { "zh-CN": zh, en } } : {}),
    };
  }
  if (error instanceof Error) {
    // Non-catalog Paseo errors stay pass-through (redacted) without errorByLanguage.
    return { error: redactSensitiveText(error.message, secrets) };
  }
  const zh = redactSensitiveText(renderError("host.schedule_read_failed", "zh"), secrets);
  const en = redactSensitiveText(renderError("host.schedule_read_failed", "en"), secrets);
  return {
    error: language === "en" ? en : zh,
    ...(includeTranslations ? { errorByLanguage: { "zh-CN": zh, en } } : {}),
  };
}

function wireUpdate(input: NonNullable<ScheduleUpdateInput["newAgentConfig"]>): NonNullable<ScheduleUpdateInput["newAgentConfig"]> {
  const out: NonNullable<ScheduleUpdateInput["newAgentConfig"]> = {};
  if (input.provider !== undefined) {
    const split = splitProviderModel(input.provider, input.model);
    out.provider = split.provider;
    if (split.model !== undefined) out.model = split.model;
    else if (input.model !== undefined) out.model = input.model;
  } else if (input.model !== undefined) {
    out.model = input.model;
  }
  if (input.modeId !== undefined) out.modeId = input.modeId;
  if (input.thinkingOptionId !== undefined) out.thinkingOptionId = input.thinkingOptionId;
  if (input.archiveOnFinish !== undefined) out.archiveOnFinish = input.archiveOnFinish;
  if (input.isolation !== undefined) out.isolation = input.isolation;
  if (input.cwd !== undefined) out.cwd = input.cwd;
  return out;
}
