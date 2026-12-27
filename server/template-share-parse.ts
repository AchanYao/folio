import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { hasRoleControlChars, ROLE_NAME_MAX_LENGTH } from "@shared/dto/role.js";
import { normalizeIsolation } from "@shared/workspace-isolation.js";
import { TEMPLATE_SHARE_FORMAT, type PortableTemplate, type TemplateImportPreview } from "@shared/template-share.js";
import type { StageKind } from "@shared/vocab.js";
import { httpError } from "./errors.js";
import { text } from "./http/validate.js";

const SHARE_TEMPLATE_FIELDS = ["name", "description", "maxRejects", "rejectLimitPrompt", "archiveAgentOnStageDeliver", "archiveWorkspaceOnWorkflowComplete", "reuseStageAgent", "stages"];
const SHARE_STAGE_FIELDS = ["position", "name", "kind", "promptTemplate", "defaultRejectPosition", "allowAgentEditTask"];
const SHARE_AGENT_FIELDS = ["autoAdvance", "isolateWorkspace", "modelCandidates"];

export type ShareParseDeps = {
  acceptStages: (stages: unknown[]) => void;
  stageKind: (value: string) => StageKind;
  flag: (value: unknown, label: string) => number;
  canonicalWaitUntil: (value: unknown, label?: string) => string;
  maxRejects: (value: unknown) => number;
  workflowFlag: (body: Record<string, unknown>, key: "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent") => number | undefined;
};

export function previewTemplateImport(value: unknown, deps: ShareParseDeps): TemplateImportPreview {
  const envelope = shareObject(value, "模板交换包");
  if (envelope.format !== TEMPLATE_SHARE_FORMAT) throw httpError(400, "bad_template_format", "template.share_format");
  if (envelope.schemaVersion !== 1) throw httpError(400, "bad_template_version", "template.share_version");
  shareFields(envelope, "模板交换包", ["format", "schemaVersion", "template"], ["exportedAt"]);
  if (Object.hasOwn(envelope, "exportedAt")) deps.canonicalWaitUntil(envelope.exportedAt, "导出时间");
  const template = shareObject(envelope.template, "模板");
  shareFields(template, "模板", SHARE_TEMPLATE_FIELDS);
  shareText(template.name, "模板名", 1, 80);
  shareText(template.description, "模板说明", 0, 2000);
  deps.maxRejects(template.maxRejects);
  shareText(template.rejectLimitPrompt, "超限引导提示词", 0, MAX_REJECT_LIMIT_PROMPT);
  deps.workflowFlag(template, "archiveAgentOnStageDeliver");
  deps.workflowFlag(template, "archiveWorkspaceOnWorkflowComplete");
  deps.workflowFlag(template, "reuseStageAgent");
  if (!Array.isArray(template.stages) || template.stages.length < 1 || template.stages.length > 30) {
    throw httpError(400, "bad_stages", "template.share_stages");
  }
  const stages = template.stages.map((item, position) => {
    const label = `阶段 ${position + 1}`;
    const stage = shareObject(item, label);
    if (stage.position !== position) throw httpError(400, "bad_position", "template.share_stage_position");
    const kind = deps.stageKind(typeof stage.kind === "string" ? stage.kind : "");
    shareText(stage.name, `${label}的名称`, 1, 80);
    shareText(stage.promptTemplate, `${label}的说明`, 0, 20000);
    if (kind === "agent") {
      shareFields(stage, label, [...SHARE_STAGE_FIELDS, ...SHARE_AGENT_FIELDS], ["allowAgentEditFutureStages", "rebindHints", "timeoutSeconds", "timeoutEscalation", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey", "roleName"]);
      if (Object.hasOwn(stage, "roleName")) {
        if (typeof stage.roleName !== "string" || hasRoleControlChars(stage.roleName)) {
          throw httpError(400, "bad_field", "template.share_role_name", { label });
        }
        const trimmedRoleName = stage.roleName.trim();
        if (trimmedRoleName.length < 1 || trimmedRoleName.length > ROLE_NAME_MAX_LENGTH) {
          throw httpError(400, "bad_field", "template.share_role_name", { label });
        }
        stage.roleName = trimmedRoleName;
      }
      if (!Array.isArray(stage.modelCandidates) || stage.modelCandidates.length > 16) {
        throw httpError(400, "bad_models", "template.share_candidates", { label });
      }
      for (const candidateValue of stage.modelCandidates) {
        const candidate = shareObject(candidateValue, `${label}的候选模型`);
        shareFields(candidate, `${label}的候选模型`, ["provider", "modeId", "thinkingOptionId"], ["fast"]);
        if (Object.hasOwn(candidate, "fast") && typeof candidate.fast !== "boolean") throw httpError(400, "bad_models", "patch.candidate_fast");
        shareText(candidate.provider, "候选模型", 1, 200);
        if (candidate.modeId !== null) shareText(candidate.modeId, "模式", 0, 2000);
        if (candidate.thinkingOptionId !== null) shareText(candidate.thinkingOptionId, "思考档位", 0, 2000);
      }
      if (Object.hasOwn(stage, "rebindHints")) {
        const hints = shareObject(stage.rebindHints, `${label}的重绑提示`);
        shareFields(hints, `${label}的重绑提示`, [], ["hadConnectionOverride", "hadCwdOverride"]);
        if (Object.values(hints).some((hint) => typeof hint !== "boolean")) throw httpError(400, "bad_template_share", "template.share_rebind_hints", { label });
      }
    } else if (kind === "delay") {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
      if (["delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone"].some((key) => stage[key] === null)) {
        throw httpError(400, "bad_field", "template.share_wait_null", { label });
      }
      if (typeof stage.waitTimezone === "string" && /^[+-]/.test(stage.waitTimezone.trim())) {
        throw httpError(400, "bad_field", "template.share_zone", { label });
      }
    } else {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
    }
    if (Object.hasOwn(stage, "maxConcurrency")) {
      if (stage.maxConcurrency !== null && stage.maxConcurrency !== undefined) {
        throw httpError(400, "resource_field_retired", "resource.field_retired", { field: "maxConcurrency" });
      }
      delete stage.maxConcurrency;
    }
    if (Object.hasOwn(stage, "concurrencyKey")) {
      if (stage.concurrencyKey !== null && stage.concurrencyKey !== undefined && stage.concurrencyKey !== "") {
        throw httpError(400, "resource_field_retired", "resource.field_retired", { field: "concurrencyKey" });
      }
      delete stage.concurrencyKey;
    }
    const isolation = deps.flag(stage.isolateWorkspace, "并行隔离") === 1;
    return { stage, position, kind, isolateWorkspace: isolation, connectionId: null, cwd: null };
  });
  const isolationReducedPositions: number[] = [];
  const normalized = normalizeIsolation(stages).map((item) => {
    if (item.kind !== "agent") return item.stage;
    if (stages[item.position]?.isolateWorkspace && !item.isolateWorkspace) isolationReducedPositions.push(item.position);
    return { ...item.stage, isolateWorkspace: item.isolateWorkspace };
  });
  deps.acceptStages(normalized);
  return { template: { ...template, stages: normalized } as PortableTemplate, isolationReducedPositions };
}

function shareObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "bad_template_share", "template.share_object", { label });
  return value as Record<string, unknown>;
}

function shareFields(record: Record<string, unknown>, label: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw httpError(400, "bad_template_share", "template.share_missing_field", { label, key });
  }
  if (Object.keys(record).some((key) => !required.includes(key) && !optional.includes(key))) {
    throw httpError(400, "bad_template_share", "template.share_unsupported_field", { label });
  }
}

function shareText(value: unknown, label: string, min: number, max: number): void {
  if (typeof value === "string" && value.length > max) throw httpError(400, "bad_field", "field.too_long", { label });
  text(value, label, min, max);
}
