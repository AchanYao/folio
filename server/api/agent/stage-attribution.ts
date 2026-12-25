import { FOLIO_CONTEXT_RUN_HEADER, FOLIO_CONTEXT_TASK_HEADER } from "@shared/dto/common.js";
import { isCommentScope } from "@shared/vocab.js";
import type { FolioActor } from "../../actors.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import { isUnreconciledRun, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";

const MAX_CONTEXT_ID_LENGTH = 80;

export type StageContextHeaders = {
  taskId?: string;
  stageRunId?: string;
};

export type StageAttribution = {
  stageRunId: string | null;
  defaultStageId: string | null;
  run: StageRunRow | null;
};

type ExplicitStageRun =
  | { mode: "omitted" }
  | { mode: "explicit_none" }
  | { mode: "explicit_run"; run: StageRunRow };

export function extractStageContextHeaders(header: (name: string) => string | undefined): StageContextHeaders {
  return {
    taskId: header(FOLIO_CONTEXT_TASK_HEADER),
    stageRunId: header(FOLIO_CONTEXT_RUN_HEADER),
  };
}

/**
 * Resolve per-request stage attribution for comments and evidence without guessing
 * from task.current_run_id, parent comments, notifications, timestamps, or live state.
 */
export function resolveStageAttribution(
  store: FolioStore,
  actor: FolioActor,
  task: TaskRow,
  body: Record<string, unknown>,
  options: {
    surface: "comment" | "evidence";
    headers?: StageContextHeaders;
  },
): StageAttribution {
  if (actor.kind === "run") {
    assertStageTokenBody(actor, body, options.surface);
    const run = store.runs.getStageRun(actor.stageRunId);
    return {
      stageRunId: actor.stageRunId,
      defaultStageId: run?.task_stage_id ?? null,
      run,
    };
  }

  const explicit = parseExplicitStageRun(store, task.id, body.stageRunId, options.surface);
  const context = parseImplicitStageContext(options.headers, body);
  const commentCheck = options.surface === "comment" ? readCommentScope(body) : null;

  if (!context) {
    if (explicit.mode === "explicit_run") {
      return { stageRunId: explicit.run.id, defaultStageId: explicit.run.task_stage_id, run: explicit.run };
    }
    assertScopeStageWhenUnattributed(commentCheck);
    return { stageRunId: null, defaultStageId: null, run: null };
  }

  if (context.taskId !== task.id) {
    if (explicit.mode === "omitted") {
      throw httpError(400, "bad_field", "agent.cross_task_attribution_required", {
        sourceTaskId: context.taskId,
        taskId: task.id,
      });
    }
    if (explicit.mode === "explicit_none") {
      assertScopeStageWhenUnattributed(commentCheck);
      return { stageRunId: null, defaultStageId: null, run: null };
    }
    return { stageRunId: explicit.run.id, defaultStageId: explicit.run.task_stage_id, run: explicit.run };
  }

  const sourceRun = store.runs.getStageRun(context.stageRunId);
  if (!sourceRun || sourceRun.task_id !== task.id) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if (explicit.mode === "explicit_run") {
    return { stageRunId: explicit.run.id, defaultStageId: explicit.run.task_stage_id, run: explicit.run };
  }
  if (explicit.mode === "explicit_none") {
    assertScopeStageWhenUnattributed(commentCheck);
    return { stageRunId: null, defaultStageId: null, run: null };
  }
  const resolvedRun = normalizeReusedStageRun(store, task, sourceRun);

  if (commentCheck && commentCheck.scope === "stage" && commentCheck.hasScopeStageId) {
    const scopeStageId = validateCommentScopeStageId(store, task.id, commentCheck.rawScopeStageId);
    if (scopeStageId !== resolvedRun.task_stage_id) {
      throw httpError(400, "bad_field", "agent.cross_stage_attribution_required", {
        scopeStageId,
        sourceStageId: resolvedRun.task_stage_id,
      });
    }
  }

  return {
    stageRunId: resolvedRun.id,
    defaultStageId: resolvedRun.task_stage_id,
    run: resolvedRun,
  };
}

function assertStageTokenBody(
  actor: Extract<FolioActor, { kind: "run" }>,
  body: Record<string, unknown>,
  surface: "comment" | "evidence",
): void {
  const key = surface === "evidence" ? "agent.stage_token_evidence" : "agent.stage_token_comment";
  if (body.stageRunId !== undefined && body.stageRunId !== actor.stageRunId) {
    throw httpError(403, "forbidden", key);
  }
  if (body.sourceStageRunId !== undefined && body.sourceStageRunId !== actor.stageRunId) {
    throw httpError(403, "forbidden", key);
  }
  if (body.sourceTaskId !== undefined && body.sourceTaskId !== actor.taskId) {
    throw httpError(403, "forbidden", key);
  }
}

function parseExplicitStageRun(
  store: FolioStore,
  taskId: string,
  value: unknown,
  surface: "comment" | "evidence",
): ExplicitStageRun {
  if (value === undefined) return { mode: "omitted" };
  if (value === null) return { mode: "explicit_none" };
  const invalidKey = surface === "evidence" ? "agent.evidence_stage_run_invalid" : "agent.stage_context_invalid";
  if (typeof value !== "string" || !value.trim() || value.length > MAX_CONTEXT_ID_LENGTH) {
    throw httpError(400, "bad_field", invalidKey);
  }
  const run = store.runs.getStageRun(value.trim());
  if (!run || run.task_id !== taskId) {
    throw httpError(400, "bad_field", invalidKey);
  }
  return { mode: "explicit_run", run };
}

function parseImplicitStageContext(
  headers: StageContextHeaders | undefined,
  body: Record<string, unknown>,
): { taskId: string; stageRunId: string } | null {
  const headerTaskId = parseContextValue(headers?.taskId);
  const headerRunId = parseContextValue(headers?.stageRunId);
  const bodyTaskId = parseContextValue(body.sourceTaskId);
  const bodyRunId = parseContextValue(body.sourceStageRunId);

  if ((headerTaskId !== undefined) !== (headerRunId !== undefined)) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if ((bodyTaskId !== undefined) !== (bodyRunId !== undefined)) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if (headerTaskId !== undefined && bodyTaskId !== undefined && headerTaskId !== bodyTaskId) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if (headerRunId !== undefined && bodyRunId !== undefined && headerRunId !== bodyRunId) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }

  const taskId = headerTaskId ?? bodyTaskId;
  const stageRunId = headerRunId ?? bodyRunId;
  if (taskId === undefined || stageRunId === undefined) return null;
  return { taskId, stageRunId };
}

function assertScopeStageWhenUnattributed(
  commentCheck: { scope: "task" | "stage"; hasScopeStageId: boolean } | null,
): void {
  if (commentCheck && commentCheck.scope === "stage" && !commentCheck.hasScopeStageId) {
    throw httpError(400, "bad_field", "comment.scope_stage_required");
  }
}

export function parseContextValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_CONTEXT_ID_LENGTH) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  return trimmed;
}

function readCommentScope(body: Record<string, unknown>): {
  scope: "task" | "stage";
  hasScopeStageId: boolean;
  rawScopeStageId: unknown;
} {
  const scopeRaw = body.scope;
  const scope = scopeRaw === undefined ? "task" : scopeRaw;
  if (typeof scope !== "string" || !isCommentScope(scope)) {
    throw httpError(400, "bad_field", "comment.scope_invalid");
  }
  const hasScopeStageId = body.scopeStageId !== undefined && body.scopeStageId !== null;
  return { scope, hasScopeStageId, rawScopeStageId: body.scopeStageId };
}

function validateCommentScopeStageId(store: FolioStore, taskId: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "bad_field", "comment.scope_stage_not_found");
  }
  const stageId = value.trim();
  const stage = store.workflow.getTaskStage(stageId);
  if (!stage || stage.task_id !== taskId) {
    throw httpError(400, "bad_field", "comment.scope_stage_not_found");
  }
  return stageId;
}

export function normalizeReusedStageRun(store: FolioStore, task: TaskRow, sourceRun: StageRunRow): StageRunRow {
  if (sourceRun.kind !== "agent" || !sourceRun.paseo_agent_id || !sourceRun.connection_id) {
    return sourceRun;
  }
  const sourceGeneration = sourceRun.paseo_endpoint_generation ?? 0;
  const sourceLineage = stageLineage(store, task.id, sourceRun.task_stage_id);
  const candidates = store.runs.listStageRuns(task.id).filter((run) => {
    if (run.kind !== "agent") return false;
    if (run.paseo_agent_id !== sourceRun.paseo_agent_id) return false;
    if (run.connection_id !== sourceRun.connection_id) return false;
    if ((run.paseo_endpoint_generation ?? 0) !== sourceGeneration) return false;
    if (run.attempt < sourceRun.attempt) return false;
    if (run.id !== sourceRun.id) {
      if (run.reuse_dispatch_json != null && run.reuse_dispatch_json !== "") return false;
      if (isUnreconciledRun(run)) return false;
      if (run.pending_switch_json != null) return false;
    }
    if (run.task_stage_id === sourceRun.task_stage_id) return true;
    return sourceLineage.has(run.task_stage_id) || stageLineage(store, task.id, run.task_stage_id).has(sourceRun.task_stage_id);
  });
  if (candidates.length === 0) return sourceRun;
  const current = task.current_run_id ? candidates.find((run) => run.id === task.current_run_id) : undefined;
  if (current) return current;
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (candidate.attempt >= best.attempt) best = candidate;
  }
  return best;
}

function stageLineage(store: FolioStore, taskId: string, stageId: string): Set<string> {
  const ids = new Set<string>();
  let current: string | null = stageId;
  while (current && !ids.has(current)) {
    const stage = store.workflow.getTaskStage(current);
    if (!stage || stage.task_id !== taskId || stage.kind !== "agent") break;
    ids.add(current);
    current = stage.previous_agent_stage_id;
  }
  return ids;
}
