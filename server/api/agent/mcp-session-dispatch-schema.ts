/** Standalone MCP tool schema for `dispatch_from_session` (flat object, no oneOf/anyOf). */
export const DISPATCH_FROM_SESSION_SCHEMA = {
  description:
    "Atomically create a Folio task with the current free Paseo session mounted as delivered Stage 0 ('Task Dispatch') and dispatch it via route_project_template, run_direct, or split (never complete). Client tokens only (tasks:write + workflow:write).",
  inputSchema: {
    type: "object" as const,
    properties: {
      agentId: {
        type: "string",
        description:
          "Paseo agent ID of the current free session (optional when x-folio-source-agent-id header is sent; must match if both are present).",
      },
      connectionId: {
        type: "string",
        description: "Folio host connection ID hosting the current free session (strongly recommended; pass from session context).",
      },
      serverId: {
        type: "string",
        description: "Optional Paseo daemon serverId to verify or disambiguate the host connection.",
      },
      workspaceId: {
        type: "string",
        description: "Optional Paseo workspace ID expected to own the session.",
      },
      idempotencyKey: {
        type: "string",
        description: "Optional caller-generated idempotency key (1 to 120 non-control characters) to safely replay retries.",
      },
      title: {
        type: "string",
        description: "Human-readable task title, 1 to 160 characters.",
      },
      description: {
        type: "string",
        description: "Human-readable task description and goal, 0 to 20000 characters. Do not dump secrets or logs.",
      },
      acceptanceCriteria: {
        type: "string",
        description: "Observable outcome-based acceptance criteria, 0 to 4000 characters.",
      },
      priority: {
        type: "string",
        enum: ["none", "low", "medium", "high", "urgent"],
        description: "Task priority (optional; defaults to none).",
      },
      taskTypeId: {
        type: ["string", "null"],
        description: "Optional task type ID for the created task.",
      },
      nextAction: {
        type: "string",
        description: "Optional concise next action note, 0 to 500 characters.",
      },
      blockedByTaskIds: {
        type: "array",
        items: { type: "string", description: "Prerequisite task ID" },
        description:
          "Optional prerequisite task IDs that block this task (for route_project_template or run_direct; for split, specify on each child task instead).",
      },
      action: {
        type: "string",
        enum: ["route_project_template", "run_direct", "split"],
        description:
          "Dispatch action: route_project_template (non-default engineering project + template), run_direct (1 to 5 lightweight stages), or split (2 to 10 child tasks). complete is intentionally disallowed.",
      },
      reason: {
        type: "string",
        description: "Clear routing rationale recorded in task comments and activity, 1 to 2000 characters.",
      },
      projectId: {
        type: "string",
        description: "Target project ID (required and non-default for route_project_template; optional for run_direct).",
      },
      templateId: {
        type: "string",
        description: "Optional workflow template ID for route_project_template (defaults to target project's defaultTemplateId).",
      },
      stages: {
        type: "array",
        items: { type: "object", description: "Stage definition" },
        description: "1 to 5 stage definitions for run_direct. Never enable any allowAgent* stage flags.",
      },
      worktreeEnabled: {
        type: ["boolean", "null"],
        description: "Optional worktree override for Stage 1+ execution (null inherits target project setting).",
      },
      worktreeBase: {
        type: ["string", "null"],
        description: "Optional base branch override when worktree isolation is enabled.",
      },
      closeParent: {
        type: "boolean",
        description: "For split: whether to close the parent task immediately (defaults to true).",
      },
      tasks: {
        type: "array",
        items: {
          type: "object",
          description: "Child task specification",
          properties: {
            title: { type: "string", description: "Child task title" },
            description: { type: "string", description: "Child task description" },
            acceptanceCriteria: { type: "string", description: "Child task acceptance criteria" },
            priority: { type: "string", enum: ["none", "low", "medium", "high", "urgent"], description: "Child task priority" },
            projectId: { type: "string", description: "Child project ID" },
            templateId: { type: "string", description: "Child template ID" },
            stages: { type: "array", items: { type: "object", description: "Stage definition" }, description: "Child custom stages" },
            worktreeEnabled: { type: ["boolean", "null"], description: "Child worktree override" },
            worktreeBase: { type: ["string", "null"], description: "Child worktree base branch" },
            autoStart: { type: "boolean", description: "Whether to auto-start child task" },
            blockedByTaskIds: { type: "array", items: { type: "string", description: "Prerequisite task ID" }, description: "Prerequisite task IDs blocking this child" },
            blockedBySiblings: {
              type: "array",
              items: { type: "number", description: "Earlier sibling index" },
              description: "Zero-based indices of earlier sibling tasks in this split array that must complete before this child starts.",
            },
          },
        },
        description: "2 to 10 child task specifications for split.",
      },
    },
    required: ["title", "action", "reason"],
  },
};
