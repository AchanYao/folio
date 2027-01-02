import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { normalizeReusedStageRun, parseContextValue, type StageContextHeaders } from "./stage-attribution.js";

/**
 * Single authoritative allowlist of 16 MCP tools that may default an omitted
 * `taskId` from validated paired `x-folio-task-id` + `x-folio-stage-run-id`
 * HTTP headers for `desk_` client tokens.
 *
 * - 9 read-only stage tools
 * - 7 strongly anchored stage write tools
 */
export const STAGE_CONTEXT_DEFAULT_TASK_ID_TOOLS: ReadonlySet<string> = new Set([
  // 9 read-only stage tools
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "get_review_brief",
  "get_setup_context",
  "list_setup_history",
  "read_setup_history_session",
  "get_dispatch_context",
  // 7 strong-anchor stage write tools
  "update_comment_status",
  "wait_for_task_events",
  "dispatch_task",
  "reject_stage",
  "patch_task_workflow",
  "deliver_stage",
  "submit_review_brief",
]);

/** Tools that require explicit `taskId` with cross-task attribution guidance. */
const EXPLICIT_ATTRIBUTION_TOOLS: ReadonlySet<string> = new Set([
  "add_comment",
  "add_evidence",
]);

/**
 * Tools whose defaulted `taskId` additionally requires a non-empty string
 * `expectedRunId` anchor (preventing accidental hits on idle/waiting tasks).
 */
export const EXPECTED_RUN_ANCHORED_TOOLS: ReadonlySet<string> = new Set([
  "patch_task_workflow",
  "reject_stage",
  "wait_for_task_events",
  "dispatch_task",
]);

/** Global list tools whose omitted `taskId` means "all tasks". Never default. */
const GLOBAL_OPTIONAL_TASK_ID_TOOLS: ReadonlySet<string> = new Set([
  "list_task_events",
  "list_model_switch_events",
]);

/** Stage-defaultable tools that fall back to global read mode when both `taskId` and stage headers are omitted. */
const GLOBAL_WHEN_NO_HEADERS_TOOLS: ReadonlySet<string> = new Set([
  "get_dispatch_context",
]);

/** Tools that resolve an omitted `stageRunId` via reuse normalization when defaulted. */
export const STAGE_CONTEXT_RUN_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  "deliver_stage",
  "submit_review_brief",
]);

export type ResolvedAgentTaskId = {
  args: Record<string, unknown>;
  defaultedStageRun: StageRunRow | null;
};

/**
 * Resolve an omitted `taskId` for `desk_` MCP tool calls using validated,
 * paired HTTP stage context headers (`x-folio-task-id` + `x-folio-stage-run-id`).
 *
 * - Never mutates caller `args`.
 * - Never falls back for explicit values (even `""`, whitespace, `null`, or non-strings).
 * - Never lets body `sourceTaskId`/`sourceStageRunId` substitute missing HTTP headers.
 * - Never leaks whether a foreign `stageRunId` exists.
 */
export function resolveAgentToolTaskId(
  store: FolioStore,
  name: string,
  args: Record<string, unknown>,
  headers: StageContextHeaders | undefined,
  toolHasTaskId: boolean,
): ResolvedAgentTaskId {
  if (!toolHasTaskId || GLOBAL_OPTIONAL_TASK_ID_TOOLS.has(name)) {
    return { args, defaultedStageRun: null };
  }
  // Only truly omitted `taskId` (`undefined`) may enter fallback resolution.
  if (args.taskId !== undefined) {
    return { args, defaultedStageRun: null };
  }

  const hasAnyHeader = headers?.taskId !== undefined || headers?.stageRunId !== undefined;
  if (!hasAnyHeader) {
    if (GLOBAL_WHEN_NO_HEADERS_TOOLS.has(name)) {
      return { args, defaultedStageRun: null };
    }
    throw httpError(400, "bad_field", "field.required", { label: "taskId" });
  }

  if (!STAGE_CONTEXT_DEFAULT_TASK_ID_TOOLS.has(name)) {
    const key = EXPLICIT_ATTRIBUTION_TOOLS.has(name)
      ? "agent.task_id_required_explicit_attribution"
      : "agent.task_id_required_explicit";
    throw httpError(400, "bad_field", key, { tool: name });
  }

  const headerTaskId = parseContextValue(headers?.taskId);
  const headerRunId = parseContextValue(headers?.stageRunId);
  if (headerTaskId === undefined || headerRunId === undefined) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }

  const bodyTaskId = parseContextValue(args.sourceTaskId);
  const bodyRunId = parseContextValue(args.sourceStageRunId);
  if ((bodyTaskId !== undefined) !== (bodyRunId !== undefined)) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if (bodyTaskId !== undefined && bodyTaskId !== headerTaskId) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  if (bodyRunId !== undefined && bodyRunId !== headerRunId) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }

  if (EXPECTED_RUN_ANCHORED_TOOLS.has(name)) {
    const expectedRunId = args.expectedRunId;
    if (typeof expectedRunId !== "string" || !expectedRunId.trim()) {
      throw httpError(400, "bad_field", "agent.task_id_required_explicit", { tool: name });
    }
  }

  const sourceRun = store.runs.getStageRun(headerRunId);
  if (!sourceRun || sourceRun.task_id !== headerTaskId) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }

  return {
    args: { ...args, taskId: headerTaskId },
    defaultedStageRun: sourceRun,
  };
}

/**
 * Resolve the effective `stageRunId` for `deliver_stage` / `submit_review_brief`
 * when `taskId` was defaulted from stage context headers.
 *
 * - Explicit `stageRunId` must be a non-empty string (never silently ignored).
 * - Omitted `stageRunId` normalizes confirmed same-session reuse and requires
 *   the resolved run to match `task.current_run_id` (409 otherwise).
 */
export function resolveDefaultedStageRunForWrite(
  store: FolioStore,
  task: TaskRow,
  bodyStageRunId: unknown,
  defaultedStageRun: StageRunRow | null | undefined,
): { stageRunId: string | undefined; expectedRunId: string | undefined } {
  if (bodyStageRunId !== undefined) {
    if (typeof bodyStageRunId !== "string" || !bodyStageRunId.trim()) {
      throw httpError(400, "bad_field", "agent.stage_run_id_required");
    }
    return { stageRunId: bodyStageRunId.trim(), expectedRunId: undefined };
  }
  if (!defaultedStageRun) {
    return { stageRunId: undefined, expectedRunId: undefined };
  }
  const freshSourceRun = store.runs.getStageRun(defaultedStageRun.id);
  if (!freshSourceRun || freshSourceRun.task_id !== task.id) {
    throw httpError(400, "bad_field", "agent.stage_context_invalid");
  }
  const resolvedRun = normalizeReusedStageRun(store, task, freshSourceRun);
  if (task.current_run_id !== resolvedRun.id) {
    throw httpError(409, "not_current", "workflow.run_not_current");
  }
  return { stageRunId: resolvedRun.id, expectedRunId: resolvedRun.id };
}
