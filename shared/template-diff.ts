import type { PortableStage, PortableTemplate } from "./template-share.js";

const TEXT_LIMIT = 180;

const POLICY_FIELDS = [
  "name",
  "description",
  "maxRejects",
  "rejectLimitPrompt",
  "archiveAgentOnStageDeliver",
  "archiveWorkspaceOnWorkflowComplete",
  "reuseStageAgent",
] as const;

export type TemplateCreateSummary = {
  stageCount: number;
  kinds: { agent: number; human_only: number; delay: number };
  humanGateCount: number;
  policy: Pick<PortableTemplate, "maxRejects" | "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent">;
};

export type TemplateFieldChange = { field: string; before: unknown; after: unknown };

export type TemplateStageChange =
  | { op: "add"; position: number; name: string; kind: string; highlights: string[] }
  | { op: "remove"; position: number; name: string; kind: string }
  | { op: "move"; from: number; to: number; name: string; kind: string; fields: TemplateFieldChange[]; highlights: string[] }
  | { op: "change"; position: number; name: string; kind: string; fields: TemplateFieldChange[]; highlights: string[] };

export type TemplateDiff = {
  policy: TemplateFieldChange[];
  stages: TemplateStageChange[];
};

type ComparableStage = {
  id?: string;
  position: number;
  name: string;
  kind: string;
  promptTemplate: string;
  autoAdvance?: boolean;
  isolateWorkspace?: boolean;
  modelCandidates?: unknown;
  defaultRejectPosition: number | null;
  allowAgentEditTask: boolean;
  allowAgentSpawnTasks?: boolean;
  allowAgentEditFutureStages?: boolean;
  timeoutSeconds?: number | null;
  timeoutEscalation?: string | null;
  hostWeight?: number | null;
  resourceClaims?: unknown;
  roleId?: string | null;
  roleName?: string | null;
  sharedPromptId?: string | null;
  delaySeconds?: number | null;
  waitUntil?: string | null;
  waitUntilTime?: string | null;
  waitTimezone?: string | null;
};

export function summarizePortable(template: PortableTemplate): TemplateCreateSummary {
  const kinds = { agent: 0, human_only: 0, delay: 0 };
  let humanGateCount = 0;
  for (const stage of template.stages) {
    kinds[stage.kind] += 1;
    if (stage.kind === "human_only" || (stage.kind === "agent" && stage.autoAdvance === false)) humanGateCount += 1;
  }
  return {
    stageCount: template.stages.length,
    kinds,
    humanGateCount,
    policy: {
      maxRejects: template.maxRejects,
      archiveAgentOnStageDeliver: template.archiveAgentOnStageDeliver,
      archiveWorkspaceOnWorkflowComplete: template.archiveWorkspaceOnWorkflowComplete,
      reuseStageAgent: template.reuseStageAgent,
    },
  };
}

export function diffPortableTemplates(before: PortableTemplate, after: PortableTemplate): TemplateDiff {
  return {
    policy: policyChanges(before, after),
    stages: diffStageLists(before.stages.map(comparablePortable), after.stages.map(comparablePortable), false),
  };
}

export function reuseStageIds(
  current: ReadonlyArray<{ id: string; kind: string; name: string }>,
  incoming: ReadonlyArray<{ kind: string; name: string }>,
): Array<string | undefined> {
  const matched = lcs(
    current.map((stage) => `${stage.kind}\0${stage.name}`),
    incoming.map((stage) => `${stage.kind}\0${stage.name}`),
  );
  const ids: Array<string | undefined> = incoming.map(() => undefined);
  for (const [currentIndex, incomingIndex] of matched) ids[incomingIndex] = current[currentIndex]?.id;
  return ids;
}

export function boundText(value: string): string | { truncated: true; chars: number; preview: string } {
  if (value.length <= TEXT_LIMIT) return value;
  return { truncated: true, chars: value.length, preview: value.slice(0, TEXT_LIMIT) };
}

function policyChanges(before: PortableTemplate, after: PortableTemplate): TemplateFieldChange[] {
  const changes: TemplateFieldChange[] = [];
  for (const field of POLICY_FIELDS) {
    if (Object.is(before[field], after[field])) continue;
    changes.push({ field, before: presentValue(field, before[field]), after: presentValue(field, after[field]) });
  }
  return changes;
}

function comparablePortable(stage: PortableStage): ComparableStage {
  const shared = {
    position: stage.position,
    name: stage.name,
    kind: stage.kind,
    promptTemplate: stage.promptTemplate,
    defaultRejectPosition: stage.defaultRejectPosition,
    allowAgentEditTask: stage.allowAgentEditTask,
    allowAgentEditFutureStages: stage.allowAgentEditFutureStages,
    allowAgentSpawnTasks: stage.allowAgentSpawnTasks,
  };
  if (stage.kind === "agent") {
    return {
      ...shared,
      autoAdvance: stage.autoAdvance,
      isolateWorkspace: stage.isolateWorkspace,
      modelCandidates: stage.modelCandidates,
      timeoutSeconds: stage.timeoutSeconds ?? null,
      timeoutEscalation: stage.timeoutEscalation ?? null,
      roleName: stage.roleName ?? null,
    };
  }
  if (stage.kind === "human_only") return shared;
  if ("waitUntil" in stage) return { ...shared, waitUntil: stage.waitUntil };
  if ("waitUntilTime" in stage) return { ...shared, waitUntilTime: stage.waitUntilTime, waitTimezone: stage.waitTimezone ?? null };
  return { ...shared, delaySeconds: stage.delaySeconds };
}

const STAGE_FIELDS = [
  "name", "kind", "promptTemplate", "autoAdvance", "isolateWorkspace", "modelCandidates", "defaultRejectPosition",
  "allowAgentEditTask", "allowAgentSpawnTasks", "allowAgentEditFutureStages", "timeoutSeconds", "timeoutEscalation",
  "hostWeight", "resourceClaims", "roleId", "roleName", "sharedPromptId", "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone",
] as const;

function diffStageLists(before: ComparableStage[], after: ComparableStage[], byId: boolean): TemplateStageChange[] {
  const pairs = byId ? alignById(before, after) : alignByKey(before, after);
  const changes: TemplateStageChange[] = [];
  for (const pair of pairs) {
    if (!pair.before && pair.after) {
      changes.push({ op: "add", position: pair.after.position, name: pair.after.name, kind: pair.after.kind, highlights: highlightsOf(undefined, pair.after) });
      continue;
    }
    if (pair.before && !pair.after) {
      changes.push({ op: "remove", position: pair.before.position, name: pair.before.name, kind: pair.before.kind });
      continue;
    }
    if (!pair.before || !pair.after) continue;
    const fields = fieldChanges(pair.before, pair.after);
    const highlights = highlightsOf(pair.before, pair.after);
    if (pair.before.position !== pair.after.position) {
      changes.push({ op: "move", from: pair.before.position, to: pair.after.position, name: pair.after.name, kind: pair.after.kind, fields, highlights });
      continue;
    }
    if (fields.length) changes.push({ op: "change", position: pair.after.position, name: pair.after.name, kind: pair.after.kind, fields, highlights });
  }
  return changes;
}

function alignByKey(before: ComparableStage[], after: ComparableStage[]): Array<{ before?: ComparableStage; after?: ComparableStage }> {
  const matched = lcs(before.map(stageKey), after.map(stageKey));
  const pairs: Array<{ before?: ComparableStage; after?: ComparableStage }> = [];
  let left = 0;
  let right = 0;
  for (const [bi, ai] of matched) {
    while (left < bi) pairs.push({ before: before[left++] });
    while (right < ai) pairs.push({ after: after[right++] });
    pairs.push({ before: before[bi], after: after[ai] });
    left = bi + 1;
    right = ai + 1;
  }
  while (left < before.length) pairs.push({ before: before[left++] });
  while (right < after.length) pairs.push({ after: after[right++] });
  return pairs;
}

function alignById(before: ComparableStage[], after: ComparableStage[]): Array<{ before?: ComparableStage; after?: ComparableStage }> {
  const afterById = new Map(after.filter((stage) => stage.id).map((stage) => [stage.id as string, stage]));
  const used = new Set<string>();
  const pairs: Array<{ before?: ComparableStage; after?: ComparableStage }> = [];
  for (const stage of before) {
    const match = stage.id ? afterById.get(stage.id) : undefined;
    if (match?.id) used.add(match.id);
    pairs.push(match ? { before: stage, after: match } : { before: stage });
  }
  for (const stage of after) {
    if (!stage.id || !used.has(stage.id)) pairs.push({ after: stage });
  }
  return pairs;
}

function lcs(left: string[], right: string[]): Array<[number, number]> {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const scores: number[] = Array.from({ length: rows * cols }, () => 0);
  const at = (row: number, col: number) => scores[row * cols + col] ?? 0;
  for (let row = left.length - 1; row >= 0; row -= 1) {
    for (let col = right.length - 1; col >= 0; col -= 1) {
      scores[row * cols + col] = left[row] === right[col]
        ? at(row + 1, col + 1) + 1
        : Math.max(at(row + 1, col), at(row, col + 1));
    }
  }
  const pairs: Array<[number, number]> = [];
  let row = 0;
  let col = 0;
  while (row < left.length && col < right.length) {
    if (left[row] === right[col]) {
      pairs.push([row, col]);
      row += 1;
      col += 1;
    } else if (at(row + 1, col) >= at(row, col + 1)) row += 1;
    else col += 1;
  }
  return pairs;
}

function stageKey(stage: ComparableStage): string {
  return `${stage.kind}\0${stage.name}`;
}

function fieldChanges(before: ComparableStage, after: ComparableStage): TemplateFieldChange[] {
  const changes: TemplateFieldChange[] = [];
  for (const field of STAGE_FIELDS) {
    const left = before[field];
    const right = after[field];
    if (sameValue(left, right)) continue;
    changes.push({ field, before: presentValue(field, left), after: presentValue(field, right) });
  }
  return changes;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function presentValue(field: string, value: unknown): unknown {
  if (field === "hostWeight" || field === "resourceClaims") return "[redacted]";
  if (typeof value === "string" && (field === "promptTemplate" || field === "description" || field === "rejectLimitPrompt")) return boundText(value);
  return value ?? null;
}

function highlightsOf(before: ComparableStage | undefined, after: ComparableStage): string[] {
  if (!before) {
    const tags: string[] = [];
    if (after.kind === "human_only") tags.push("human_gate");
    if (after.autoAdvance === false) tags.push("auto_advance");
    if (Array.isArray(after.modelCandidates) && after.modelCandidates.length > 0) tags.push("models");
    if (after.defaultRejectPosition != null) tags.push("reject_target");
    if (after.timeoutSeconds != null || after.timeoutEscalation) tags.push("timeout");
    if (after.hostWeight != null || (Array.isArray(after.resourceClaims) && after.resourceClaims.length > 0)) tags.push("concurrency");
    if (after.roleId != null || after.roleName != null) tags.push("role");
    if (after.isolateWorkspace) tags.push("isolation");
    if (after.allowAgentEditTask || after.allowAgentSpawnTasks || after.allowAgentEditFutureStages) tags.push("permissions");
    return tags;
  }
  const tags: string[] = [];
  const changed = (field: keyof ComparableStage) => !sameValue(before?.[field] ?? null, after[field] ?? null);
  if (changed("kind") && (before.kind === "human_only" || after.kind === "human_only")) tags.push("human_gate");
  if (changed("autoAdvance")) tags.push("auto_advance");
  if (changed("modelCandidates")) tags.push("models");
  if (changed("defaultRejectPosition")) tags.push("reject_target");
  if (changed("timeoutSeconds") || changed("timeoutEscalation")) tags.push("timeout");
  if (changed("hostWeight") || changed("resourceClaims")) tags.push("concurrency");
  if (changed("roleId") || changed("roleName")) tags.push("role");
  if (changed("isolateWorkspace")) tags.push("isolation");
  if (changed("allowAgentEditTask") || changed("allowAgentSpawnTasks") || changed("allowAgentEditFutureStages")) tags.push("permissions");
  return tags;
}

export type AuditedTemplateSide = {
  row: {
    name: string;
    description: string;
    catalog_connection_id: string | null;
    max_rejects: number;
    reject_limit_prompt: string;
    archive_agent_on_stage_deliver: number;
    archive_workspace_on_workflow_complete: number;
    reuse_stage_agent: number;
  };
  stages: AuditedStage[];
};

export type AuditedStage = ComparableStage & {
  id: string;
  connectionId: string | null;
  cwd: string | null;
};

export function diffAuditedTemplates(before: AuditedTemplateSide | null, after: AuditedTemplateSide): unknown {
  if (!before) {
    return {
      op: "create",
      name: after.row.name,
      description: boundText(after.row.description),
      maxRejects: after.row.max_rejects,
      rejectLimitPrompt: boundText(after.row.reject_limit_prompt),
      catalogConnectionId: after.row.catalog_connection_id,
      stageCount: after.stages.length,
      stages: after.stages.map((stage) => ({
        position: stage.position,
        name: stage.name,
        kind: stage.kind,
        ...(stage.roleId ? { roleId: stage.roleId } : {}),
        ...(stage.sharedPromptId ? { sharedPromptId: stage.sharedPromptId } : {}),
        prompt: boundText(stage.promptTemplate),
      })),
    };
  }
  const policy = policyChanges(sideTemplate(before), sideTemplate(after));
  if (before.row.catalog_connection_id !== after.row.catalog_connection_id) {
    policy.push({ field: "catalogConnectionId", before: before.row.catalog_connection_id, after: after.row.catalog_connection_id });
  }
  return { op: "update", policy, stages: diffStageLists(before.stages, after.stages, true) };
}

function sideTemplate(side: AuditedTemplateSide): PortableTemplate {
  return {
    name: side.row.name,
    description: side.row.description,
    maxRejects: side.row.max_rejects,
    rejectLimitPrompt: side.row.reject_limit_prompt,
    archiveAgentOnStageDeliver: side.row.archive_agent_on_stage_deliver === 1,
    archiveWorkspaceOnWorkflowComplete: side.row.archive_workspace_on_workflow_complete === 1,
    reuseStageAgent: side.row.reuse_stage_agent === 1,
    stages: [],
  };
}
