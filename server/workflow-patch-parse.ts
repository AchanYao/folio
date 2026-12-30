import type { ModelCandidate } from "@shared/dto/connection.js";
import type { StageKind } from "@shared/vocab.js";
import { normalizeStageModels } from "@shared/dto/connection.js";
import { isHostWeight, type HostWeight } from "@shared/resource-pools.js";
import { httpError } from "./errors.js";
import { parseOptionalStageRoleId } from "./roles.js";
import { forbidStageTokenPromptBinding, parseSharedPromptId } from "./prompt-templates.js";
import { assertLocalStagePromptLength } from "./store/prompt-templates.js";
import type { FolioStore } from "./store/index.js";
import type { StartCustomization, StartPolicy } from "./domain/task-workflow.js";
import type { StageFieldPatch, WorkflowPatchOp } from "./domain/workflow-patch.js";
import { maxRejectsOf, parseStages, parseWorkflowFlag, rejectLimitPromptOf } from "./domain/templates/stages.js";
import { rejectRetiredResourceFields, validateResourceClaimsList } from "./domain/resource-pools/settings.js";

const POLICY_KEYS = ["maxRejects", "rejectLimitPrompt", "archiveAgentOnStageDeliver", "archiveWorkspaceOnWorkflowComplete", "reuseStageAgent"] as const;
const FIELD_KEYS = [
  "name", "promptTemplate", "autoAdvance", "defaultRejectPosition", "provider", "modeId", "thinkingOptionId", "modelCandidates",
  "timeoutSeconds", "timeoutEscalation", "allowAgentEditTask", "allowAgentEditFutureStages", "allowAgentSubmitSetupProposal", "connectionId", "cwd", "isolateWorkspace",
  "allowAgentDispatch", "roleId", "sharedPromptId",
  "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone", "hostWeight", "resourceClaims",
] as const;

export function workflowPatchProtocolKey(container: string, key: string): boolean | undefined {
  if (container === "fields" || container === "stage") return knownStageField(key);
  return undefined;
}

function knownStageField(key: string): boolean {
  return key === "kind" || FIELD_KEYS.includes(key as typeof FIELD_KEYS[number]);
}

export function parseStartCustomization(
  body: Record<string, unknown>,
  store?: FolioStore,
  projectId?: string | null,
): StartCustomization | null {
  rejectRetiredResourceFields(body);
  const stagesPresent = Object.hasOwn(body, "stages");
  const patchesPresent = Object.hasOwn(body, "stagePatches");
  const patches = patchesPresent ? body.stagePatches : undefined;
  if (patchesPresent && !Array.isArray(patches)) throw httpError(400, "bad_field", "patch.stage_patches_list");
  const patchesActive = Array.isArray(patches) && patches.length > 0;
  const policyPresent = POLICY_KEYS.some((key) => Object.hasOwn(body, key));
  if (stagesPresent && patchesPresent) {
    throw httpError(400, "bad_field", "patch.stages_and_patches");
  }
  if (!stagesPresent && !patchesActive) {
    if (policyPresent) {
      throw httpError(400, "bad_field", "patch.policy_with_stages_only");
    }
    return null;
  }
  const reason = optionalReason(body.reason);
  if (stagesPresent) {
    if (typeof body.templateId === "string" && body.templateId.trim()) {
      throw httpError(400, "bad_field", "patch.stages_with_template");
    }
    return { mode: "stages", stages: parseStages(body.stages, { store, projectId }), policy: startPolicy(body), reason };
  }
  if (policyPresent) {
    throw httpError(400, "bad_field", "patch.policy_via_update_policy");
  }
  return { mode: "patches", ops: parseWorkflowPatchOps(patches), reason };
}

export function parseWorkflowPatchBody(body: Record<string, unknown>, stageToken = false): {
  ops: WorkflowPatchOp[];
  reason: string;
  expectedStageId: string | null;
  expectedRunId: string | null;
} {
  rejectRetiredResourceFields(body);
  if (stageToken && Array.isArray(body.ops)) {
    for (const op of body.ops) {
      if (op?.op === "update_stage") forbidStageTokenPromptBinding(op.fields);
      if (op?.op === "insert_stage") forbidStageTokenPromptBinding(op.stage);
    }
  }
  if (!Object.hasOwn(body, "expectedStageId") || !Object.hasOwn(body, "expectedRunId")) {
    throw httpError(400, "bad_field", "patch.expected_ids_required");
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
    throw httpError(400, "bad_field", "patch.ops_count");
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
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "bad_field", "patch.op_malformed");
  const record = value as Record<string, unknown>;
  rejectRetiredResourceFields(record);
  if (record.op === "update_stage") return { op: "update_stage", stageId: idOf(record.stageId, "阶段"), fields: fieldsOf(record.fields) };
  if (record.op === "remove_stage") return { op: "remove_stage", stageId: idOf(record.stageId, "阶段") };
  if (record.op === "reorder_stages") {
    if (!Array.isArray(record.stageIds) || record.stageIds.some((item) => typeof item !== "string" || !item.trim())) {
      throw httpError(400, "bad_field", "patch.reorder_ids");
    }
    return { op: "reorder_stages", stageIds: record.stageIds.map((item) => idOf(item, "阶段")) };
  }
  if (record.op === "insert_stage") {
    const stage = stageOf(record.stage);
    if (stage.kind !== "agent" && stage.allow_agent_edit_future_stages === 1) {
      throw httpError(400, "bad_field", "patch.agent_only_future_edit");
    }
    if (stage.kind !== "agent" && stage.allow_agent_submit_setup_proposal === 1) {
      throw httpError(400, "bad_field", "patch.agent_only_setup");
    }
    if (stage.kind !== "agent" && stage.allow_agent_dispatch === 1) {
      throw httpError(400, "bad_field", "patch.agent_only_dispatch");
    }
    if (stage.kind !== "agent" && stage.role_id != null) {
      throw httpError(400, "bad_field", "stage_config.role_agent_only");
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
  throw httpError(400, "bad_field", "patch.unknown_op");
}

function policyOp(record: Record<string, unknown>): WorkflowPatchOp {
  rejectRetiredResourceFields(record);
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
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "bad_field", "patch.stage_malformed");
  const record = value as Record<string, unknown>;
  rejectRetiredResourceFields(record);
  const kind = kindOf(record.kind);
  const name = patchText(record.name, "阶段名", 1, 80);
  return { name, kind, ...fieldsOf(record, true) };
}

function fieldsOf(value: unknown, skipIdentity = false): StageFieldPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "bad_field", "patch.stage_fields_malformed");
  const record = value as Record<string, unknown>;
  rejectRetiredResourceFields(record);
  for (const key of Object.keys(record)) {
    if (!knownStageField(key)) {
      throw httpError(400, "bad_field", "patch.field_immutable", { field: key });
    }
  }
  const fields: StageFieldPatch = {};
  if (Object.hasOwn(record, "kind") && !skipIdentity) (fields as StageFieldPatch & { kind?: unknown }).kind = record.kind;
  if (Object.hasOwn(record, "name") && !skipIdentity) fields.name = patchText(record.name, "阶段名", 1, 80);
  if (Object.hasOwn(record, "sharedPromptId")) fields.shared_prompt_id = parseSharedPromptId(record.sharedPromptId);
  if (Object.hasOwn(record, "promptTemplate")) {
    if (typeof record.promptTemplate !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label: "阶段说明" });
    assertLocalStagePromptLength(record.promptTemplate, fields.shared_prompt_id === undefined ? undefined : fields.shared_prompt_id !== null);
    fields.prompt_template = record.promptTemplate;
  }
  if (Object.hasOwn(record, "autoAdvance")) fields.auto_advance = flag(record.autoAdvance, "自动推进");
  if (Object.hasOwn(record, "defaultRejectPosition")) fields.default_reject_position = positionOrNull(record.defaultRejectPosition);
  if (Object.hasOwn(record, "allowAgentEditTask")) fields.allow_agent_edit_task = flag(record.allowAgentEditTask, "允许编辑任务正文");
  if (Object.hasOwn(record, "allowAgentEditFutureStages")) fields.allow_agent_edit_future_stages = flag(record.allowAgentEditFutureStages, "允许调整后续阶段");
  if (Object.hasOwn(record, "allowAgentSubmitSetupProposal")) fields.allow_agent_submit_setup_proposal = flag(record.allowAgentSubmitSetupProposal, "允许提交初始化方案");
  if (Object.hasOwn(record, "allowAgentDispatch")) fields.allow_agent_dispatch = flag(record.allowAgentDispatch, "允许任务分发");
  if (Object.hasOwn(record, "isolateWorkspace")) fields.isolate_workspace = flag(record.isolateWorkspace, "并行隔离");
  if (Object.hasOwn(record, "connectionId")) fields.connection_id = blank(record.connectionId, 80);
  if (Object.hasOwn(record, "cwd")) fields.cwd = blank(record.cwd, 2000);
  if (Object.hasOwn(record, "delaySeconds")) fields.delay_seconds = nonNegative(record.delaySeconds, "delaySeconds");
  if (Object.hasOwn(record, "timeoutSeconds")) fields.timeout_seconds = nonNegative(record.timeoutSeconds, "timeoutSeconds");
  if (Object.hasOwn(record, "timeoutEscalation")) fields.timeout_escalation = escalation(record.timeoutEscalation);
  if (Object.hasOwn(record, "waitUntil")) fields.wait_until = blank(record.waitUntil, 80);
  if (Object.hasOwn(record, "waitUntilTime")) fields.wait_until_time = blank(record.waitUntilTime, 8);
  if (Object.hasOwn(record, "waitTimezone")) fields.wait_timezone = blank(record.waitTimezone, 80);
  if (Object.hasOwn(record, "hostWeight")) fields.host_weight = hostWeightField(record.hostWeight);
  if (Object.hasOwn(record, "resourceClaims")) fields.resource_claims_json = resourceClaimsField(record.resourceClaims);
  if (Object.hasOwn(record, "roleId")) fields.role_id = parseOptionalStageRoleId(record.roleId);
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

function hostWeightField(value: unknown): HostWeight | null {
  if (value === null) return null;
  if (isHostWeight(value)) return value;
  throw httpError(400, "bad_field", "resource.host_weight_invalid");
}

function resourceClaimsField(value: unknown): string {
  if (value === null) return "[]";
  return JSON.stringify(validateResourceClaimsList(null, value, null));
}

function candidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) throw httpError(400, "bad_models", "patch.candidates_list");
  if (value.length > 16) throw httpError(400, "bad_models", "patch.candidates_too_many");
  const seen: Record<string, true> = {};
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw httpError(400, "bad_models", "patch.candidate_malformed");
    const record = item as Record<string, unknown>;
    if (Object.hasOwn(record, "fast") && typeof record.fast !== "boolean") throw httpError(400, "bad_models", "patch.candidate_fast");
    const candidate = {
      provider: patchText(record.provider, "候选模型", 1, 200), modeId: blank(record.modeId, 2000), thinkingOptionId: blank(record.thinkingOptionId, 2000),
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
  const slash = provider.indexOf("/");
  const name = slash > 0 ? provider.slice(0, slash).trim() : "";
  const model = slash >= 0 ? provider.slice(slash + 1).trim() : "";
  if (!name || !model) throw httpError(400, "bad_models", "patch.model_format");
}

function optionalReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return requiredReason(value);
}

function requiredReason(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "patch.reason_length");
  const reason = value.trim();
  if (reason.length < 1 || reason.length > 4000) throw httpError(400, "bad_field", "patch.reason_length");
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
  throw httpError(400, "bad_kind", "patch.stage_kind");
}

function indexOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 30) {
    throw httpError(400, "bad_field", "patch.insert_position");
  }
  return value;
}

function flag(value: unknown, label: string): number {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value ? 1 : 0;
}

function positionOrNull(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw httpError(400, "bad_field", "patch.default_reject_position");
  }
  return value;
}

function nonNegative(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "patch.non_negative", { label });
  }
  return value;
}

function escalation(value: unknown): "inbox" | "inbox_and_notify" | null {
  if (value === null) return null;
  if (value === "inbox" || value === "inbox_and_notify") return value;
  throw httpError(400, "bad_field", "patch.escalation_mode");
}

function blank(value: unknown, max: number): string | null {
  if (value == null || value === "") return null;
  return patchText(value, "字段", 1, max);
}

function patchText(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label });
  const trimmed = min === 0 ? value : value.trim();
  if (trimmed.length < min || value.length > max) throw httpError(400, "bad_field", "patch.text_length", { label });
  return min === 0 ? value : trimmed;
}
