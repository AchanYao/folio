import type { TaskRow } from "../../store/tasks.js";

type TaskRowDefaultKey =
  | "description"
  | "status"
  | "priority"
  | "task_type_id"
  | "owner_type"
  | "owner_agent_key"
  | "next_action"
  | "acceptance_criteria"
  | "acceptance_checklist_revision"
  | "template_id"
  | "archive_agent_on_stage_deliver"
  | "archive_workspace_on_workflow_complete"
  | "reuse_stage_agent"
  | "current_stage_id"
  | "workflow_state"
  | "completed_at"
  | "closed_at"
  | "closed_by"
  | "close_reason"
  | "external_ref"
  | "external_url"
  | "external_source_id"
  | "external_namespace"
  | "external_namespace_archived"
  | "current_run_id"
  | "max_rejects"
  | "reject_limit_prompt"
  | "auto_reject_count"
  | "auto_reject_source_stage_id"
  | "worktree_enabled"
  | "worktree_base"
  | "worktree_frozen";

export type TaskRowInput = Pick<TaskRow, "id" | "project_id" | "title" | "owner_name" | "reviewer_name" | "created_at" | "updated_at">
  & Partial<Pick<TaskRow, TaskRowDefaultKey>>;

/** One place for a new task row. `undefined` keeps the default; it does not wipe it. */
export function buildTaskRow(input: TaskRowInput): TaskRow {
  return {
    id: input.id,
    project_id: input.project_id,
    title: input.title,
    description: input.description ?? "",
    status: input.status ?? "backlog",
    priority: input.priority ?? "none",
    task_type_id: input.task_type_id ?? null,
    owner_type: input.owner_type ?? "human",
    owner_name: input.owner_name,
    owner_agent_key: input.owner_agent_key ?? null,
    reviewer_name: input.reviewer_name,
    next_action: input.next_action ?? "",
    acceptance_criteria: input.acceptance_criteria ?? "",
    acceptance_checklist_revision: input.acceptance_checklist_revision ?? 0,
    template_id: input.template_id ?? null,
    archive_agent_on_stage_deliver: input.archive_agent_on_stage_deliver ?? 0,
    archive_workspace_on_workflow_complete: input.archive_workspace_on_workflow_complete ?? 0,
    reuse_stage_agent: input.reuse_stage_agent ?? 0,
    current_stage_id: input.current_stage_id ?? null,
    workflow_state: input.workflow_state ?? "idle",
    completed_at: input.completed_at ?? null,
    closed_at: input.closed_at ?? null,
    closed_by: input.closed_by ?? null,
    close_reason: input.close_reason ?? null,
    external_ref: input.external_ref ?? null,
    external_url: input.external_url ?? "",
    external_source_id: input.external_source_id ?? null,
    external_namespace: input.external_namespace ?? null,
    external_namespace_archived: input.external_namespace_archived ?? null,
    created_at: input.created_at,
    updated_at: input.updated_at,
    current_run_id: input.current_run_id ?? null,
    max_rejects: input.max_rejects ?? 3,
    reject_limit_prompt: input.reject_limit_prompt ?? "",
    auto_reject_count: input.auto_reject_count ?? 0,
    auto_reject_source_stage_id: input.auto_reject_source_stage_id ?? null,
    worktree_enabled: input.worktree_enabled ?? null,
    worktree_base: input.worktree_base ?? null,
    worktree_frozen: input.worktree_frozen ?? 0,
  };
}
