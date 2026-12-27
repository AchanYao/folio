import type { ConnectionDto, ModelCandidate } from "@shared/dto/connection";
import type { StageKind } from "@shared/vocab";
import type { WorkflowStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import type { PortableStage, TemplateImportPreview, TemplateImportRoleMatch } from "@shared/template-share";
import { DEFAULT_HOST_WEIGHT, isHostWeight, POOL_CAPACITY_MAX, type ResourceClaimDto } from "@shared/resource-pools";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt";
import { isStageTimeoutSeconds } from "@shared/stage-timeout";
import { isolationGroupKey, isolationRoles, normalizeIsolation } from "@shared/workspace-isolation";
import type { CatalogProject } from "@/lib/catalog-projects";
import { display, message, translate, type DisplayText, type Language, type LocalizedText, type MessageKey } from "@/lib/messages";
import { locateModel } from "@/lib/model-catalog";
import { catalogConnectionPatch } from "../template-catalog";
import type { CandidateDraft, Catalog, EditorState, ImportReviewStage, StageDraft } from "./types";

let draftSeq = 0;
export function nextKey(): string {
  draftSeq += 1;
  return `stg_${draftSeq}`;
}

export function catalogMismatches(catalog: Catalog | null, candidate: CandidateDraft, language: Language): string[] {
  if (!catalog || !candidate.provider) return [];
  const { model, provider } = locateModel(catalog, candidate.provider);
  const issues: string[] = [];
  if (!model) issues.push(translate(language, "templateMismatchModel", candidate.provider));
  if (candidate.modeId && !provider?.modes.some((mode) => mode.id === candidate.modeId)) issues.push(translate(language, "templateMismatchMode", candidate.modeId));
  if (candidate.thinkingOptionId && !model?.thinkingOptions?.some((option) => option.id === candidate.thinkingOptionId)) issues.push(translate(language, "templateMismatchThinking", candidate.thinkingOptionId));
  return issues;
}

export function sanitizeOnSwitch(catalog: Catalog | null, candidate: CandidateDraft): CandidateDraft {
  const located = locateModel(catalog, candidate.provider);
  if (!located.model || !located.provider) return candidate;
  const modes = new Set(located.provider.modes.map((mode) => mode.id));
  const thinking = new Set((located.model.thinkingOptions ?? []).map((option) => option.id));
  return {
    ...candidate,
    modeId: candidate.modeId && modes.has(candidate.modeId) ? candidate.modeId : "",
    thinkingOptionId: candidate.thinkingOptionId && thinking.has(candidate.thinkingOptionId) ? candidate.thinkingOptionId : "",
  };
}

export function advancedSummary(stage: StageDraft, followerName: string | null, connections: ConnectionDto[], projects: CatalogProject[], earlier: StageDraft[], language: Language): string {
  const tags: string[] = [];
  if (stage.connectionId) tags.push(connections.find((item) => item.id === stage.connectionId)?.name ?? translate(language, "templateStageHostOverride"));
  if (stage.cwd.trim()) tags.push(projects.find((item) => item.rootPath === stage.cwd)?.name ?? translate(language, "templateStageCustomDir"));
  if (followerName) tags.push(translate(language, "templateStageReuseWorktree"));
  else if (stage.isolateWorkspace) tags.push("worktree");
  if (!stage.autoAdvance) tags.push(translate(language, "templateStageNoAutoAdvance"));
  const target = earlier.find((item) => item.key === stage.defaultRejectKey);
  if (target) tags.push(translate(language, "templateStageDefaultSendBack", target.name || translate(language, "templateStageUnnamed")));
  if (stage.allowAgentEditTask) tags.push(translate(language, "templateStageCanEditTask"));
  if (stage.allowAgentSpawnTasks) tags.push(translate(language, "templateStageCanSpawnTasks"));
  if (stage.allowAgentEditFutureStages) tags.push(translate(language, "templateStageCanEditFuture"));
  if (stage.timeoutAmount.trim()) {
    const unit = { seconds: "templateTimeoutSeconds", minutes: "templateTimeoutMinutes", hours: "templateTimeoutHours", days: "templateTimeoutDays" } as const;
    tags.push(translate(language, "templateTimeoutSummary", stage.timeoutAmount, translate(language, unit[stage.timeoutUnit])));
    if (stage.timeoutEscalation === "inbox_and_notify") tags.push(translate(language, "templateTimeoutNotifySummary"));
  }
  if (stage.hostWeight !== DEFAULT_HOST_WEIGHT) {
    tags.push(translate(language, "templateStageWeightTag", stage.hostWeight));
  }
  if (stage.resourceClaims.length > 0) {
    tags.push(translate(language, "templateStageClaimsTag", stage.resourceClaims.length));
  }
  return tags.length === 0 ? translate(language, "templateStageAdvanced")
    : translate(language, "templateStageAdvancedOverrides", tags.join(" · "));
}

export function blankStage(kind: StageKind): StageDraft {
  return {
    key: nextKey(),
    sourceStageId: null,
    name: "",
    kind,
    promptTemplate: "",
    connectionId: "",
    cwd: "",
    isolateWorkspace: false,
    autoAdvance: true,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: false,
    allowAgentDispatch: false,
    defaultRejectKey: null,
    candidates: [{ key: nextKey(), provider: "", modeId: "", thinkingOptionId: "" }],
    delayMode: "relative",
    delayAmount: "30",
    delayUnit: "minutes",
    waitUntil: "",
    waitUntilOriginal: "",
    waitUntilEdited: false,
    waitUntilTime: "09:00",
    waitTimezone: "Asia/Shanghai",
    timeoutAmount: "",
    timeoutUnit: "minutes",
    timeoutEscalation: "inbox",
    hostWeight: DEFAULT_HOST_WEIGHT,
    resourceClaims: [],
    roleId: "",
    roleName: "",
  };
}

export function blankEditor(): EditorState {
  return { id: null, version: null, name: "", description: "", maxRejects: "3", rejectLimitPrompt: "", catalogConnectionId: "", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: true, stages: [blankStage("agent")] };
}

export function fromTemplate(template: WorkflowTemplateDto): EditorState {
  return {
    id: template.id,
    version: template.version,
    name: template.name,
    description: template.description,
    maxRejects: String(template.maxRejects),
    rejectLimitPrompt: template.rejectLimitPrompt,
    catalogConnectionId: template.catalogConnectionId ?? "",
    archiveAgentOnStageDeliver: template.archiveAgentOnStageDeliver,
    archiveWorkspaceOnWorkflowComplete: template.archiveWorkspaceOnWorkflowComplete,
    reuseStageAgent: template.reuseStageAgent,
    stages: editorStages(template.stages),
  };
}

export function fromImport(preview: TemplateImportPreview & { roleMatches?: TemplateImportRoleMatch[] }): EditorState {
  const { template, isolationReducedPositions, roleMatches = [] } = preview;
  const matchByPosition = new Map(roleMatches.map((item) => [item.position, item]));
  const stages = editorStages(template.stages).map((draft, position) => {
    const match = matchByPosition.get(position);
    if (!match || draft.kind !== "agent") return draft;
    return {
      ...draft,
      roleId: match.matchedRoleId ?? "",
      roleName: match.matchedRoleName ?? "",
    };
  });
  const importReview = new Map<string, ImportReviewStage>();
  for (const [position, stage] of template.stages.entries()) {
    const key = stages[position]?.key;
    if (key && stage.kind === "agent") {
      importReview.set(key, {
        rebindHints: stage.rebindHints,
        isolationReduced: isolationReducedPositions.includes(position),
        roleMatch: matchByPosition.get(position),
      });
    }
  }
  return {
    ...template, id: null, version: null, maxRejects: String(template.maxRejects), catalogConnectionId: "", stages, importReview,
  };
}

function editorStages(source: readonly (WorkflowStageDto | PortableStage)[]): StageDraft[] {
  const stages = source.map(fromStage);
  for (const [index, stage] of source.entries()) {
    const position = stage.defaultRejectPosition;
    const target = position == null ? null : stages[position];
    const draft = stages[index];
    if (draft && target && position != null && position < index) draft.defaultRejectKey = target.key;
  }
  return withIsolation(stages);
}

export function withIsolation(stages: StageDraft[]): StageDraft[] {
  const input = stages.map((stage, position) => ({
    ...stage,
    position,
    connectionId: stage.connectionId.trim() || null,
    cwd: stage.cwd,
  }));
  const normalized = normalizeIsolation(input);
  return stages.map((original, index) => {
    const item = normalized[index];
    if (!item || item.isolateWorkspace === original.isolateWorkspace) return original;
    return { ...original, isolateWorkspace: item.isolateWorkspace };
  });
}

export function draftRoles(stages: StageDraft[]) {
  return isolationRoles(stages.map((stage, position) => ({
    position,
    kind: stage.kind,
    isolateWorkspace: stage.isolateWorkspace,
    groupKey: isolationGroupKey(stage.connectionId.trim() || null, stage.cwd),
  })));
}

function fromStage(stage: WorkflowStageDto | PortableStage): StageDraft {
  const draft = blankStage(stage.kind);
  let candidates: ModelCandidate[] = [];
  if ("id" in stage) {
    draft.sourceStageId = stage.id;
    draft.connectionId = stage.connectionId ?? "";
    draft.cwd = stage.cwd ?? "";
    draft.roleId = stage.roleId ?? "";
    draft.roleName = stage.roleName ?? "";
    draft.sharedPromptId = stage.sharedPromptId ?? "";
    candidates = stage.modelCandidates.length > 0 ? stage.modelCandidates : stage.provider ? [{ provider: stage.provider, modeId: stage.modeId, thinkingOptionId: stage.thinkingOptionId }] : [];
  } else if (stage.kind === "agent") candidates = stage.modelCandidates;
  draft.name = stage.name;
  draft.promptTemplate = stage.promptTemplate;
  draft.isolateWorkspace = "isolateWorkspace" in stage && stage.isolateWorkspace;
  draft.autoAdvance = "autoAdvance" in stage ? stage.autoAdvance : true;
  draft.allowAgentEditTask = stage.allowAgentEditTask;
  draft.allowAgentSpawnTasks = stage.allowAgentSpawnTasks === true;
  draft.allowAgentEditFutureStages = stage.allowAgentEditFutureStages === true;
  draft.allowAgentSubmitSetupProposal = "allowAgentSubmitSetupProposal" in stage && stage.allowAgentSubmitSetupProposal === true;
  draft.allowAgentDispatch = "allowAgentDispatch" in stage && stage.allowAgentDispatch === true;
  draft.candidates = candidates.map((item) => ({
    key: nextKey(),
    provider: item.provider,
    modeId: item.modeId ?? "",
    thinkingOptionId: item.thinkingOptionId ?? "",
    ...(item.fast === undefined ? {} : { fast: item.fast }),
  }));
  if ("timeoutSeconds" in stage && typeof stage.timeoutSeconds === "number") {
    const split = splitTimeout(stage.timeoutSeconds);
    draft.timeoutAmount = split.amount;
    draft.timeoutUnit = split.unit;
  }
  if ("timeoutEscalation" in stage && stage.timeoutEscalation) draft.timeoutEscalation = stage.timeoutEscalation;
  if ("hostWeight" in stage && isHostWeight(stage.hostWeight)) draft.hostWeight = stage.hostWeight;
  if ("resourceClaims" in stage && Array.isArray(stage.resourceClaims)) {
    draft.resourceClaims = stage.resourceClaims.map((claim) => ({
      key: nextKey(),
      poolId: claim.poolId,
      cost: String(claim.cost),
    }));
  }
  if ("delaySeconds" in stage && stage.delaySeconds) {
    draft.delayMode = "relative";
    const split = splitDelay(stage.delaySeconds);
    draft.delayAmount = split.amount;
    draft.delayUnit = split.unit;
  } else if ("waitUntil" in stage && stage.waitUntil) {
    draft.delayMode = "absolute";
    draft.waitUntil = stage.waitUntil;
    draft.waitUntilOriginal = stage.waitUntil;
    draft.waitUntilEdited = false;
  } else if ("waitUntilTime" in stage && stage.waitUntilTime) {
    draft.delayMode = "daily";
    draft.waitUntilTime = stage.waitUntilTime;
    draft.waitTimezone = stage.waitTimezone || "Asia/Shanghai";
  }
  return draft;
}

function splitDelay(seconds: number): { amount: string; unit: StageDraft["delayUnit"] } {
  if (seconds % 86400 === 0) return { amount: String(seconds / 86400), unit: "days" };
  if (seconds % 3600 === 0) return { amount: String(seconds / 3600), unit: "hours" };
  if (seconds % 60 === 0) return { amount: String(seconds / 60), unit: "minutes" };
  return { amount: String(seconds), unit: "seconds" };
}

/** Keeps valid server seconds untouched when they do not divide evenly. */
function splitTimeout(seconds: number): { amount: string; unit: StageDraft["timeoutUnit"] } {
  if (seconds % 86400 === 0) return { amount: String(seconds / 86400), unit: "days" };
  if (seconds % 3600 === 0) return { amount: String(seconds / 3600), unit: "hours" };
  if (seconds % 60 === 0) return { amount: String(seconds / 60), unit: "minutes" };
  return { amount: String(seconds), unit: "seconds" };
}

export function serialize(editor: EditorState, connectionIds: readonly string[], stages: ReturnType<typeof stagePayload>[]) {
  return {
    name: editor.name.trim(),
    description: editor.description,
    maxRejects: Number(editor.maxRejects),
    rejectLimitPrompt: editor.rejectLimitPrompt.trim(),
    archiveAgentOnStageDeliver: editor.archiveAgentOnStageDeliver,
    archiveWorkspaceOnWorkflowComplete: editor.archiveWorkspaceOnWorkflowComplete,
    reuseStageAgent: editor.reuseStageAgent,
    ...catalogConnectionPatch(editor.catalogConnectionId, connectionIds),
    stages,
  };
}

export function fillMessage(key: MessageKey, ...values: Array<string | number | DisplayText>): LocalizedText { const at = (language: Language) => translate(language, key, ...values.map((value) => typeof value === "object" ? display(value, language) : value)); return { "zh-CN": at("zh-CN"), en: at("en") }; }
export function isDraftIssue(err: unknown): err is Error & { text: DisplayText } { return err instanceof Error && "text" in err; }
function draftIssue(key: MessageKey): never { const text = message(key); throw Object.assign(new Error(text["zh-CN"]), { text }); }

export function stagePayload(stage: StageDraft, position: number, stages: StageDraft[], sourceStageId: string | null) {
  const name = stage.name.trim();
  if (!name || name.length > 80) draftIssue("templateStageNameLength");
  if (stage.promptTemplate.length > STAGE_PROMPT_MAX_LENGTH) draftIssue("templateStagePromptLength");
  const targetIndex = stages.findIndex((item) => item.key === stage.defaultRejectKey);
  const base = {
    position,
    ...(sourceStageId ? { id: sourceStageId } : {}),
    name,
    kind: stage.kind,
    promptTemplate: stage.promptTemplate,
    allowAgentEditTask: stage.allowAgentEditTask,
    allowAgentSpawnTasks: stage.kind === "agent" && stage.allowAgentSpawnTasks,
    allowAgentEditFutureStages: stage.kind === "agent" && stage.allowAgentEditFutureStages,
    allowAgentSubmitSetupProposal: stage.kind === "agent" && stage.allowAgentSubmitSetupProposal,
    allowAgentDispatch: stage.kind === "agent" && stage.allowAgentDispatch,
    defaultRejectPosition: targetIndex >= 0 && targetIndex < position ? targetIndex : null,
  };
  if (stage.kind === "delay") {
    if (stage.delayMode === "absolute") {
      if (!stage.waitUntilEdited && stage.waitUntilOriginal) return { ...base, waitUntil: stage.waitUntilOriginal };
      const text = stage.waitUntil.trim();
      const civilDate = new Date(`${text.slice(0, 10)}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)
        || Number.isNaN(Date.parse(text)) || Number.isNaN(civilDate.getTime()) || !civilDate.toISOString().startsWith(text.slice(0, 10))) {
        draftIssue("templateWaitUntilRequired");
      }
      return { ...base, waitUntil: text };
    }
    if (stage.delayMode === "daily") {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(stage.waitUntilTime)) draftIssue("templateDailyTimeFormat");
      const waitTimezone = stage.waitTimezone.trim() || "Asia/Shanghai";
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: waitTimezone });
      } catch {
        draftIssue("templateTimezoneInvalid");
      }
      return { ...base, waitUntilTime: stage.waitUntilTime, waitTimezone };
    }
    const amount = Number(stage.delayAmount);
    if (!Number.isInteger(amount) || amount < 1) draftIssue("templateDelayPositive");
    const factor = stage.delayUnit === "days" ? 86400 : stage.delayUnit === "hours" ? 3600 : stage.delayUnit === "minutes" ? 60 : 1;
    if (amount * factor > 365 * 86400) draftIssue("templateDelayMax");
    return { ...base, delaySeconds: amount * factor };
  }
  if (stage.kind === "human_only") return base;
  const candidates = stage.candidates.filter((item) => item.provider.trim()).map((item) => ({
    provider: item.provider.trim(),
    modeId: item.modeId.trim() || null,
    thinkingOptionId: item.thinkingOptionId.trim() || null,
    ...(item.fast === undefined ? {} : { fast: item.fast }),
  }));
  if (candidates.length > 16) draftIssue("templateCandidateLimit");
  if (stage.cwd.trim().length > 2000) draftIssue("templateDirectoryLength");
  const seen = new Set<string>();
  for (const item of candidates) {
    const slash = item.provider.indexOf("/");
    if (!item.provider.split("/", 1)[0]?.trim() || slash < 0 || !item.provider.slice(slash + 1).trim() || item.provider.length > 200) {
      draftIssue("templateCandidateFormat");
    }
    if ((item.modeId?.length ?? 0) > 2000 || (item.thinkingOptionId?.length ?? 0) > 2000) {
      draftIssue("templateCandidateOptionLength");
    }
    const key = JSON.stringify([item.provider, item.modeId, item.thinkingOptionId]);
    if (seen.has(key)) draftIssue("templateCandidateDuplicate");
    seen.add(key);
  }
  let timeoutSeconds: number | null = null;
  if (stage.timeoutAmount.trim()) {
    const amount = Number(stage.timeoutAmount);
    const factor = stage.timeoutUnit === "days" ? 86400 : stage.timeoutUnit === "hours" ? 3600 : stage.timeoutUnit === "minutes" ? 60 : 1;
    const seconds = amount * factor;
    if (!Number.isFinite(amount) || !isStageTimeoutSeconds(seconds)) {
      draftIssue("templateTimeoutRange");
    }
    timeoutSeconds = seconds;
  }
  const seenClaimPools = new Set<string>();
  const resourceClaims: ResourceClaimDto[] = [];
  for (const claim of stage.resourceClaims) {
    const poolId = claim.poolId.trim();
    if (!poolId) draftIssue("stageResourceClaimsPoolRequired");
    if (seenClaimPools.has(poolId)) draftIssue("stageResourceClaimsDuplicate");
    seenClaimPools.add(poolId);
    const cost = Number(claim.cost.trim());
    if (!/^\d+$/.test(claim.cost.trim()) || !Number.isInteger(cost) || cost < 1 || cost > POOL_CAPACITY_MAX) {
      draftIssue("stageResourceClaimsInvalidCost");
    }
    resourceClaims.push({ poolId, cost });
  }
  return {
    ...base,
    connectionId: stage.connectionId || null,
    cwd: stage.cwd || null,
    timeoutSeconds,
    timeoutEscalation: timeoutSeconds === null ? null : stage.timeoutEscalation,
    hostWeight: stage.hostWeight,
    resourceClaims,
    roleId: stage.roleId.trim() || null,
    ...(stage.sharedPromptId === undefined ? {} : { sharedPromptId: stage.sharedPromptId || null }),
    isolateWorkspace: stage.isolateWorkspace,
    autoAdvance: stage.autoAdvance,
    modelCandidates: candidates,
  };
}

export function replaceAt<T>(items: T[], index: number, next: T): T[] {
  return items.map((item, itemIndex) => itemIndex === index ? next : item);
}
