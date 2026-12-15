import { normalizeStageModels, type ModelCandidate } from "@shared/types.js";
import { isStageKind, isTimeoutEscalationMode, type StageKind, type TimeoutEscalationMode } from "@shared/vocab.js";
import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { concurrencyKeyError, concurrencyLimitError, normalizeConcurrencyKey } from "@shared/stage-concurrency.js";
import { isStageTimeoutSeconds } from "@shared/stage-timeout.js";
import type { DeskStore } from "../../store/index.js";
import type { WorkflowStageInput } from "../../store/templates.js";
import { HttpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import type { ShareParseDeps } from "../../template-share-parse.js";

const MAX_MODEL_CANDIDATES = 16;

export function shareParseDeps(): ShareParseDeps {
  return {
    acceptStages: (stages) => { parseStages(stages); },
    stageKind: stageKindOf,
    flag: flagOf,
    canonicalWaitUntil,
    maxRejects: maxRejectsOf,
    workflowFlag: parseWorkflowFlag,
  };
}

export function parseStages(value: unknown, opts: { preserveIds?: boolean } = {}): WorkflowStageInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, "bad_stages", "阶段需要是非空列表。");
  if (value.length > 30) throw new HttpError(400, "bad_stages", "阶段太多。");
  const stages = value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "bad_stages", "阶段格式不对。");
    const record = item as Record<string, unknown>;
    const id = opts.preserveIds ? record.id : undefined;
    if (id !== undefined && (typeof id !== "string" || !id.trim() || id.length > 80)) {
      throw new HttpError(400, "bad_stages", "阶段 ID 格式不对。");
    }
    const kind = stageKindOf(text(record.kind, "阶段类型", 1, 40));
    const position = record.position === undefined ? index : positionOf(record.position);
    if (kind === "delay") assertDelayHasNoExecutionConfig(record);
    const timers = timerConfigOf(kind, record);
    const timeout = timeoutPolicyOf(kind, record);
    if (kind === "delay" && record.autoAdvance === false) {
      throw new HttpError(400, "bad_field", "定时阶段不能关闭自动推进。");
    }
    const models = normalizeStageModels({
      provider: blankToNull(record.provider),
      modeId: blankToNull(record.modeId),
      thinkingOptionId: blankToNull(record.thinkingOptionId),
      modelCandidates: record.modelCandidates === undefined ? null : parseCandidates(record.modelCandidates),
    });
    if (kind !== "delay") {
      for (const candidate of models.modelCandidates) assertProviderModelFormat(candidate.provider);
    }
    return {
      ...(id ? { id } : {}),
      position,
      name: text(record.name, "阶段名", 1, 80),
      kind,
      prompt_template: record.promptTemplate === undefined ? "" : text(record.promptTemplate, "阶段说明", 0, 20000),
      connection_id: blankToNull(record.connectionId),
      cwd: blankToNull(record.cwd),
      provider: kind === "delay" ? null : models.provider,
      mode_id: kind === "delay" ? null : models.modeId,
      thinking_option_id: kind === "delay" ? null : models.thinkingOptionId,
      model_candidates_json: kind === "delay" ? "[]" : JSON.stringify(models.modelCandidates),
      isolate_workspace: kind === "delay" ? 0 : flagOf(record.isolateWorkspace, "并行隔离"),
      delay_seconds: timers.delay_seconds,
      wait_until: timers.wait_until,
      wait_until_time: timers.wait_until_time,
      wait_timezone: timers.wait_timezone,
      auto_advance: kind === "delay" ? 1 : autoAdvanceOf(record.autoAdvance),
      default_reject_position: defaultRejectPositionOf(record.defaultRejectPosition),
      allow_agent_edit_task: allowAgentEditTaskOf(record.allowAgentEditTask),
      allow_agent_spawn_tasks: allowAgentSpawnTasksOf(kind, record.allowAgentSpawnTasks),
      allow_agent_edit_future_stages: allowAgentEditFutureStagesOf(kind, record.allowAgentEditFutureStages),
      allow_agent_submit_setup_proposal: allowAgentSubmitSetupProposalOf(kind, record.allowAgentSubmitSetupProposal),
      ...stageConcurrencyOf(kind, record),
      timeout_seconds: timeout.timeout_seconds,
      timeout_escalation: timeout.timeout_escalation,
    };
  });
  const positions = stages.map((stage) => stage.position).sort((left, right) => left - right);
  if (positions.some((position, index) => position !== index)) {
    throw new HttpError(400, "bad_position", "阶段位置必须从 0 连续编号。");
  }
  for (const stage of stages) {
    if (stage.default_reject_position === null) continue;
    const target = stages.find((item) => item.position === stage.default_reject_position);
    if (!target || target.position >= stage.position) {
      throw new HttpError(400, "bad_field", "默认打回目标必须是更早的阶段。");
    }
  }
  assertWorkspaceIsolation(stages);
  return stages.sort((left, right) => left.position - right.position);
}

function assertWorkspaceIsolation(stages: WorkflowStageInput[]): void {
  for (const stage of stages) {
    if (stage.kind === "human_only" && stage.isolate_workspace === 1) {
      throw new HttpError(400, "bad_isolation", "人工阶段不建 Agent，不能开独立 worktree。");
    }
  }
  const roles = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id, stage.cwd),
  })));
  for (const stage of stages) {
    if (stage.isolate_workspace !== 1) continue;
    const role = roles.get(stage.position);
    if (role?.role !== "follower") continue;
    const owner = stages.find((item) => item.position === role.ownerPosition);
    throw new HttpError(400, "bad_isolation", `同项目前面的阶段「${owner?.name ?? ""}」已开独立 worktree，后面的阶段会复用它，不能再开。`);
  }
}

export function parseCatalogConnectionId(store: DeskStore, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || !store.connections.getConnection(value)) {
    throw new HttpError(400, "bad_catalog_connection", "模型目录宿主机不存在或格式不对。");
  }
  return value;
}

export function templateNeedsCatalogConnection(stages: ReadonlyArray<{ kind: string }>): boolean {
  return stages.some((stage) => stage.kind === "agent");
}

function parseCandidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) throw new HttpError(400, "bad_models", "候选模型需要是列表。");
  if (value.length > MAX_MODEL_CANDIDATES) throw new HttpError(400, "bad_models", "候选模型太多。");
  const seen: Record<string, true> = {};
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "bad_models", "候选模型格式不对。");
    const record = item as Record<string, unknown>;
    const candidate = {
      provider: text(record.provider, "候选模型", 1, 200),
      modeId: blankToNull(record.modeId),
      thinkingOptionId: blankToNull(record.thinkingOptionId),
    };
    assertProviderModel(candidate.provider);
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen[key]) throw new HttpError(400, "bad_models", "候选模型不能重复。");
    seen[key] = true;
    return candidate;
  });
}

function assertProviderModel(provider: string): void {
  assertProviderModelFormat(provider);
}

function assertProviderModelFormat(provider: string): void {
  const slash = provider.indexOf("/");
  const name = slash > 0 ? provider.slice(0, slash).trim() : "";
  const model = slash >= 0 ? provider.slice(slash + 1).trim() : "";
  if (!name || !model) throw new HttpError(400, "bad_models", "模型必须是 provider/model。");
}

function positionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_position", "阶段位置必须从 0 连续编号。");
  }
  return value;
}

function blankToNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  return text(value, "字段", 1, 2000);
}

export function stageKindOf(value: string): StageKind {
  if (isStageKind(value)) return value;
  throw new HttpError(400, "bad_kind", "阶段类型只能是 agent、human_only 或 delay。");
}

const MAX_DELAY_SECONDS = 365 * 86400;

function assertDelayHasNoExecutionConfig(record: Record<string, unknown>): void {
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const modeId = typeof record.modeId === "string" ? record.modeId.trim() : "";
  const thinking = typeof record.thinkingOptionId === "string" ? record.thinkingOptionId.trim() : "";
  const candidates = Array.isArray(record.modelCandidates) ? record.modelCandidates : [];
  if (provider || modeId || thinking || candidates.length > 0 || record.isolateWorkspace === true) {
    throw new HttpError(400, "bad_field", "定时阶段不能配置模型或并行隔离。");
  }
}

function stageConcurrencyOf(kind: StageKind, record: Record<string, unknown>): { max_concurrency: number | null; concurrency_key: string | null } {
  const maxConcurrency = record.maxConcurrency === undefined ? null : record.maxConcurrency;
  const concurrencyKey = record.concurrencyKey === undefined ? null : record.concurrencyKey;
  let max: number | null = null;
  let key: string | null = null;
  if (maxConcurrency !== null) {
    if (typeof maxConcurrency !== "number" || concurrencyLimitError(maxConcurrency)) {
      throw new HttpError(400, "bad_field", "阶段并发上限须为 1 到 100 的整数，或留空。");
    }
    max = maxConcurrency;
  }
  if (concurrencyKey !== null) {
    if (typeof concurrencyKey !== "string") throw new HttpError(400, "bad_field", "共享并发键须为文字，或留空。");
    const normalized = normalizeConcurrencyKey(concurrencyKey);
    if (normalized && concurrencyKeyError(normalized)) {
      throw new HttpError(400, "bad_field", "共享并发键须为 1 到 80 个字符，且不能含控制字符。");
    }
    key = normalized;
  }
  if (kind !== "agent" && (max !== null || key !== null)) {
    throw new HttpError(400, "bad_field", "只有代理阶段可以设置并发上限或共享并发键。");
  }
  return { max_concurrency: max, concurrency_key: key };
}

function timerConfigOf(kind: StageKind, record: Record<string, unknown>): {
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
} {
  const hasSeconds = record.delaySeconds !== undefined && record.delaySeconds !== null;
  const hasUntil = record.waitUntil !== undefined && record.waitUntil !== null;
  const hasTime = record.waitUntilTime !== undefined && record.waitUntilTime !== null;
  const hasZone = record.waitTimezone !== undefined && record.waitTimezone !== null;
  if (kind !== "delay") {
    if (hasSeconds || hasUntil || hasTime || hasZone) {
      throw new HttpError(400, "bad_field", "只有定时阶段可以设置等待时间。");
    }
    return { delay_seconds: null, wait_until: null, wait_until_time: null, wait_timezone: null };
  }
  if (hasZone && !hasTime) throw new HttpError(400, "bad_field", "时区只能和每日时刻一起使用。");
  const selected = [hasSeconds, hasUntil, hasTime].filter(Boolean).length;
  if (selected !== 1) throw new HttpError(400, "bad_field", "定时阶段必须且只能设置一种等待方式。");
  if (hasSeconds) {
    return { delay_seconds: delaySecondsOf(record.delaySeconds), wait_until: null, wait_until_time: null, wait_timezone: null };
  }
  if (hasUntil) {
    return { delay_seconds: null, wait_until: canonicalWaitUntil(record.waitUntil), wait_until_time: null, wait_timezone: null };
  }
  return {
    delay_seconds: null,
    wait_until: null,
    wait_until_time: clockTimeOf(record.waitUntilTime),
    wait_timezone: hasZone ? ianaZoneOf(record.waitTimezone) : "Asia/Shanghai",
  };
}

function delaySecondsOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DELAY_SECONDS) {
    throw new HttpError(400, "bad_field", "相对延时必须是 1 到 365 天的整数秒。");
  }
  return value;
}

function timeoutPolicyOf(kind: StageKind, record: Record<string, unknown>): {
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
} {
  const seconds = record.timeoutSeconds;
  const rawMode = record.timeoutEscalation;
  if (seconds === undefined || seconds === null) {
    if (rawMode !== undefined && rawMode !== null) {
      throw new HttpError(400, "bad_field", "配置超时升级提醒方式前请先设置超时秒数。");
    }
    return { timeout_seconds: null, timeout_escalation: null };
  }
  if (kind !== "agent") {
    throw new HttpError(400, "bad_field", "只有 Agent 阶段可以配置超时升级。");
  }
  if (!isStageTimeoutSeconds(seconds)) {
    throw new HttpError(400, "bad_field", "超时秒数必须是 60 到 30 天的整数。");
  }
  const mode = rawMode ?? "inbox";
  if (typeof mode !== "string" || !isTimeoutEscalationMode(mode)) {
    throw new HttpError(400, "bad_field", "超时升级提醒方式只能是 inbox 或 inbox_and_notify。");
  }
  return { timeout_seconds: seconds, timeout_escalation: mode };
}

function clockTimeOf(value: unknown): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new HttpError(400, "bad_field", "每日时刻必须是 HH:mm。");
  }
  return value;
}

function ianaZoneOf(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", "时区无效。");
  const zone = value.trim();
  if (!zone) throw new HttpError(400, "bad_field", "时区无效。");
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
  } catch {
    throw new HttpError(400, "bad_field", "时区无效。");
  }
  return zone;
}


export function canonicalWaitUntil(value: unknown, label = "固定时间点"): string {
  const message = `${label}必须是带时区的 ISO-8601。`;
  if (typeof value !== "string") throw new HttpError(400, "bad_field", message);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(value.trim());
  if (!match) throw new HttpError(400, "bad_field", message);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const zone = match[8] ?? "";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw new HttpError(400, "bad_field", message);
  }
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const zoneHour = Number(match[9]);
    const zoneMinute = Number(match[10]);
    if (zoneHour > 23 || zoneMinute > 59) throw new HttpError(400, "bad_field", message);
    offsetMinutes = sign * (zoneHour * 60 + zoneMinute);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60_000;
  const civil = new Date(utc + offsetMinutes * 60_000);
  if (
    civil.getUTCFullYear() !== year ||
    civil.getUTCMonth() !== month - 1 ||
    civil.getUTCDate() !== day ||
    civil.getUTCHours() !== hour ||
    civil.getUTCMinutes() !== minute ||
    civil.getUTCSeconds() !== second
  ) {
    throw new HttpError(400, "bad_field", message);
  }
  return new Date(utc).toISOString();
}

export function parseWorkflowFlag(body: Record<string, unknown>, key: "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent"): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${key} 必须是布尔值。`);
  return value ? 1 : 0;
}

function autoAdvanceOf(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "自动推进需要是布尔值。");
  return value ? 1 : 0;
}

function allowAgentEditTaskOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 编辑任务需求正文需要是布尔值。");
  return value ? 1 : 0;
}

function allowAgentSpawnTasksOf(kind: string, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") {
    throw new HttpError(400, "bad_field", "允许阶段 Agent 创建子任务需要是布尔值。", undefined, "Allowing the stage agent to create child tasks must be a boolean.");
  }
  if (value && kind !== "agent") {
    throw new HttpError(400, "bad_field", "只有代理阶段可以创建子任务。", undefined, "Only an agent stage can create child tasks.");
  }
  return value ? 1 : 0;
}

function allowAgentEditFutureStagesOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 调整后续未开始阶段需要是布尔值。");
  if (value && kind !== "agent") throw new HttpError(400, "bad_field", "只有 Agent 阶段可以允许调整后续未开始阶段。");
  return value ? 1 : 0;
}

function allowAgentSubmitSetupProposalOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 提交初始化方案需要是布尔值。");
  if (value && kind !== "agent") throw new HttpError(400, "bad_field", "只有 Agent 阶段可以提交初始化方案。");
  return value ? 1 : 0;
}

export function maxRejectsOf(value: unknown): number {
  if (value === undefined) return 3;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 20) {
    throw new HttpError(400, "bad_field", "打回提示阈值必须是 1 到 20 的整数。");
  }
  return value;
}

function defaultRejectPositionOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_field", "默认打回目标必须是阶段位置。");
  }
  return value;
}

export function rejectLimitPromptOf(value: unknown): string {
  return text(value ?? "", "超限引导提示词", 0, MAX_REJECT_LIMIT_PROMPT);
}

export function parseTaskStagePolicy(body: Record<string, unknown>, kind: StageKind): { allow_agent_edit_task?: number; allow_agent_edit_future_stages?: number } {
  if (["maxRejects", "defaultRejectPosition", "rejectLimitPrompt"].some((key) => Object.hasOwn(body, key))) {
    throw new HttpError(400, "bad_field", "打回提示阈值、默认打回目标和超限引导提示词请在流程模板配置，不支持在任务内修改。");
  }
  const hasEdit = Object.hasOwn(body, "allowAgentEditTask");
  const hasFuture = Object.hasOwn(body, "allowAgentEditFutureStages");
  if (!hasEdit && !hasFuture) throw new HttpError(400, "bad_field", "请指定要修改的阶段策略。");
  if (hasEdit && typeof body.allowAgentEditTask !== "boolean") {
    throw new HttpError(400, "bad_field", "允许阶段 Agent 编辑任务需求正文需要是布尔值。");
  }
  return {
    ...(hasEdit ? { allow_agent_edit_task: allowAgentEditTaskOf(body.allowAgentEditTask) } : {}),
    ...(hasFuture ? { allow_agent_edit_future_stages: allowAgentEditFutureStagesOf(kind, body.allowAgentEditFutureStages) } : {}),
  };
}

export function flagOf(value: unknown, label: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
  return value ? 1 : 0;
}
