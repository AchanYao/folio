import type { ModelCandidate, StageKind } from "@shared/types.js";
import { normalizeStageModels } from "@shared/types.js";
import { concurrencyKeyError } from "@shared/stage-concurrency.js";
import { HttpError } from "./errors.js";
import type { StartCustomization, StartPolicy } from "./domain/task-workflow.js";
import type { StageFieldPatch, WorkflowPatchOp } from "./domain/workflow-patch.js";
import { maxRejectsOf, parseStages, parseWorkflowFlag, rejectLimitPromptOf } from "./domain/templates/stages.js";

const POLICY_KEYS = ["maxRejects", "rejectLimitPrompt", "archiveAgentOnStageDeliver", "archiveWorkspaceOnWorkflowComplete", "reuseStageAgent"] as const;
const FIELD_KEYS = [
  "name", "promptTemplate", "autoAdvance", "defaultRejectPosition", "provider", "modeId", "thinkingOptionId", "modelCandidates",
  "timeoutSeconds", "timeoutEscalation", "allowAgentEditTask", "allowAgentEditFutureStages", "allowAgentSubmitSetupProposal", "connectionId", "cwd", "isolateWorkspace",
  "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone", "maxConcurrency", "concurrencyKey",
] as const;

export function parseStartCustomization(body: Record<string, unknown>): StartCustomization | null {
  const stagesPresent = Object.hasOwn(body, "stages");
  const patchesPresent = Object.hasOwn(body, "stagePatches");
  const patches = patchesPresent ? body.stagePatches : undefined;
  if (patchesPresent && !Array.isArray(patches)) throw new HttpError(400, "bad_field", "stagePatches 需要是列表。", undefined, "stagePatches must be a list.");
  const patchesActive = Array.isArray(patches) && patches.length > 0;
  const policyPresent = POLICY_KEYS.some((key) => Object.hasOwn(body, key));
  if (stagesPresent && patchesPresent) {
    throw new HttpError(400, "bad_field", "不能同时传入 stages 和 stagePatches。", undefined, "stages and stagePatches cannot be sent together.");
  }
  if (!stagesPresent && !patchesActive) {
    if (policyPresent) {
      throw new HttpError(400, "bad_field", "启动策略只能和自定义 stages 一起使用。", undefined, "Start policy fields can only be sent with custom stages.");
    }
    return null;
  }
  const reason = optionalReason(body.reason);
  if (stagesPresent) {
    if (typeof body.templateId === "string" && body.templateId.trim()) {
      throw new HttpError(400, "bad_field", "自定义 stages 不能同时指定模板。", undefined, "Custom stages cannot be sent with a template.");
    }
    return { mode: "stages", stages: parseStages(body.stages), policy: startPolicy(body), reason };
  }
  if (policyPresent) {
    throw new HttpError(400, "bad_field", "基于模板打补丁时，策略请放进 stagePatches 的 update_policy。", undefined,
      "When patching a template at start, put policy changes in an update_policy operation.");
  }
  return { mode: "patches", ops: parseWorkflowPatchOps(patches), reason };
}

export function parseWorkflowPatchBody(body: Record<string, unknown>): {
  ops: WorkflowPatchOp[];
  reason: string;
  expectedStageId: string | null;
  expectedRunId: string | null;
} {
  if (!Object.hasOwn(body, "expectedStageId") || !Object.hasOwn(body, "expectedRunId")) {
    throw new HttpError(400, "bad_field", "请传入 expectedStageId 和 expectedRunId。", undefined, "expectedStageId and expectedRunId are required.");
  }
  return {
    ops: parseWorkflowPatchOps(body.ops),
    reason: requiredReason(body.reason),
    expectedStageId: expectedId(body.expectedStageId, "expectedStageId"),
    expectedRunId: expectedId(body.expectedRunId, "expectedRunId"),
  };
}

function parseWorkflowPatchOps(value: unknown): WorkflowPatchOp[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 60) {
    throw new HttpError(400, "bad_field", "ops 需要是 1 到 60 条流程补丁。", undefined, "ops must be 1 to 60 workflow patch operations.");
  }
  return value.map((item) => parseOp(item));
}

function startPolicy(body: Record<string, unknown>): StartPolicy {
  const archiveAgent = parseWorkflowFlag(body, "archiveAgentOnStageDeliver");
  const archiveWorkspace = parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete");
  const reuse = parseWorkflowFlag(body, "reuseStageAgent");
  return {
    ...(Object.hasOwn(body, "maxRejects") ? { max_rejects: maxRejectsOf(body.maxRejects) } : {}),
    ...(Object.hasOwn(body, "rejectLimitPrompt") ? { reject_limit_prompt: rejectLimitPromptOf(body.rejectLimitPrompt) } : {}),
    ...(archiveAgent === undefined ? {} : { archive_agent_on_stage_deliver: archiveAgent }),
    ...(archiveWorkspace === undefined ? {} : { archive_workspace_on_workflow_complete: archiveWorkspace }),
    ...(reuse === undefined ? {} : { reuse_stage_agent: reuse }),
  };
}

function parseOp(value: unknown): WorkflowPatchOp {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "bad_field", "流程补丁格式不对。", undefined, "A workflow patch operation is malformed.");
  const record = value as Record<string, unknown>;
  if (record.op === "update_stage") return { op: "update_stage", stageId: idOf(record.stageId, "阶段"), fields: fieldsOf(record.fields) };
  if (record.op === "remove_stage") return { op: "remove_stage", stageId: idOf(record.stageId, "阶段") };
  if (record.op === "reorder_stages") {
    if (!Array.isArray(record.stageIds) || record.stageIds.some((item) => typeof item !== "string" || !item.trim())) {
      throw new HttpError(400, "bad_field", "重排需要阶段 id 列表。", undefined, "Reorder needs a list of stage ids.");
    }
    return { op: "reorder_stages", stageIds: record.stageIds.map((item) => idOf(item, "阶段")) };
  }
  if (record.op === "insert_stage") {
    const stage = stageOf(record.stage);
    if (stage.kind !== "agent" && stage.allow_agent_edit_future_stages === 1) {
      throw new HttpError(400, "bad_field", "只有 Agent 阶段可以允许调整后续未开始阶段。", undefined, "Only an Agent stage can be allowed to edit later stages.");
    }
    if (stage.kind !== "agent" && stage.allow_agent_submit_setup_proposal === 1) {
      throw new HttpError(400, "bad_field", "只有 Agent 阶段可以提交初始化方案。", undefined, "Only an Agent stage can submit a setup proposal.");
    }
    return {
      op: "insert_stage",
      at: indexOf(record.at),
      ...(typeof record.id === "string" ? { id: idOf(record.id, "新阶段") } : {}),
      ...(record.sourceStageId == null || record.sourceStageId === "" ? {} : { sourceStageId: idOf(record.sourceStageId, "来源阶段") }),
      stage,
    };
  }
  if (record.op === "update_policy") return policyOp(record);
  throw new HttpError(400, "bad_field", "未知的流程补丁操作。", undefined, "Unknown workflow patch operation.");
}

function policyOp(record: Record<string, unknown>): WorkflowPatchOp {
  const op: Extract<WorkflowPatchOp, { op: "update_policy" }> = { op: "update_policy" };
  if (Object.hasOwn(record, "maxRejects")) op.max_rejects = maxRejectsOf(record.maxRejects);
  if (Object.hasOwn(record, "rejectLimitPrompt")) op.reject_limit_prompt = rejectLimitPromptOf(record.rejectLimitPrompt);
  for (const [key, column] of [
    ["archiveAgentOnStageDeliver", "archive_agent_on_stage_deliver"],
    ["archiveWorkspaceOnWorkflowComplete", "archive_workspace_on_workflow_complete"],
    ["reuseStageAgent", "reuse_stage_agent"],
  ] as const) {
    if (!Object.hasOwn(record, key)) continue;
    const flag = parseWorkflowFlag(record, key);
    if (flag === undefined) continue;
    op[column] = flag;
  }
  return op;
}

function stageOf(value: unknown): StageFieldPatch & { name: string; kind: StageKind } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "bad_field", "新阶段格式不对。", undefined, "The inserted stage is malformed.");
  const record = value as Record<string, unknown>;
  const kind = kindOf(record.kind);
  const name = patchText(record.name, "阶段名", 1, 80);
  return { name, kind, ...fieldsOf(record, true) };
}

function fieldsOf(value: unknown, skipIdentity = false): StageFieldPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "bad_field", "阶段字段格式不对。", undefined, "Stage fields are malformed.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (skipIdentity && (key === "name" || key === "kind")) continue;
    if (key === "kind" && !skipIdentity) continue;
    if (!FIELD_KEYS.includes(key as typeof FIELD_KEYS[number])) {
      throw new HttpError(400, "bad_field", `不能修改字段 ${key}。`, undefined, `Field ${key} cannot be changed.`);
    }
  }
  const fields: StageFieldPatch = {};
  if (Object.hasOwn(record, "kind") && !skipIdentity) (fields as StageFieldPatch & { kind?: unknown }).kind = record.kind;
  if (Object.hasOwn(record, "name") && !skipIdentity) fields.name = patchText(record.name, "阶段名", 1, 80);
  if (Object.hasOwn(record, "promptTemplate")) fields.prompt_template = patchText(record.promptTemplate, "阶段说明", 0, 20000);
  if (Object.hasOwn(record, "autoAdvance")) fields.auto_advance = flag(record.autoAdvance, "自动推进");
  if (Object.hasOwn(record, "defaultRejectPosition")) fields.default_reject_position = positionOrNull(record.defaultRejectPosition);
  if (Object.hasOwn(record, "allowAgentEditTask")) fields.allow_agent_edit_task = flag(record.allowAgentEditTask, "允许编辑任务正文");
  if (Object.hasOwn(record, "allowAgentEditFutureStages")) fields.allow_agent_edit_future_stages = flag(record.allowAgentEditFutureStages, "允许调整后续阶段");
  if (Object.hasOwn(record, "allowAgentSubmitSetupProposal")) fields.allow_agent_submit_setup_proposal = flag(record.allowAgentSubmitSetupProposal, "允许提交初始化方案");
  if (Object.hasOwn(record, "isolateWorkspace")) fields.isolate_workspace = flag(record.isolateWorkspace, "并行隔离");
  if (Object.hasOwn(record, "connectionId")) fields.connection_id = blank(record.connectionId, 80);
  if (Object.hasOwn(record, "cwd")) fields.cwd = blank(record.cwd, 2000);
  if (Object.hasOwn(record, "delaySeconds")) fields.delay_seconds = nonNegative(record.delaySeconds, "delaySeconds");
  if (Object.hasOwn(record, "timeoutSeconds")) fields.timeout_seconds = nonNegative(record.timeoutSeconds, "timeoutSeconds");
  if (Object.hasOwn(record, "timeoutEscalation")) fields.timeout_escalation = escalation(record.timeoutEscalation);
  if (Object.hasOwn(record, "waitUntil")) fields.wait_until = blank(record.waitUntil, 80);
  if (Object.hasOwn(record, "waitUntilTime")) fields.wait_until_time = blank(record.waitUntilTime, 8);
  if (Object.hasOwn(record, "waitTimezone")) fields.wait_timezone = blank(record.waitTimezone, 80);
  if (Object.hasOwn(record, "maxConcurrency")) fields.max_concurrency = concurrencyLimitField(record.maxConcurrency);
  if (Object.hasOwn(record, "concurrencyKey")) fields.concurrency_key = concurrencyKeyField(record.concurrencyKey);
  if (Object.hasOwn(record, "modelCandidates") || Object.hasOwn(record, "provider") || Object.hasOwn(record, "modeId") || Object.hasOwn(record, "thinkingOptionId")) {
    const models = normalizeStageModels({
      provider: Object.hasOwn(record, "provider") ? blank(record.provider, 200) : null,
      modeId: Object.hasOwn(record, "modeId") ? blank(record.modeId, 2000) : null,
      thinkingOptionId: Object.hasOwn(record, "thinkingOptionId") ? blank(record.thinkingOptionId, 2000) : null,
      modelCandidates: Object.hasOwn(record, "modelCandidates") ? candidates(record.modelCandidates) : null,
    });
    for (const candidate of models.modelCandidates) assertProviderModel(candidate.provider);
    fields.provider = models.provider;
    fields.mode_id = models.modeId;
    fields.thinking_option_id = models.thinkingOptionId;
    fields.model_candidates_json = JSON.stringify(models.modelCandidates);
  }
  return fields;
}

function concurrencyLimitField(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new HttpError(400, "bad_field", "阶段并发上限须为 1 到 100 的整数，或留空。", undefined, "Stage concurrency limit must be an integer from 1 to 100, or empty.");
  }
  return value;
}

function concurrencyKeyField(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "bad_field", "共享并发键须为文字，或留空。", undefined, "A shared concurrency key must be text, or empty.");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (concurrencyKeyError(trimmed)) {
    throw new HttpError(400, "bad_field", "共享并发键须为 1 到 80 个字符，且不能含控制字符。", undefined, "A shared concurrency key must be 1 to 80 characters and cannot contain control characters.");
  }
  return trimmed;
}

function candidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) throw new HttpError(400, "bad_models", "候选模型需要是列表。", undefined, "Model candidates must be a list.");
  if (value.length > 16) throw new HttpError(400, "bad_models", "候选模型太多。", undefined, "Too many model candidates.");
  const seen: Record<string, true> = {};
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "bad_models", "候选模型格式不对。", undefined, "A model candidate is malformed.");
    const record = item as Record<string, unknown>;
    const candidate = { provider: patchText(record.provider, "候选模型", 1, 200), modeId: blank(record.modeId, 2000), thinkingOptionId: blank(record.thinkingOptionId, 2000) };
    assertProviderModel(candidate.provider);
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen[key]) throw new HttpError(400, "bad_models", "候选模型不能重复。", undefined, "Model candidates must be unique.");
    seen[key] = true;
    return candidate;
  });
}

function assertProviderModel(provider: string): void {
  const slash = provider.indexOf("/");
  const name = slash > 0 ? provider.slice(0, slash).trim() : "";
  const model = slash >= 0 ? provider.slice(slash + 1).trim() : "";
  if (!name || !model) throw new HttpError(400, "bad_models", "模型必须是 provider/model。", undefined, "A model must be provider/model.");
}

function optionalReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return requiredReason(value);
}

function requiredReason(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", "原因须为 1–4000 字符。", undefined, "The reason must be 1 to 4000 characters.");
  const reason = value.trim();
  if (reason.length < 1 || reason.length > 4000) throw new HttpError(400, "bad_field", "原因须为 1–4000 字符。", undefined, "The reason must be 1 to 4000 characters.");
  return reason;
}

function expectedId(value: unknown, label: string): string | null {
  if (value === null) return null;
  return idOf(value, label);
}

function idOf(value: unknown, label: string): string {
  return patchText(value, label, 1, 80);
}

function kindOf(value: unknown): StageKind {
  if (value === "agent" || value === "human_only" || value === "delay") return value;
  throw new HttpError(400, "bad_kind", "阶段类型只能是 agent、human_only 或 delay。", undefined, "Stage type must be agent, human_only, or delay.");
}

function indexOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 30) {
    throw new HttpError(400, "bad_field", "插入位置必须是 0 到 30 的整数。", undefined, "The insert position must be an integer from 0 to 30.");
  }
  return value;
}

function flag(value: unknown, label: string): number {
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`, undefined, `${label} must be a boolean.`);
  return value ? 1 : 0;
}

function positionOrNull(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_field", "默认打回目标必须是阶段位置。", undefined, "The default send-back target must be a stage position.");
  }
  return value;
}

function nonNegative(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "bad_field", `${label} 需要是非负整数或空。`, undefined, `${label} must be a non-negative integer or empty.`);
  }
  return value;
}

function escalation(value: unknown): "inbox" | "inbox_and_notify" | null {
  if (value === null) return null;
  if (value === "inbox" || value === "inbox_and_notify") return value;
  throw new HttpError(400, "bad_field", "超时升级方式无效。", undefined, "The timeout escalation mode is invalid.");
}

function blank(value: unknown, max: number): string | null {
  if (value == null || value === "") return null;
  return patchText(value, "字段", 1, max);
}

function patchText(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`, undefined, `${label} must be text.`);
  const trimmed = min === 0 ? value : value.trim();
  if (trimmed.length < min || value.length > max) throw new HttpError(400, "bad_field", `${label}长度不符合要求。`, undefined, `${label} has an invalid length.`);
  return min === 0 ? value : trimmed;
}
