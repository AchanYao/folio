import type { ErrorKey } from "@shared/errors.js";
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

type ClientRoutePermissionPolicy =
  | { kind: "self_introspect" }
  | { kind: "mcp" }
  | { kind: "forbidden" }
  | { kind: "all"; permissions: readonly TokenPermission[] }
  | { kind: "any"; permissions: readonly TokenPermission[] };

type RunRoutePermissionPolicy =
  | { kind: "allow" }
  | { kind: "handler" }
  | { kind: "deny"; code: string; errorKey: ErrorKey };

type RoutePermissionPolicy = { client: ClientRoutePermissionPolicy; run: RunRoutePermissionPolicy };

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

const RUN_ALLOW = { kind: "allow" } as const;
const RUN_HANDLER = { kind: "handler" } as const;
const runDeny = (code: string, errorKey: ErrorKey): RunRoutePermissionPolicy => ({ kind: "deny", code, errorKey });
const RUN_ADMIN_REQUIRED = runDeny("admin_required", "agent.admin_only");
const RUN_ADMIN_ONLY = runDeny("forbidden", "agent.admin_only");
const RUN_WATCH_FORBIDDEN = runDeny("forbidden", "agent.tool_forbidden");
const RUN_EVENTS_FORBIDDEN = runDeny("forbidden", "agent.stage_token_events");

/** Entry policy for every mounted Agent HTTP route. Handler admission is not business authorization. */
export const AGENT_ROUTE_POLICIES: Readonly<Record<string, RoutePermissionPolicy>> = {
  // Self introspection & MCP transport
  "GET /api/agent/v1/token": { client: { kind: "self_introspect" }, run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/mcp": { client: { kind: "mcp" }, run: RUN_ALLOW },

  // Unconditionally forbidden for client tokens (route handlers emit their domain 403)
  "DELETE /api/agent/v1/tasks/:id/comments/:commentId": { client: { kind: "forbidden" }, run: RUN_HANDLER },
  "POST /api/agent/v1/tasks/:id/done": { client: { kind: "forbidden" }, run: runDeny("human_accept_required", "agent.no_done_route") },
  "POST /api/agent/v1/tasks/:id/reject": { client: { kind: "forbidden" }, run: RUN_ALLOW },

  // Ordinary session task subscriptions & handoff
  "GET /api/agent/v1/session-watches": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "POST /api/agent/v1/session-watches": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "DELETE /api/agent/v1/session-watches/:taskId": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "POST /api/agent/v1/session-watch-handoff/watches": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "POST /api/agent/v1/session-watch-handoff/migrations": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "GET /api/agent/v1/session-watch-handoff/receipts/:handoffId": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "POST /api/agent/v1/session-watch-handoff/watches/:taskId/cancel": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },
  "POST /api/agent/v1/session-watch-handoff/invalidate": { client: all("session_watches:write"), run: RUN_WATCH_FORBIDDEN },

  // 1. Tasks & Collaboration
  "GET /api/agent/v1/inbox": { client: all("tasks:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/insights": { client: all("tasks:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/task-events": { client: all("tasks:read"), run: RUN_EVENTS_FORBIDDEN },
  "GET /api/agent/v1/task-events/stream": { client: all("tasks:read"), run: RUN_EVENTS_FORBIDDEN },
  "GET /api/agent/v1/tasks": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/attachments/:attId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/briefs": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/briefs/:briefId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/comments": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/comments/:commentId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/context": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/evidences": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/attachments/:attId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/linked/:linkedTaskId/comments/:commentId": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/runs": { client: all("tasks:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/runs/:runId": { client: all("tasks:read"), run: RUN_ALLOW },

  "POST /api/agent/v1/tasks": { client: all("tasks:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/tasks/:id": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/comments": { client: all("tasks:write"), run: RUN_ALLOW },
  "PATCH /api/agent/v1/tasks/:id/comments/:commentId": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/attachments": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/artifacts": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/evidences": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/briefs": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/links": { client: all("tasks:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/tasks/:id/links/:linkId": { client: all("tasks:write"), run: RUN_ADMIN_REQUIRED },
  "DELETE /api/agent/v1/tasks/:id/links/:linkId": { client: all("tasks:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/child-tasks": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/progress": { client: all("tasks:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/submit": { client: all("tasks:write"), run: RUN_ALLOW },

  "DELETE /api/agent/v1/tasks/:id": { client: all("tasks:delete"), run: RUN_ADMIN_REQUIRED },

  // 2. Workflow Execution & Control
  "POST /api/agent/v1/tasks/:id/start": { client: all("workflow:write"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/tasks/:id/attach-session": { client: all("workflow:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/dispatch-from-session": { client: all("tasks:write", "workflow:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/deliver": { client: any("workflow:write", "workflow:approve_human"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/stages/:stageId/approve": { client: any("workflow:write", "workflow:approve_human"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/stages/:stageId/reject": { client: all("workflow:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/reject-count/reset": { client: all("workflow:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/workflow/patch": { client: all("workflow:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/template-migration": { client: all("workflow:write"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/tasks/:id/stage-wait": { client: all("workflow:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/stage-wait/cancel": { client: all("workflow:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/tasks/:id/dispatch": { client: all("workflow:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/close": { client: all("workflow:write"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/tasks/:id/setup-proposal": { client: all("workflow:write"), run: RUN_ALLOW },
  "POST /api/agent/v1/setup-task": { client: all("tasks:write", "workflow:write"), run: RUN_ADMIN_REQUIRED },

  // 3. Human Approvals & Final Acceptance
  "POST /api/agent/v1/tasks/:id/briefs/:briefId/decide": { client: all("briefs:decide"), run: runDeny("forbidden", "review_brief.decide_forbidden") },
  "PATCH /api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId": { client: all("briefs:decide"), run: runDeny("forbidden", "review_brief.annotation_update_forbidden") },
  "POST /api/agent/v1/tasks/:id/accept": { client: all("tasks:accept"), run: runDeny("human_accept_required", "review_brief.admin_accept_run_forbidden") },
  "POST /api/agent/v1/tasks/:id/reject-unstaged": { client: all("tasks:accept"), run: runDeny("forbidden", "review_brief.admin_reject_unstaged_run_forbidden") },

  // 4. External Events
  "GET /api/agent/v1/event-sources": { client: all("events:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/events": { client: all("events:read"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/events/dry-run": { client: all("events:read"), run: runDeny("forbidden", "event.stage_token_dry_run") },
  "POST /api/agent/v1/events/ingest": { client: all("events:ingest"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/event-sources": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/event-sources/:id": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "DELETE /api/agent/v1/event-sources/:id": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },

  // 5. Site Configuration & Privileged Observation
  "GET /api/agent/v1/projects": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/templates": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/templates/:id": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/templates/:id/audits": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/roles": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/roles/:id": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/task-types": { client: all("config:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/connections": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/connections/:id/catalog": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/schedules": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/settings/scheduling": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/settings/timeout": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/settings/dispatch": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/dispatch/context": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/model-switch/config": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/model-switch/cooldowns": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "GET /api/agent/v1/model-switch/events": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/model-switch/test": { client: all("config:read"), run: RUN_ADMIN_REQUIRED },

  // Cross-module read combinations
  "GET /api/agent/v1/tasks/:id/template-migration/preview": { client: all("tasks:read", "config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/tasks/:id/dispatch/context": { client: all("tasks:read", "config:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/tasks/:id/setup-proposal/context": { client: all("tasks:read", "config:read"), run: RUN_ALLOW },
  "GET /api/agent/v1/roles/:id/references": { client: all("tasks:read", "config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/templates/:id/references": { client: all("tasks:read", "config:read"), run: RUN_ADMIN_ONLY },

  // Site configuration writes (G7 cascading delete requires tasks:delete)
  "POST /api/agent/v1/projects": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/projects/:id": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "DELETE /api/agent/v1/projects/:id": { client: all("config:write", "tasks:delete"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/templates": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/templates/seed-defaults": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/templates/:id": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "DELETE /api/agent/v1/templates/:id": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/roles": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "PATCH /api/agent/v1/roles/:id": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "DELETE /api/agent/v1/roles/:id": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/task-types": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/task-types/:id": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/settings/scheduling": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "PATCH /api/agent/v1/settings/timeout": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PATCH /api/agent/v1/settings/dispatch": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "PUT /api/agent/v1/model-switch/config": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "POST /api/agent/v1/model-switch/config/reset-builtins": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },
  "DELETE /api/agent/v1/model-switch/cooldowns": { client: all("config:write"), run: RUN_ADMIN_REQUIRED },

  // Reusable prompt templates
  "GET /api/agent/v1/prompt-templates": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/prompt-templates/:id": { client: all("config:read"), run: RUN_ADMIN_ONLY },
  "GET /api/agent/v1/prompt-templates/:id/references": { client: all("tasks:read", "config:read"), run: RUN_ADMIN_ONLY },
  "POST /api/agent/v1/prompt-templates": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "PATCH /api/agent/v1/prompt-templates/:id": { client: all("config:write"), run: RUN_ADMIN_ONLY },
  "DELETE /api/agent/v1/prompt-templates/:id": { client: all("config:write"), run: RUN_ADMIN_ONLY },

  // Privileged cross-host setup history (G10)
  "POST /api/agent/v1/tasks/:id/setup-proposal/history/sessions": { client: all("tasks:read", "config:read", "setup_history:read"), run: RUN_ALLOW },
  "POST /api/agent/v1/tasks/:id/setup-proposal/history/session": { client: all("tasks:read", "config:read", "setup_history:read"), run: RUN_ALLOW },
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
  get_dispatch_context: all("config:read"),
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
  dispatch_from_session: all("tasks:write", "workflow:write"),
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
  const key = `${method.toUpperCase()} ${matchedPath}`;
  const policy = AGENT_ROUTE_POLICIES[key];
  if (!policy) {
    if (actor.kind === "run") throw httpError(403, "forbidden", "agent.admin_only");
    throw httpError(403, "insufficient_permission", "agent.insufficient_permission", {
      permissions: "admin",
    });
  }
  if (actor.kind === "run") {
    if (policy.run.kind === "deny") throw httpError(403, policy.run.code, policy.run.errorKey);
    return;
  }
  const { client } = policy;
  if (client.kind === "all") requireTokenPermissions(actor, ...client.permissions);
  if (client.kind === "any") requireAnyTokenPermission(actor, ...client.permissions);
}

export function requireClientActor(actor: FolioActor | undefined): DeskAgentActor {
  if (actor?.kind !== "agent") throw httpError(403, "forbidden", "agent.admin_only");
  return actor;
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
