import { normalizeStageModels, type ModelCandidate } from "@shared/dto/connection.js";
import { isStageKind, isTimeoutEscalationMode, type StageKind, type TimeoutEscalationMode } from "@shared/vocab.js";
import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { isStageTimeoutSeconds } from "@shared/stage-timeout.js";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt.js";
import type { FolioStore } from "../../store/index.js";
import type { WorkflowStageInput } from "../../store/templates.js";
import { assertLocalStagePromptLength } from "../../store/prompt-templates.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { parseOptionalStageRoleId } from "../../roles.js";
import { parseSharedPromptId } from "../../prompt-templates.js";
import type { ShareParseDeps } from "../../template-share-parse.js";
import type { ErrorKey } from "@shared/errors.js";
import { parseStageResourceFields, rejectRetiredResourceFields } from "../resource-pools/settings.js";

const MAX_MODEL_CANDIDATES = 16;

// Setup retains the submitted stage projection. A key from another input
// shape (for example a review brief's "options") is not a stage field.
const SETUP_STAGE_KEYS: Record<string, true> = {
  position: true, name: true, kind: true, promptTemplate: true, connectionId: true, cwd: true,
  provider: true, modeId: true, thinkingOptionId: true, modelCandidates: true, isolateWorkspace: true,
  delaySeconds: true, waitUntil: true, waitUntilTime: true, waitTimezone: true, autoAdvance: true, defaultRejectPosition: true,
  allowAgentEditTask: true, allowAgentSpawnTasks: true, allowAgentEditFutureStages: true, allowAgentSubmitSetupProposal: true,
  allowAgentDispatch: true, hostWeight: true, resourceClaims: true, roleId: true, sharedPromptId: true,
  timeoutSeconds: true, timeoutEscalation: true,
};

export function setupProposalProtocolKey(container: string, key: string): boolean | undefined {
  switch (container) {
    case "stages": return Object.hasOwn(SETUP_STAGE_KEYS, key);
    case "modelCandidates": return key === "provider" || key === "modeId" || key === "thinkingOptionId";
    case "resourceClaims": return key === "poolId" || key === "cost";
    default: return Object.hasOwn(SETUP_STAGE_KEYS, container) ? false : undefined;
  }
}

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

export function parseStages(
  value: unknown,
  opts: { store?: FolioStore; projectId?: string | null; preserveIds?: boolean; forbidSetupSubmitKey?: ErrorKey } = {},
): WorkflowStageInput[] {
  if (!Array.isArray(value) || value.length === 0) throw httpError(400, "bad_stages", "stage_config.stages_required");
  if (value.length > 30) throw httpError(400, "bad_stages", "stage_config.stages_too_many");
  const stages = value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw httpError(400, "bad_stages", "setup.stage_malformed");
    const record = item as Record<string, unknown>;
    const id = opts.preserveIds ? record.id : undefined;
    if (id !== undefined && (typeof id !== "string" || !id.trim() || id.length > 80)) {
      throw httpError(400, "bad_stages", "stage_config.stage_id");
    }
    const kind = stageKindOf(text(record.kind, "阶段类型", 1, 40));
    const sharedPromptId = parseSharedPromptId(record.sharedPromptId, kind);
    const rawPrompt = record.promptTemplate;
    if (typeof rawPrompt === "string") assertLocalStagePromptLength(rawPrompt, Boolean(sharedPromptId));
    const position = record.position === undefined ? index : positionOf(record.position);
    if (kind === "delay") assertDelayHasNoExecutionConfig(record);
    const timers = timerConfigOf(kind, record);
    const timeout = timeoutPolicyOf(kind, record);
    if (kind === "delay" && record.autoAdvance === false) {
      throw httpError(400, "bad_field", "stage_config.delay_auto_advance");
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
    const resources = parseStageResourceFields(opts.store ?? null, kind, record, {
      projectId: opts.projectId ?? null,
      requireDefined: true,
    });
    return {
      ...(id ? { id } : {}),
      position,
      name: text(record.name, "阶段名", 1, 80),
      kind,
      prompt_template: rawPrompt === undefined ? "" : sharedPromptId && typeof rawPrompt === "string"
        ? rawPrompt : text(rawPrompt, "阶段说明", 0, STAGE_PROMPT_MAX_LENGTH),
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
      allow_agent_dispatch: allowAgentDispatchOf(kind, record.allowAgentDispatch),
      host_weight: resources.hostWeight ?? null,
      resource_claims_json: resources.resourceClaimsJson ?? "[]",
      role_id: roleIdOf(kind, record.roleId),
      shared_prompt_id: sharedPromptId,
      timeout_seconds: timeout.timeout_seconds,
      timeout_escalation: timeout.timeout_escalation,
    };
  });
  const positions = stages.map((stage) => stage.position).sort((left, right) => left - right);
  if (positions.some((position, index) => position !== index)) {
    throw httpError(400, "bad_position", "stage_config.position_sequence");
  }
  for (const stage of stages) {
    if (stage.default_reject_position === null) continue;
    const target = stages.find((item) => item.position === stage.default_reject_position);
    if (!target || target.position >= stage.position) {
      throw httpError(400, "bad_field", "stage_config.reject_target_earlier");
    }
  }
  assertWorkspaceIsolation(stages, opts.store);
  if (opts.forbidSetupSubmitKey) {
    if (stages.some((stage) => stage.shared_prompt_id)) throw httpError(400, "bad_field", "stage_config.setup_shared_prompt_forbidden");
    if (stages.some((stage) => stage.allow_agent_submit_setup_proposal === 1)) throw httpError(400, "bad_field", opts.forbidSetupSubmitKey);
    if (stages.some((stage) => stage.allow_agent_dispatch === 1)) throw httpError(400, "bad_field", "setup.workflow_dispatch_forbidden");
  }
  return stages.sort((left, right) => left.position - right.position);
}

function assertWorkspaceIsolation(stages: WorkflowStageInput[], store?: FolioStore | null): void {
  for (const stage of stages) {
    if (stage.kind === "human_only" && stage.isolate_workspace === 1) {
      throw httpError(400, "bad_isolation", "stage_config.human_isolation");
    }
    if (stage.isolate_workspace === 1 && stage.connection_id && store?.connections.getConnection(stage.connection_id)?.driver_type === "webhook") {
      throw httpError(400, "bad_isolation", "connection.webhook_no_worktree");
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
    throw httpError(400, "bad_isolation", "stage_config.isolation_follower", { name: owner?.name ?? "" });
  }
}

export function parseCatalogConnectionId(store: FolioStore, value: unknown): string {
  const connection = typeof value === "string" && value ? store.connections.getConnection(value) : null;
  if (!connection) {
    throw httpError(400, "bad_catalog_connection", "stage_config.catalog_connection");
  }
  if (connection.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  return connection.id;
}

export function templateNeedsCatalogConnection(store: FolioStore, stages: ReadonlyArray<{ kind: string; connection_id: string | null }>): boolean {
  return stages.some((stage) => stage.kind === "agent" && (!stage.connection_id || store.connections.getConnection(stage.connection_id)?.driver_type !== "webhook"));
}

function parseCandidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) throw httpError(400, "bad_models", "patch.candidates_list");
  if (value.length > MAX_MODEL_CANDIDATES) throw httpError(400, "bad_models", "patch.candidates_too_many");
  const seen: Record<string, true> = {};
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw httpError(400, "bad_models", "patch.candidate_malformed");
    const record = item as Record<string, unknown>;
    if (Object.hasOwn(record, "fast") && typeof record.fast !== "boolean") throw httpError(400, "bad_models", "patch.candidate_fast");
    const candidate = {
      provider: text(record.provider, "候选模型", 1, 200),
      modeId: blankToNull(record.modeId),
      thinkingOptionId: blankToNull(record.thinkingOptionId),
      ...(typeof record.fast === "boolean" ? { fast: record.fast } : {}),
    };
    assertProviderModel(candidate.provider);
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen[key]) throw httpError(400, "bad_models", "patch.candidates_duplicate");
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
  if (!name || !model) throw httpError(400, "bad_models", "patch.model_format");
}

function positionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw httpError(400, "bad_position", "stage_config.position_sequence");
  }
  return value;
}

function blankToNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  return text(value, "字段", 1, 2000);
}

export function stageKindOf(value: string): StageKind {
  if (isStageKind(value)) return value;
  throw httpError(400, "bad_kind", "patch.stage_kind");
}

const MAX_DELAY_SECONDS = 365 * 86400;

function assertDelayHasNoExecutionConfig(record: Record<string, unknown>): void {
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const modeId = typeof record.modeId === "string" ? record.modeId.trim() : "";
  const thinking = typeof record.thinkingOptionId === "string" ? record.thinkingOptionId.trim() : "";
  const candidates = Array.isArray(record.modelCandidates) ? record.modelCandidates : [];
  if (provider || modeId || thinking || candidates.length > 0 || record.isolateWorkspace === true) {
    throw httpError(400, "bad_field", "stage_config.delay_fields");
  }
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
      throw httpError(400, "bad_field", "stage_config.wait_delay_only");
    }
    return { delay_seconds: null, wait_until: null, wait_until_time: null, wait_timezone: null };
  }
  if (hasZone && !hasTime) throw httpError(400, "bad_field", "stage_config.zone_needs_time");
  const selected = [hasSeconds, hasUntil, hasTime].filter(Boolean).length;
  if (selected !== 1) throw httpError(400, "bad_field", "stage_config.wait_mode");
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
    throw httpError(400, "bad_field", "stage_config.delay_seconds");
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
      throw httpError(400, "bad_field", "stage_config.timeout_mode_needs_seconds");
    }
    return { timeout_seconds: null, timeout_escalation: null };
  }
  if (kind !== "agent") {
    throw httpError(400, "bad_field", "stage_config.timeout_agent_only");
  }
  if (!isStageTimeoutSeconds(seconds)) {
    throw httpError(400, "bad_field", "stage_config.timeout_seconds");
  }
  const mode = rawMode ?? "inbox";
  if (typeof mode !== "string" || !isTimeoutEscalationMode(mode)) {
    throw httpError(400, "bad_field", "stage_config.timeout_mode");
  }
  return { timeout_seconds: seconds, timeout_escalation: mode };
}

function clockTimeOf(value: unknown): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw httpError(400, "bad_field", "stage_config.clock_time");
  }
  return value;
}

function ianaZoneOf(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "stage_config.zone_invalid");
  const zone = value.trim();
  if (!zone) throw httpError(400, "bad_field", "stage_config.zone_invalid");
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
  } catch {
    throw httpError(400, "bad_field", "stage_config.zone_invalid");
  }
  return zone;
}


export function canonicalWaitUntil(value: unknown, label = "固定时间点"): string {
  const fail = () => httpError(400, "bad_field", "stage_config.wait_until", { label });
  if (typeof value !== "string") throw fail();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(value.trim());
  if (!match) throw fail();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const zone = match[8] ?? "";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw fail();
  }
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const zoneHour = Number(match[9]);
    const zoneMinute = Number(match[10]);
    if (zoneHour > 23 || zoneMinute > 59) throw fail();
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
    throw fail();
  }
  return new Date(utc).toISOString();
}

export function parseWorkflowFlag(body: Record<string, unknown>, key: "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent"): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.workflow_flag_boolean", { key });
  return value ? 1 : 0;
}

function autoAdvanceOf(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.auto_advance_boolean");
  return value ? 1 : 0;
}

function allowAgentEditTaskOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.allow_edit_task_boolean");
  return value ? 1 : 0;
}

function allowAgentSpawnTasksOf(kind: string, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") {
    throw httpError(400, "bad_field", "stage_config.allow_spawn_tasks_boolean");
  }
  if (value && kind !== "agent") {
    throw httpError(400, "bad_field", "stage_config.allow_spawn_tasks_agent_only");
  }
  return value ? 1 : 0;
}

function allowAgentEditFutureStagesOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.allow_edit_future_boolean");
  if (value && kind !== "agent") throw httpError(400, "bad_field", "patch.agent_only_future_edit");
  return value ? 1 : 0;
}

function allowAgentSubmitSetupProposalOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.allow_setup_proposal_boolean");
  if (value && kind !== "agent") throw httpError(400, "bad_field", "patch.agent_only_setup");
  return value ? 1 : 0;
}

function allowAgentDispatchOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "stage_config.allow_dispatch_boolean");
  if (value && kind !== "agent") throw httpError(400, "bad_field", "patch.agent_only_dispatch");
  return value ? 1 : 0;
}

function roleIdOf(kind: StageKind, value: unknown): string | null {
  const roleId = parseOptionalStageRoleId(value);
  if (roleId !== null && kind !== "agent") {
    throw httpError(400, "bad_field", "stage_config.role_agent_only");
  }
  return roleId;
}

export function maxRejectsOf(value: unknown): number {
  if (value === undefined) return 3;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 20) {
    throw httpError(400, "bad_field", "stage_config.max_rejects");
  }
  return value;
}

function defaultRejectPositionOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw httpError(400, "bad_field", "patch.default_reject_position");
  }
  return value;
}

export function rejectLimitPromptOf(value: unknown): string {
  return text(value ?? "", "超限引导提示词", 0, MAX_REJECT_LIMIT_PROMPT);
}

export function parseTaskStagePolicy(body: Record<string, unknown>, kind: StageKind): { allow_agent_edit_task?: number; allow_agent_edit_future_stages?: number } {
  rejectRetiredResourceFields(body);
  if (["maxRejects", "defaultRejectPosition", "rejectLimitPrompt"].some((key) => Object.hasOwn(body, key))) {
    throw httpError(400, "bad_field", "stage_config.task_policy_template_only");
  }
  const hasEdit = Object.hasOwn(body, "allowAgentEditTask");
  const hasFuture = Object.hasOwn(body, "allowAgentEditFutureStages");
  if (!hasEdit && !hasFuture) throw httpError(400, "bad_field", "stage_config.task_policy_required");
  if (hasEdit && typeof body.allowAgentEditTask !== "boolean") {
    throw httpError(400, "bad_field", "stage_config.allow_edit_task_boolean");
  }
  return {
    ...(hasEdit ? { allow_agent_edit_task: allowAgentEditTaskOf(body.allowAgentEditTask) } : {}),
    ...(hasFuture ? { allow_agent_edit_future_stages: allowAgentEditFutureStagesOf(kind, body.allowAgentEditFutureStages) } : {}),
  };
}

export function flagOf(value: unknown, label: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value ? 1 : 0;
}
