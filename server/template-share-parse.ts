import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { normalizeIsolation } from "@shared/workspace-isolation.js";
import { TEMPLATE_SHARE_FORMAT, type PortableTemplate, type TemplateImportPreview } from "@shared/template-share.js";
import type { StageKind } from "@shared/vocab.js";
import { HttpError } from "./errors.js";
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
  if (envelope.format !== TEMPLATE_SHARE_FORMAT) throw new HttpError(400, "bad_template_format", "不是 Folio 流程模板交换格式。");
  if (envelope.schemaVersion !== 1) throw new HttpError(400, "bad_template_version", "不支持此模板格式版本；当前仅支持版本 1。");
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
    throw new HttpError(400, "bad_stages", "模板必须包含 1 到 30 个阶段。");
  }
  const stages = template.stages.map((item, position) => {
    const label = `阶段 ${position + 1}`;
    const stage = shareObject(item, label);
    if (stage.position !== position) throw new HttpError(400, "bad_position", "阶段必须按位置从 0 连续排列。");
    const kind = deps.stageKind(typeof stage.kind === "string" ? stage.kind : "");
    shareText(stage.name, `${label}的名称`, 1, 80);
    shareText(stage.promptTemplate, `${label}的说明`, 0, 20000);
    if (kind === "agent") {
      shareFields(stage, label, [...SHARE_STAGE_FIELDS, ...SHARE_AGENT_FIELDS], ["allowAgentEditFutureStages", "rebindHints", "timeoutSeconds", "timeoutEscalation", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
      if (!Array.isArray(stage.modelCandidates) || stage.modelCandidates.length > 16) {
        throw new HttpError(400, "bad_models", `${label}候选模型必须是最多 16 项的列表。`);
      }
      for (const candidateValue of stage.modelCandidates) {
        const candidate = shareObject(candidateValue, `${label}的候选模型`);
        shareFields(candidate, `${label}的候选模型`, ["provider", "modeId", "thinkingOptionId"]);
        shareText(candidate.provider, "候选模型", 1, 200);
        if (candidate.modeId !== null) shareText(candidate.modeId, "模式", 0, 2000);
        if (candidate.thinkingOptionId !== null) shareText(candidate.thinkingOptionId, "思考档位", 0, 2000);
      }
      if (Object.hasOwn(stage, "rebindHints")) {
        const hints = shareObject(stage.rebindHints, `${label}的重绑提示`);
        shareFields(hints, `${label}的重绑提示`, [], ["hadConnectionOverride", "hadCwdOverride"]);
        if (Object.values(hints).some((hint) => typeof hint !== "boolean")) throw new HttpError(400, "bad_template_share", `${label}的重绑提示只能是布尔值。`);
      }
    } else if (kind === "delay") {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
      if (["delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone"].some((key) => stage[key] === null)) {
        throw new HttpError(400, "bad_field", `${label}不能使用空值等待规则。`);
      }
      if (typeof stage.waitTimezone === "string" && /^[+-]/.test(stage.waitTimezone.trim())) {
        throw new HttpError(400, "bad_field", `${label}的时区必须是 IANA 时区名称。`);
      }
    } else {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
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
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "bad_template_share", `${label}必须是 JSON 对象。`);
  return value as Record<string, unknown>;
}

function shareFields(record: Record<string, unknown>, label: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new HttpError(400, "bad_template_share", `${label}缺少字段 ${key}。`);
  }
  if (Object.keys(record).some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new HttpError(400, "bad_template_share", `${label}含有不支持或不可移植的字段。请使用 Folio 导出的模板。`);
  }
}

function shareText(value: unknown, label: string, min: number, max: number): void {
  if (typeof value === "string" && value.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  text(value, label, min, max);
}
