import type { TokenPermission } from "@shared/token-permissions.js";
import type { DeskAgentActor, FolioActor } from "../../actors.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { EventSourceRow } from "../../store/events.js";
import {
  assertClientTokenStillActive,
  assertPrivilegedStageBodyPermissions,
  assertWorkflowTopologyPermissions,
  authenticateClientToken,
  hasTokenPermission,
  insufficientPermissionError,
  isClientTokenRowActive,
  requireAnyTokenPermission,
  requireTokenPermissions,
} from "../../token-auth.js";

export {
  assertClientTokenStillActive,
  assertPrivilegedStageBodyPermissions,
  assertWorkflowTopologyPermissions,
  authenticateClientToken,
  hasTokenPermission,
  insufficientPermissionError,
  isClientTokenRowActive,
  requireAnyTokenPermission,
  requireTokenPermissions,
};

export type RoutePermissionPolicy =
  | { kind: "self_introspect" }
  | { kind: "mcp" }
  | { kind: "forbidden" }
  | { kind: "all"; permissions: readonly TokenPermission[] }
  | { kind: "any"; permissions: readonly TokenPermission[] };

export type McpToolPermissionPolicy =
  | { kind: "all"; permissions: readonly TokenPermission[] }
  | { kind: "any"; permissions: readonly TokenPermission[] };

const all = (...permissions: TokenPermission[]): { kind: "all"; permissions: readonly TokenPermission[] } => ({
  kind: "all",
  permissions,
});

const any = (...permissions: TokenPermission[]): { kind: "any"; permissions: readonly TokenPermission[] } => ({
  kind: "any",
  permissions,
});

/**
 * Single authoritative default-deny permission policy table for all 107 Agent HTTP routes.
 * Any route under /api/agent/v1/* absent from this table is denied by default.
 */
export const AGENT_ROUTE_POLICIES: Readonly<Record<string, RoutePermissionPolicy>> = {
  // Self introspection & MCP transport
  "GET /api/agent/v1/token": { kind: "self_introspect" },
  "POST /api/agent/v1/mcp": { kind: "mcp" },

  // Unconditionally forbidden for client tokens (route handlers emit their domain 403)
  "DELETE /api/agent/v1/tasks/:id/comments/:commentId": { kind: "forbidden" },
  "POST /api/agent/v1/tasks/:id/done": { kind: "forbidden" },
  "POST /api/agent/v1/tasks/:id/reject": { kind: "forbidden" },

  // Ordinary session task subscriptions & handoff (unified desk_ fine-grained permission)
  "GET /api/agent/v1/session-watches": all("session_watches:write"),
  "POST /api/agent/v1/session-watches": all("session_watches:write"),
  "DELETE /api/agent/v1/session-watches/:taskId": all("session_watches:write"),
  "POST /api/agent/v1/session-watch-handoff/watches": all("session_watches:write"),
  "POST /api/agent/v1/session-watch-handoff/migrations": all("session_watches:write"),
  "GET /api/agent/v1/session-watch-handoff/receipts/:handoffId": all("session_watches:write"),
  "POST /api/agent/v1/session-watch-handoff/watches/:taskId/cancel": all("session_watches:write"),
  "POST /api/agent/v1/session-watch-handoff/invalidate": all("session_watches:write"),

  // 1. Tasks & Collaboration
  "GET /api/agent/v1/inbox": all("tasks:read"),
  "GET /api/agent/v1/insights": all("tasks:read"),
  "GET /api/agent/v1/task-events": all("tasks:read"),
  "GET /api/agent/v1/task-events/stream": all("tasks:read"),
  "GET /api/agent/v1/tasks": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/attachments/:attId": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/briefs": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/briefs/:briefId": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/comments": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/comments/:commentId": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/context": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/evidences": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/attachments/:attId": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/runs": all("tasks:read"),
  "GET /api/agent/v1/tasks/:id/runs/:runId": all("tasks:read"),

  "POST /api/agent/v1/tasks": all("tasks:write"),
  "PATCH /api/agent/v1/tasks/:id": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/comments": all("tasks:write"),
  "PATCH /api/agent/v1/tasks/:id/comments/:commentId": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/attachments": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/artifacts": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/evidences": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/briefs": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/links": all("tasks:write"),
  "PATCH /api/agent/v1/tasks/:id/links/:linkId": all("tasks:write"),
  "DELETE /api/agent/v1/tasks/:id/links/:linkId": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/child-tasks": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/progress": all("tasks:write"),
  "POST /api/agent/v1/tasks/:id/submit": all("tasks:write"),

  "DELETE /api/agent/v1/tasks/:id": all("tasks:delete"),

  // 2. Workflow Execution & Control
  "POST /api/agent/v1/tasks/:id/start": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/attach-session": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/deliver": any("workflow:write", "workflow:approve_human"),
  "POST /api/agent/v1/tasks/:id/stages/:stageId/approve": any("workflow:write", "workflow:approve_human"),
  "POST /api/agent/v1/tasks/:id/stages/:stageId/reject": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/reject-count/reset": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/workflow/patch": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/template-migration": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/stage-wait": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/stage-wait/cancel": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/dispatch": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/close": all("workflow:write"),
  "POST /api/agent/v1/tasks/:id/setup-proposal": all("workflow:write"),
  "POST /api/agent/v1/setup-task": all("tasks:write", "workflow:write"),

  // 3. Human Approvals & Final Acceptance
  "POST /api/agent/v1/tasks/:id/briefs/:briefId/decide": all("briefs:decide"),
  "PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId": all("briefs:decide"),
  "POST /api/agent/v1/tasks/:id/accept": all("tasks:accept"),
  "POST /api/agent/v1/tasks/:id/reject-unstaged": all("tasks:accept"),

  // 4. External Events
  "GET /api/agent/v1/event-sources": all("events:read"),
  "GET /api/agent/v1/events": all("events:read"),
  "POST /api/agent/v1/events/dry-run": all("events:read"),
  "POST /api/agent/v1/events/ingest": all("events:ingest"),
  "POST /api/agent/v1/event-sources": all("config:write"),
  "PATCH /api/agent/v1/event-sources/:id": all("config:write"),
  "DELETE /api/agent/v1/event-sources/:id": all("config:write"),

  // 5. Site Configuration & Privileged Observation
  "GET /api/agent/v1/projects": all("config:read"),
  "GET /api/agent/v1/templates": all("config:read"),
  "GET /api/agent/v1/templates/:id": all("config:read"),
  "GET /api/agent/v1/templates/:id/audits": all("config:read"),
  "GET /api/agent/v1/roles": all("config:read"),
  "GET /api/agent/v1/roles/:id": all("config:read"),
  "GET /api/agent/v1/prompt-templates": all("config:read"),
  "GET /api/agent/v1/prompt-templates/:id": all("config:read"),
  "GET /api/agent/v1/task-types": all("config:read"),
  "GET /api/agent/v1/connections": all("config:read"),
  "GET /api/agent/v1/connections/:id/catalog": all("config:read"),
  "GET /api/agent/v1/schedules": all("config:read"),
  "GET /api/agent/v1/settings/scheduling": all("config:read"),
  "GET /api/agent/v1/settings/timeout": all("config:read"),
  "GET /api/agent/v1/settings/dispatch": all("config:read"),
  "GET /api/agent/v1/model-switch/config": all("config:read"),
  "GET /api/agent/v1/model-switch/cooldowns": all("config:read"),
  "GET /api/agent/v1/model-switch/events": all("config:read"),
  "POST /api/agent/v1/model-switch/test": all("config:read"),

  // Cross-module read combinations
  "GET /api/agent/v1/tasks/:id/template-migration/preview": all("tasks:read", "config:read"),
  "GET /api/agent/v1/tasks/:id/dispatch/context": all("tasks:read", "config:read"),
  "GET /api/agent/v1/tasks/:id/setup-proposal/context": all("tasks:read", "config:read"),
  "GET /api/agent/v1/roles/:id/references": all("tasks:read", "config:read"),
  "GET /api/agent/v1/prompt-templates/:id/references": all("tasks:read", "config:read"),
  "GET /api/agent/v1/templates/:id/references": all("tasks:read", "config:read"),

  // Site configuration writes (G7 cascading delete requires tasks:delete)
  "POST /api/agent/v1/projects": all("config:write"),
  "PATCH /api/agent/v1/projects/:id": all("config:write"),
  "DELETE /api/agent/v1/projects/:id": all("config:write", "tasks:delete"),
  "POST /api/agent/v1/templates": all("config:write"),
  "POST /api/agent/v1/templates/seed-defaults": all("config:write"),
  "PATCH /api/agent/v1/templates/:id": all("config:write"),
  "DELETE /api/agent/v1/templates/:id": all("config:write"),
  "POST /api/agent/v1/roles": all("config:write"),
  "PATCH /api/agent/v1/roles/:id": all("config:write"),
  "DELETE /api/agent/v1/roles/:id": all("config:write"),
  "POST /api/agent/v1/prompt-templates": all("config:write"),
  "PATCH /api/agent/v1/prompt-templates/:id": all("config:write"),
  "DELETE /api/agent/v1/prompt-templates/:id": all("config:write"),
  "POST /api/agent/v1/task-types": all("config:write"),
  "PATCH /api/agent/v1/task-types/:id": all("config:write"),
  "PATCH /api/agent/v1/settings/scheduling": all("config:write"),
  "PATCH /api/agent/v1/settings/timeout": all("config:write"),
  "PATCH /api/agent/v1/settings/dispatch": all("config:write"),
  "PUT /api/agent/v1/model-switch/config": all("config:write"),
  "POST /api/agent/v1/model-switch/config/reset-builtins": all("config:write"),
  "DELETE /api/agent/v1/model-switch/cooldowns": all("config:write"),

  // Privileged cross-host setup history (G10)
  "POST /api/agent/v1/tasks/:id/setup-proposal/history/sessions": all("tasks:read", "config:read", "setup_history:read"),
  "POST /api/agent/v1/tasks/:id/setup-proposal/history/session": all("tasks:read", "config:read", "setup_history:read"),
};

/**
 * Single authoritative default-deny permission policy table for all 66 client MCP tools.
 */
export const AGENT_MCP_TOOL_POLICIES: Readonly<Record<string, McpToolPermissionPolicy>> = {
  // STAGE_TOOLS (12)
  get_task_context: all("tasks:read"),
  get_task_comments: all("tasks:read"),
  get_stage_runs: all("tasks:read"),
  get_linked_task: all("tasks:read"),
  add_comment: all("tasks:write"),
  update_comment_status: all("tasks:write"),
  add_artifact: all("tasks:write"),
  add_evidence: all("tasks:write"),
  submit_review_brief: all("tasks:write"),
  get_review_brief: all("tasks:read"),
  deliver_stage: any("workflow:write", "workflow:approve_human"),
  wait_for_task_events: all("workflow:write"),

  // Conditional stage tool (1)
  spawn_child_tasks: all("tasks:write"),

  // SETUP_TOOLS (4)
  get_setup_context: all("tasks:read", "config:read"),
  list_setup_history: all("tasks:read", "config:read", "setup_history:read"),
  read_setup_history_session: all("tasks:read", "config:read", "setup_history:read"),
  submit_setup_proposal: all("workflow:write"),

  // DISPATCH_TOOLS (2)
  get_dispatch_context: all("tasks:read", "config:read"),
  dispatch_task: all("workflow:write"),

  // Session watch MCP tools (3, desk_ only, not exposed to folio_run_)
  subscribe_task: all("session_watches:write"),
  list_task_subscriptions: all("session_watches:write"),
  unsubscribe_task: all("session_watches:write"),

  // ADMIN_TOOLS
  get_inbox: all("tasks:read"),
  list_projects: all("config:read"),
  create_project: all("config:write"),
  update_project: all("config:write"),
  get_scheduling_settings: all("config:read"),
  update_scheduling_settings: all("config:write"),
  get_timeout_settings: all("config:read"),
  update_timeout_settings: all("config:write"),
  list_templates: all("config:read"),
  create_template: all("config:write"),
  update_template: all("config:write"),
  delete_template: all("config:write"),
  list_tasks: all("tasks:read"),
  create_task: all("tasks:write"),
  update_task: all("tasks:write"),
  close_task: all("workflow:write"),
  start_workflow: all("workflow:write"),
  attach_session: all("workflow:write"),
  patch_task_workflow: all("workflow:write"),
  approve_stage: any("workflow:write", "workflow:approve_human"),
  reject_stage: all("workflow:write"),
  reset_reject_count: all("workflow:write"),
  link_tasks: all("tasks:write"),
  unlink_tasks: all("tasks:write"),
  list_connections: all("config:read"),
  ingest_external_event: all("events:ingest"),
  list_external_events: all("events:read"),
  list_schedules: all("config:read"),
  preview_task_template_migration: all("tasks:read", "config:read"),
  migrate_task_template: all("workflow:write"),
  get_model_switch_config: all("config:read"),
  update_model_switch_config: all("config:write"),
  test_model_switch: all("config:read"),
  list_model_switch_events: all("config:read"),
  list_task_events: all("tasks:read"),
  cancel_stage_wait: all("workflow:write"),
  create_setup_task: all("tasks:write", "workflow:write"),
  get_dispatch_config: all("config:read"),
  update_dispatch_config: all("config:write"),
  list_task_types: all("config:read"),
  create_task_type: all("config:write"),
  update_task_type: all("config:write"),
  get_project_metrics: all("tasks:read"),
  list_roles: all("config:read"),
  list_prompt_templates: all("config:read"),
  get_prompt_template: all("tasks:read", "config:read"),
  create_prompt_template: all("config:write"),
  update_prompt_template: all("config:write"),
  delete_prompt_template: all("config:write"),
  get_role: all("tasks:read", "config:read"),
  create_role: all("config:write"),
  update_role: all("config:write"),
  delete_role: all("config:write"),
};

export function assertAgentRouteAuthorized(actor: FolioActor, method: string, matchedPath: string): void {
  if (actor.kind !== "agent") return;
  const key = `${method.toUpperCase()} ${matchedPath}`;
  const policy = AGENT_ROUTE_POLICIES[key];
  if (!policy) {
    throw httpError(403, "insufficient_permission", "agent.insufficient_permission", {
      permissions: "admin",
    });
  }
  if (policy.kind === "self_introspect" || policy.kind === "mcp" || policy.kind === "forbidden") return;
  if (policy.kind === "all") {
    requireTokenPermissions(actor, ...policy.permissions);
    return;
  }
  requireAnyTokenPermission(actor, ...policy.permissions);
}

export function canListMcpTool(actor: DeskAgentActor, toolName: string): boolean {
  const policy = AGENT_MCP_TOOL_POLICIES[toolName];
  if (!policy) return false;
  if (policy.kind === "all") {
    return policy.permissions.every((permission) => actor.permissionSet.has(permission));
  }
  return policy.permissions.some((permission) => actor.permissionSet.has(permission));
}

export function assertMcpToolEntryAuthorized(actor: FolioActor, toolName: string): void {
  if (actor.kind !== "agent") return;
  const policy = AGENT_MCP_TOOL_POLICIES[toolName];
  if (!policy) {
    throw httpError(403, "insufficient_permission", "agent.insufficient_permission", {
      permissions: "admin",
    });
  }
  if (policy.kind === "all") {
    requireTokenPermissions(actor, ...policy.permissions);
    return;
  }
  requireAnyTokenPermission(actor, ...policy.permissions);
}

/** G1 + B1 + R2-B3: task creation with autoStart, attachSession, or custom stages/patches requires workflow:write and privileged-stage checks. */
export function assertTaskCreatePermissions(actor: FolioActor, body: Record<string, unknown>): void {
  if (actor.kind !== "agent") return;
  if (
    body.autoStart === true
    || (body.attachSession !== undefined && body.attachSession !== null)
    || body.stages !== undefined
    || body.stagePatches !== undefined
  ) {
    requireTokenPermissions(actor, "tasks:write", "workflow:write");
  }
  assertPrivilegedStageBodyPermissions(actor.permissionSet, body);
}

/** G9 + B6 + R2-B1: event source creation/update with webhookSecret or effective autoStart (even when enabled=0, since ingest ignores enabled). */
export function assertEventSourceMutationPermissions(
  actor: FolioActor,
  body: Record<string, unknown>,
  mergedRow?: Pick<EventSourceRow, "enabled" | "auto_start" | "routing_rules_json">,
): void {
  if (actor.kind !== "agent") return;
  const needed = new Set<TokenPermission>(["config:write"]);
  if (Object.hasOwn(body, "webhookSecret")) {
    needed.add("events:ingest");
  }
  const hasBodyRuleAutoStart = Array.isArray(body.routingRules)
    && body.routingRules.some((rule) => Boolean(rule && typeof rule === "object" && (rule as Record<string, unknown>).autoStart === true));
  if (body.autoStart === true || hasBodyRuleAutoStart) {
    needed.add("workflow:write");
  }
  const isPureDisable = body.enabled === false && Object.keys(body).every((key) => key === "enabled");
  if (mergedRow && !isPureDisable) {
    let mergedRulesAutoStart = false;
    try {
      const parsed = JSON.parse(mergedRow.routing_rules_json) as unknown;
      if (Array.isArray(parsed)) {
        mergedRulesAutoStart = parsed.some(
          (rule) => Boolean(rule && typeof rule === "object" && (rule as Record<string, unknown>).autoStart === true),
        );
      }
    } catch {
      mergedRulesAutoStart = true;
    }
    if (mergedRow.auto_start === 1 || mergedRulesAutoStart) {
      needed.add("workflow:write");
    }
  }
  requireTokenPermissions(actor, ...needed);
}

/** G10: cross-host setup history requires an active setup-proposal stage on the target task. */
export function assertSetupHistoryScenario(store: FolioStore, actor: FolioActor, taskId: string): void {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  if (actor.kind === "run") {
    if (actor.taskId !== taskId) throw httpError(403, "forbidden", "agent.setup_token_forbidden");
    const run = store.runs.getStageRun(actor.stageRunId);
    const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
    if (!stage || stage.task_id !== taskId || stage.allow_agent_submit_setup_proposal !== 1) {
      throw httpError(403, "setup_proposal_disabled", "agent.setup_stage_disabled");
    }
    return;
  }
  requireTokenPermissions(actor, "tasks:read", "config:read", "setup_history:read");
  if (task.status === "done" || task.status === "closed" || task.workflow_state === "completed" || task.workflow_state === "closed") {
    throw httpError(403, "setup_proposal_disabled", "agent.setup_stage_disabled");
  }
  const activeStage = task.current_stage_id
    ? store.workflow.getActiveTaskStage(task.current_stage_id)
    : store.workflow.listTaskStages(task.id).find((stage) => stage.status !== "delivered") ?? null;
  if (
    !activeStage
    || activeStage.task_id !== task.id
    || activeStage.allow_agent_submit_setup_proposal !== 1
    || activeStage.status === "delivered"
  ) {
    throw httpError(403, "setup_proposal_disabled", "agent.setup_stage_disabled");
  }
}

export function presentSelfToken(actor: DeskAgentActor, sessionWatchInvalidationGen = 0) {
  return {
    kind: "client" as const,
    id: actor.tokenId,
    name: actor.name,
    tokenPrefix: actor.tokenPrefix,
    scope: actor.scope,
    permissions: [...actor.permissions],
    canApproveHumanStages: actor.canApproveHumanStages,
    sessionWatchInvalidationGen,
    createdAt: actor.createdAt,
    expiresAt: actor.expiresAt,
  };
}
