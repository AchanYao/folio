import { STAGE_WAIT_EVENT_TYPES } from "@shared/dto/workflow.js";
import { COMMENT_BODY_MAX } from "@shared/comment-semantics.js";
import { COMMENT_ENTITY_REF_KINDS, COMMENT_ITEM_KINDS, COMMENT_KINDS, COMMENT_SCOPES, COMMENT_STATUSES, COMMENT_ITEM_STATUSES, COVERAGE_STATUSES, EVIDENCE_KINDS, EVIDENCE_STATUSES } from "@shared/vocab.js";
import { httpError } from "../../errors.js";
import { ROLE_TOOL_SCHEMAS } from "./mcp-role-schemas.js";
import { PROMPT_TEMPLATE_TOOL_SCHEMAS } from "./mcp-prompt-template-schemas.js";
import { CONFIRM_REMOVAL_IDS_FIELD, RESOURCE_POOL_LIST_FIELD, STAGE_RESOURCE_FIELDS } from "./mcp-resource-schemas.js";
import { INFORMATIONAL_DELIVERY_BRIEF_SCHEMA, REVIEW_BRIEF_TOOL_SCHEMAS } from "./review-brief-schemas.js";
import { ATTACH_SESSION_TOOL, CREATE_TASK_ATTACH_SESSION_FIELD } from "./mcp-attach-schema.js";
import { DISPATCH_FROM_SESSION_SCHEMA } from "./mcp-session-dispatch-schema.js";
import { WORKFLOW_PATCH_OPS_FIELD } from "./mcp-workflow-patch-schema.js";
import { EXPECTED_RUN_ANCHORED_TOOLS, STAGE_CONTEXT_DEFAULT_TASK_ID_TOOLS } from "./stage-task-context.js";

type ToolSchema = {
  type: "object";
  properties: Record<string, JsonField>;
  required?: string[];
};

type JsonField = {
  type: string | string[];
  description: string;
  maxLength?: number;
  enum?: (string | number | null)[];
  items?: JsonField;
  properties?: Record<string, JsonField>;
  required?: string[];
};

const STAGE_ITEM: JsonField = {
  type: "object",
  description: "Workflow stage",
  properties: {
    id: { type: "string", description: "Stage ID. When updating an existing template, pass the original ID to keep this stage in place; omit to add a new stage. Ignored when creating a template." },
    name: { type: "string", description: "Stage name" },
    kind: { type: "string", description: "Stage kind: agent, human_only, or delay" },
    promptTemplate: { type: "string", description: "Stage prompt template" },
    provider: { type: "string", description: "provider/model; you can also use modelCandidates instead" },
    modelCandidates: {
      type: "array",
      description: "Model candidates",
      items: {
        type: "object",
        description: "Candidate model",
        properties: {
          provider: { type: "string", description: "provider/model (required)" },
          modeId: { type: "string", description: "Mode ID (optional)" },
          thinkingOptionId: { type: "string", description: "Thinking level (optional)" },
          fast: { type: "boolean", description: "Candidate Fast override: true to enable, false to disable, omit to inherit the host default" },
        },
        required: ["provider"],
      },
    },
    connectionId: { type: "string", description: "Paseo host connection ID; omit to use the project default" },
    cwd: { type: "string", description: "Working directory; omit to use the project default" },
    isolateWorkspace: { type: "boolean", description: "Whether to isolate the workspace" },
    autoAdvance: { type: "boolean", description: "Whether to advance automatically to the next stage after delivery" },
    defaultRejectPosition: { type: "number", description: "Stage position to send back to when targetStageId is omitted; must be earlier" },
    allowAgentEditTask: { type: "boolean", description: "Allow the stage agent to edit the task text. Defaults to false." },
    allowAgentSpawnTasks: { type: "boolean", description: "Allow the stage agent to create child tasks. Agent stages only; defaults to false." },
    allowAgentEditFutureStages: { type: "boolean", description: "Allow the stage agent to adjust later unstarted stages. Agent stages only; defaults to false." },
    allowAgentSubmitSetupProposal: { type: "boolean", description: "Allow the stage agent to submit a setup proposal. Agent stages only; defaults to false. New workflows inside a setup proposal cannot enable this." },
    allowAgentDispatch: { type: "boolean", description: "Allow the stage agent to dispatch the task in place. Agent stages only; defaults to false." },
    delaySeconds: { type: "number", description: "Relative delay duration in seconds" },
    waitUntil: { type: "string", description: "Absolute wait timestamp in ISO-8601 format" },
    waitUntilTime: { type: "string", description: "Daily target time in HH:mm format" },
    waitTimezone: { type: "string", description: "IANA timezone. Defaults to Asia/Shanghai." },
    timeoutSeconds: { type: ["number", "null"], description: "Agent stage timeout escalation threshold in integer seconds (60 to 2592000). Omit or pass null to disable." },
    timeoutEscalation: { type: ["string", "null"], description: "Timeout escalation mode: inbox or inbox_and_notify. Defaults to inbox when a threshold is set; null clears it." },
    ...STAGE_RESOURCE_FIELDS,
    roleId: { type: ["string", "null"], description: "Optional global role ID bound to this agent stage. Omit, blank, or pass null to unbind. Disallowed on non-agent stages." },
    sharedPromptId: { type: ["string", "null"], description: "Optional shared prompt template ID. Admin and agent stages only. Pass null or blank to unbind." },
  },
};

const TASK_CARD_FIELD = "Write for human readers in plain language covering background, goal, scope, and visible acceptance outcomes. Put code paths, line numbers, internal IDs, raw logs, and test fixture details in add_comment.";
const TASK_CARD_TOOL = "Keep task descriptions and acceptance criteria readable for humans in plain language covering background, goal, scope, and visible acceptance outcomes. Put code references, log evidence, technical designs, and implementation details in add_comment.";
const COMMENT_DETAIL = "Use this for code references, log evidence, technical designs, and implementation details.";

const TOOL_SCHEMAS: Record<string, { description: string; inputSchema: ToolSchema; optionalTaskId?: boolean }> = {
  get_task_context: schema("Read task context. Omit mode for the bounded default view (up to 48 KiB) with omission and pagination metadata. mode=stage omits already-dispatched stage instructions and unchanged task text available in the same session. Use mode=stage, includeOmitted=true and the same runId to re-read omitted instructions. mode=full shows current stage configuration, not the dispatched instructions, with history limited to the latest 20 entries and 200 UTF-16 code units per preview. Stage tokens may omit taskId.", {
    taskId: field("string", "Task ID"),
    mode: { type: "string", enum: ["stage", "full"], description: "Omit for the bounded default view; stage for compact first read; full for the unshrunk view" },
    runId: field("string", "Run ID for first-read context. Defaults to the current run; stage tokens may only specify their own run"),
    includeOmitted: field("boolean", "When mode=stage, explicitly re-read fields omitted because they were already dispatched or are available in the same session. Defaults to false."),
  }),
  get_setup_context: schema("Read hosts, existing projects, existing workflow templates, and the current setup proposal. Excludes passwords, pairing keys, and credential URLs. Stage tokens may use this only when submission permission is enabled and may omit taskId.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
  }),
  submit_setup_proposal: schema("Submit a setup proposal draft for human confirmation in the web UI. Does not immediately create projects or workflow templates. Preset setup tasks only submit templates and must not submit a non-empty projects array (projects may be omitted). templateKey and existingTemplateId are mutually exclusive (validated at runtime). Stage tokens may use this only when submission permission is enabled.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
    summary: field("string", "Proposal summary, 0 to 2000 characters"),
    templates: field("array", "Proposed new workflows, 0 to 30 items. Combined with projects, must contain at least 1 item.", { items: field("object", "Workflow item") }),
    projects: field("array", "Proposed imported projects, 0 to 50 items (optional). Preset setup tasks must omit this or pass an empty array. Combined with templates, must contain at least 1 item.", { items: field("object", "Project item") }),
  }),
  get_task_comments: schema("Read one comment's full redacted text by ID, or paginate comment previews with optional filters. To read a directly linked task, pass its ID as linkedTaskId and keep taskId set to the source task. Stage tokens may omit taskId.", {
    taskId: field("string", "Source task ID; do not replace it with the linked task ID"),
    linkedTaskId: field("string", "Optional directly linked target task ID. Omit to read the source task's comments."),
    commentId: field("string", "Comment ID. When provided, returns that comment's full redacted text."),
    limit: field("number", "Number of comments to return, 1 to 100. Defaults to 20."),
    beforeId: field("string", "Return only comments older than this ID. With linkedTaskId, omit for the first page and use only this list's nextBeforeId for subsequent pages, not a context preview ID."),
    full: field("boolean", "Return full comment bodies in source-task list results. Defaults to false. Linked lists allow previews only."),
    kind: { type: "string", enum: [...COMMENT_KINDS], description: "Filter by comment kind" },
    status: { type: "string", enum: [...COMMENT_STATUSES], description: "Filter by comment lifecycle status" },
    scope: { type: "string", enum: [...COMMENT_SCOPES], description: "Filter by comment scope: task or stage" },
    onlyOpen: field("boolean", "Return only open comments or comments that still contain open items"),
  }),
  get_stage_runs: schema("Read the full text of a stage run by ID, or paginate older runs. Stage tokens may omit taskId.", {
    taskId: field("string", "Task ID"),
    runId: field("string", "Stage run ID. When provided, returns the full record for that run."),
    limit: field("number", "Number of runs to return, 1 to 100. Defaults to 20."),
    beforeId: field("string", "Return only runs older than this run ID"),
    full: field("boolean", "Return full run records in list results. Defaults to false."),
  }),
  get_linked_task: schema("Read a directly linked task. Omit mode for the 48 KiB default view. Both modes show up to 20 selected comment previews and 20 recent run previews; text is capped at 200 UTF-16 code units before the ellipsis and marked truncated. Use get_task_comments with the same source taskId and linkedTaskId plus commentId to read one full redacted comment, or start its independent preview list without beforeId to search history.", {
    taskId: field("string", "Source task ID"), linkedTaskId: field("string", "Directly linked target task ID"),
    mode: { type: "string", enum: ["full"], description: "full removes the overall size cap, but comments and runs remain previews" },
  }, ["linkedTaskId"]),
  add_comment: schema(`Append a comment to a task. ${COMMENT_DETAIL}`, {
    taskId: field("string", "Task ID"),
    body: { type: "string", maxLength: COMMENT_BODY_MAX, description: `Comment body (1 to ${COMMENT_BODY_MAX} UTF-16 code units after trimming leading and trailing whitespace). ${COMMENT_DETAIL}` },
    summary: field("string", "One-sentence summary (up to 200 characters) stating the conclusion, trade-off, or risk plainly without repeating the heading. Derived from the first paragraph when omitted."),
    kind: { type: "string", enum: [...COMMENT_KINDS], description: "Select the kind matching the comment's meaning. Defaults to note. Omit parent status for non-actionable kinds (decision/note/review/handoff); use items to track individual action points." },
    status: { type: ["string", "null"], description: "Comment-level status (validated against kind at runtime): question/change_request default to open and allow only open/addressed (not null/superseded); decision defaults to null (active, not counted as open) and allows only null/superseded (not open/addressed); note/review/handoff default to null and allow only null (not open/addressed/superseded). Omit this field for non-actionable comments." },
    scope: { type: "string", enum: [...COMMENT_SCOPES], description: "Comment scope. Defaults to task; when a stage run passes stage, it binds to the current stage by default." },
    scopeStageId: field("string", "Scoped stage ID; must belong to this task"),
    stageRunId: field(["string", "null"], "Optional stage run ID belonging to this task for admin tokens; pass null to explicitly leave the comment unattributed. Stage tokens must omit it or match their own run."),
    sourceTaskId: field("string", "Optional caller task ID from the current stage environment, paired with sourceStageRunId (equivalent to the x-folio-task-id header)."),
    sourceStageRunId: field("string", "Optional caller stage run ID from the current stage environment, paired with sourceTaskId (equivalent to the x-folio-stage-run-id header)."),
    parentCommentId: field("string", "Parent comment ID being followed up"),
    targetItemId: field("string", "Parent comment item ID being followed up; requires parentCommentId"),
    items: field("array", "Structured checklist items inside the comment for tracking individual points on non-actionable comments (parent status may be omitted). Up to 30 items.", { items: { type: "object", description: "Comment item", properties: {
      text: field("string", "Item text"),
      kind: { type: "string", enum: [...COMMENT_ITEM_KINDS], description: "Item kind. Defaults to note." },
      status: { type: "string", enum: [...COMMENT_ITEM_STATUSES], description: "Item status. Defaults to open." },
    }, required: ["text"] } }),
    resolves: field("array", "Resolve target comments or items in the same transaction. Up to 50 entries.", { items: { type: "object", description: "Resolution target", properties: {
      commentId: field("string", "Target comment ID"),
      itemId: field("string", "Optional target item ID"),
    }, required: ["commentId"] } }),
    supersedesCommentId: field("string", "Mark a previous decision comment as superseded in the same transaction"),
    idempotencyKey: field("string", "Per-task idempotency key, 1 to 120 characters; replays return the saved comment"),
    attachmentIds: field("array", "Attachment IDs belonging to this task. Up to 20 IDs.", {
      items: field("string", "Attachment ID on this task"),
    }),
    artifactIds: field("array", "Artifact IDs belonging to this task. Up to 20 IDs.", {
      items: field("string", "Artifact ID on this task"),
    }),
    imageAnnotations: field("array", "Normalized rectangular annotations on previewable image attachments belonging to this task. Up to 20 entries.", {
      items: {
        type: "object",
        description: "Image region annotation",
        properties: {
          attachmentId: field("string", "Previewable image attachment ID on this task"),
          x: field("number", "Normalized left offset in [0, 1)"),
          y: field("number", "Normalized top offset in [0, 1)"),
          width: field("number", "Normalized width in [0.005, 1]"),
          height: field("number", "Normalized height in [0.005, 1]"),
          note: field("string", "Annotation note, 1 to 500 characters"),
        },
        required: ["attachmentId", "x", "y", "width", "height", "note"],
      },
    }),
    refs: field("array", "Cross-entity references belonging to this task. Up to 20 entries.", {
      items: {
        type: "object",
        description: "Task entity reference",
        properties: {
          kind: { type: "string", enum: [...COMMENT_ENTITY_REF_KINDS], description: "Referenced entity kind: criterion, stage_run, artifact, or attachment" },
          id: field("string", "Entity ID (or acceptance criterion itemKey)"),
          index: field("number", "1-based acceptance criterion index when kind is criterion"),
        },
        required: ["kind"],
      },
    }),
  }, ["body"]),
  update_comment_status: schema("Resolve, reopen, or update the status of comments and their items. Stage tokens may only change status and cannot edit bodies or delete comments.", {
    taskId: field("string", "Task ID. Optional for stage tokens."),
    commentId: field("string", "Comment ID"),
    status: { type: ["string", "null"], description: "Comment-level status (validated against the original comment kind at runtime): question/change_request allow only open/addressed (not null/superseded); decision allows only null (active) or superseded (not open; legacy open/addressed may only be cleared); note/review/handoff allow only null (not open/superseded; legacy open/addressed may only be cleared)." },
    itemUpdates: field("array", "Status updates for items inside the comment. Up to 30 items.", { items: { type: "object", description: "Item update", properties: {
      itemId: field("string", "Item ID"),
      status: { type: "string", enum: [...COMMENT_ITEM_STATUSES], description: "open or addressed" },
    }, required: ["itemId", "status"] } }),
    resolvedByCommentId: field("string", "Same-task comment ID recorded as the resolution source"),
    supersededByCommentId: field("string", "Newer same-task comment ID that supersedes this comment"),
  }, ["commentId"]),
  add_artifact: schema("Add an external artifact link to a task.", { taskId: field("string", "Task ID"), label: field("string", "Label"), href: field("string", "http(s) URL or local path") }, ["label", "href"]),
  add_evidence: schema("Append structured acceptance evidence. Stage tokens automatically bind to their own run; this tool does not check off acceptance criteria.", {
    taskId: field("string", "Task ID. Optional for stage tokens."),
    stageRunId: field(["string", "null"], "Optional stage run ID belonging to this task for admin tokens; pass null to explicitly leave the evidence unattributed. Stage tokens must omit it or match their own run."),
    sourceTaskId: field("string", "Optional caller task ID from the current stage environment, paired with sourceStageRunId (equivalent to the x-folio-task-id header)."),
    sourceStageRunId: field("string", "Optional caller stage run ID from the current stage environment, paired with sourceTaskId (equivalent to the x-folio-stage-run-id header)."),
    kind: { type: "string", enum: [...EVIDENCE_KINDS], description: "Evidence kind" },
    title: field("string", "Title, 1 to 160 characters"),
    status: { type: "string", enum: [...EVIDENCE_STATUSES], description: "Evidence status. Defaults to info." },
    summary: field("string", "Summary, up to 4000 characters"),
    command: field("string", "Verification command actually executed, up to 500 characters"),
    commitSha: field("string", "Commit SHA or ref, up to 80 characters"),
    filesChanged: { type: "array", items: field("string", "Changed file path, up to 300 characters"), description: "Up to 50 paths" },
    criteriaRefs: { type: "array", description: "Up to 30 entries referencing acceptance criteria by index or itemKey", items: {
      type: "object", description: "Acceptance criterion coverage reference", required: ["status"], properties: {
        index: field("number", "1-based acceptance criterion index"), itemKey: field("string", "Stable acceptance criterion key"),
        status: { type: "string", enum: [...COVERAGE_STATUSES], description: "Coverage status" },
        note: field("string", "Additional note, up to 400 characters"),
      },
    } },
    artifactIds: { type: "array", items: field("string", "Artifact ID on this task"), description: "Up to 20 IDs" },
    attachmentIds: { type: "array", items: field("string", "Attachment ID on this task"), description: "Up to 20 IDs" },
  }, ["kind", "title"]),
  ...REVIEW_BRIEF_TOOL_SCHEMAS,
  deliver_stage: schema("Declare this stage delivered. The workflow engine completes the task when the final stage allows automatic completion; human_only stages are not marked done unless the token is authorized.", { taskId: field("string", "Task ID"), stageRunId: field("string", "Stage run ID"), summary: field("string", "Delivery summary"), nextAction: field("string", "Next action guidance, up to 500 characters; clears the field when omitted"), brief: INFORMATIONAL_DELIVERY_BRIEF_SCHEMA }),
  wait_for_task_events: schema("Pause the current agent stage until all listed task events occur (ALL/AND semantics). Does not mark the stage delivered and does not stop Paseo remotely. Use task.terminal to wait for either task completion or closure; do not pass both task.done and task.closed for the same target task.", {
    taskId: field("string", "Task ID. Optional for stage tokens."),
    expectedRunId: field("string", "Current run ID. Required for human and admin tokens."),
    reason: field("string", "Wait reason, up to 2000 characters"),
    conditions: field("array", "1 to 20 wait conditions; all must be satisfied (AND) to resume this stage", {
      items: {
        type: "object",
        description: "Wait condition",
        properties: {
          targetTaskId: { type: "string", description: "Target task ID" },
          targetStageId: { type: "string", description: "Target stage ID. Required for stage.delivered and stage.entered; optional for stage.rejected; forbidden for task-level events (task.done, task.closed, task.terminal)." },
          eventType: { type: "string", enum: [...STAGE_WAIT_EVENT_TYPES], description: "Event matcher: stage.delivered, stage.entered, stage.rejected, task.done, task.closed, or task.terminal (wakes on either done or closed). Do not combine task.done and task.closed on the same targetTaskId." },
        },
        required: ["targetTaskId", "eventType"],
      },
    }),
  }, ["conditions"]),
  spawn_child_tasks: schema("Create one atomic batch of child tasks in the current project. Returns only { taskIds } in input order after local acceptance, without waiting for remote startup. If the result is unknown, check the parent task's comments for this run and its child links before retrying. Stage tokens may use this only when enabled on the stage.", {
    taskId: field("string", "Parent task ID. Optional for stage tokens."),
    autoStart: field("boolean", "Defaults to true: record a start or wait for each child; remote work may not have started. False creates children without starting them."),
    tasks: field("array", "1 to 20 child tasks", {
      items: {
        type: "object",
        description: "Child task",
        properties: {
          title: { type: "string", description: "Title" },
          description: { type: "string", description: "Description" },
          templateId: { type: "string", description: "Workflow template ID; omit to use the project default" },
          waitForCompletion: { type: "boolean", description: "Default true: the parent cannot advance after delivery until this child is done. A closed child does not count. Cannot be true on the parent's final stage." },
          projectId: { type: "string", description: "Must match the parent task's project, or omit" },
        },
        required: ["title"],
      },
    }),
  }, ["tasks"]),
  list_task_events: schema("Read task events incrementally by sequence number. Admin only.", {
    taskId: field("string", "Filter to this task ID (optional)"),
    types: field("string", "Comma-separated event types (optional)"),
    afterSeq: field("number", "Return only events with sequence numbers greater than this value. Defaults to 0."),
    limit: field("number", "Number of events to return, 1 to 200. Defaults to 50."),
  }, undefined, { optionalTaskId: true }),
  cancel_stage_wait: schema("Cancel a stage wait and resume the current stage. Admin only.", {
    taskId: field("string", "Task ID"),
    expectedRunId: field(["string", "null"], "Current run ID; pass null while waiting"),
  }, ["taskId", "expectedRunId"]),
  get_inbox: schema("Read the inbox. Admin only.", {}),
  list_projects: schema("List projects. Defaults to active projects only unless includeArchived is true. Admin only.", {
    includeArchived: field("boolean", "Include archived projects in the list. Defaults to false."),
  }),
  get_project_metrics: schema("Read read-only project quality and delivery metrics for a time window, including throughput, cycle time, flow efficiency, first-pass yield, stage rejections, telemetry coverage, and model switches. Admin only.", {
    days: field("number", "Time window in days: 7, 30, or 90. Defaults to 30."),
    projectId: field("string", "Optional project ID (including an archived project) to inspect a single project; omit for portfolio metrics."),
    includeArchived: field("boolean", "Include archived projects in portfolio metrics when projectId is omitted. Defaults to false."),
  }),
  list_task_types: schema("List global single-select task types, including disabled items and task counts. Admin only.", {}),
  create_task_type: schema("Create a global task type (maximum 50 total types). Admin only.", {
    name: field("string", "Task type display name, 1 to 32 characters after whitespace normalization"),
  }, ["name"]),
  update_task_type: schema("Rename, disable, or restore a global task type without hard deleting. Provide at least name or enabled. Admin only.", {
    taskTypeId: field("string", "Task type ID"),
    name: field("string", "New display name, 1 to 32 characters after whitespace normalization"),
    enabled: field("boolean", "true to enable/restore, false to disable (existing tasks keep the disabled type until changed or cleared)"),
  }, ["taskTypeId"]),
  get_scheduling_settings: schema("Read global scheduling policy, resource pools, and live pool usage. Admin only.", {}),
  update_scheduling_settings: schema("Update global scheduling policy and resource pools. Admin only. version must match the current version; stale versions return 409.", {
    schedulingPolicy: { type: "string", enum: ["continue_current", "earlier_first"], description: "continue_current prioritizes resuming active tasks within the same wait batch; earlier_first prioritizes tasks submitted earlier." },
    version: field("number", "Current version, non-negative integer"),
    resourcePools: RESOURCE_POOL_LIST_FIELD,
    confirmRemovalIds: CONFIRM_REMOVAL_IDS_FIELD,
  }, ["schedulingPolicy", "version"]),
  get_timeout_settings: schema("Read site-wide stage timeout fallback settings. Admin only.", {}),
  update_timeout_settings: schema("Update site-wide stage timeout fallback settings. Admin only. version must match the current version; stale versions return 409. Retired triageEnabled and triagePromptTemplate fields are rejected with 400.", {
    defaultTimeoutSeconds: field(["number", "null"], "Global default timeout in seconds for agent stages without an explicit threshold (integer 60 to 2592000), or null to disable fallback."),
    version: field("number", "Current version, non-negative integer"),
  }, ["defaultTimeoutSeconds", "version"]),
  create_project: schema("Create a project. Admin only. Non-default projects can configure a default host, working directory, and default model to run a single stage without a workflow template.", {
    name: field("string", "Project name"),
    summary: field("string", "Summary"),
    defaultTemplateId: field("string", "Default workflow template ID"),
    defaultConnectionId: field("string", "Default host connection ID"),
    defaultCwd: field("string", "Default working directory"),
    defaultModelCandidates: field("array", "Project default model candidates, 0 to 16 items. Empty when omitted on create.", {
      items: {
        type: "object",
        description: "Candidate model",
        properties: {
          provider: { type: "string", description: "provider/model" },
          modeId: { type: "string", description: "Mode ID (optional)" },
          thinkingOptionId: { type: "string", description: "Thinking level (optional)" },
        },
        required: ["provider"],
      },
    }),
    defaultPromptTemplate: field(["string", "null"], "Optional project default execution prompt, 0 to 20000 characters; omit or pass null for empty. No extra default prompt is injected when blank."),
    worktreeBase: field(["string", "null"], "Worktree base ref. Omit, pass an empty string, or pass null for none. Stored verbatim without verifying whether the ref exists."),
    worktreeEnabled: field("boolean", "Enable worktree isolation by default. Defaults to true. Disabling does not clear a saved base ref."),
  }, ["name"]),
  update_project: schema("Update a project. Admin only. Provide id or projectId (validated at runtime). version must match the current project version; stale versions return 409.", {
    id: field("string", "Project ID"),
    projectId: field("string", "Project ID (alias for id)"),
    version: field("number", "Current project version, non-negative integer. Stale versions return 409."),
    name: field("string", "Project name"),
    summary: field("string", "Summary"),
    defaultTemplateId: field("string", "Default workflow template ID; empty string clears it"),
    defaultConnectionId: field("string", "Default host connection ID; empty string clears it"),
    defaultCwd: field("string", "Default working directory"),
    defaultModelCandidates: field("array", "Project default model candidates, 0 to 16 items. Omit to keep; pass an empty array to clear.", {
      items: {
        type: "object",
        description: "Candidate model",
        properties: {
          provider: { type: "string", description: "provider/model" },
          modeId: { type: "string", description: "Mode ID (optional)" },
          thinkingOptionId: { type: "string", description: "Thinking level (optional)" },
        },
        required: ["provider"],
      },
    }),
    defaultPromptTemplate: field(["string", "null"], "Project default execution prompt, 0 to 20000 characters. Omit to keep; empty string or null clears it."),
    worktreeBase: field(["string", "null"], "Worktree base ref. Omit to keep; empty string or null clears it. Stored verbatim without verifying whether the ref exists."),
    worktreeEnabled: field("boolean", "Enable worktree isolation by default. Omit to keep. Disabling does not clear a saved base ref."),
    archived: field("boolean", "Archive (true) or restore (false) a non-default project. Omit to keep unchanged. The default project cannot be archived."),
  }, ["version"]),
  list_templates: schema("List workflow templates. Admin only.", {
    templateId: field("string", "Filter to a single template ID (optional). Returns an empty list when not found."),
    summary: field("boolean", "Return compact template and stage summaries without long prompt text by default. Defaults to false."),
    includePrompts: field("boolean", "Include full rejectLimitPrompt and stage promptTemplate text. Defaults to true when summary is false and false when summary is true."),
  }),
  create_template: schema("Create a workflow template. Admin only. Returns a non-blocking promptCheck with duplicate-paragraph and long-stage reminders.", {
    name: field("string", "Template name"),
    description: field("string", "Description"),
    maxRejects: field("number", "Shared task send-back warning threshold, integer 1 to 20. Defaults to 3; hard limit is twice this value."),
    rejectLimitPrompt: field(["string", "null"], "Guidance shown when send-backs reach the limit, up to 4000 characters after trimming. Blank or null uses the built-in English guidance."),
    catalogConnectionId: field("string", "Host connection ID used by the template editor to fetch the model catalog. Does not affect runtime connections; null is rejected."),
    stages: field("array", "Stage list", { items: STAGE_ITEM }),
    archiveAgentOnStageDeliver: field("boolean", "Archive the agent after stage delivery. Defaults to false."),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "Archive the dedicated workspace when the workflow completes or the task is closed. Defaults to false. When both archive options are enabled, normal completion waits for the final stage agent archive to confirm first."),
    reuseStageAgent: field("boolean", "Prefer reusing the same stage agent. Defaults to true."),
  }, ["name", "stages"]),
  update_template: schema("Update a workflow template. Admin only. Provide id or templateId (validated at runtime). version must match the current template version; stale versions return 409. When migrateTasks is omitted or true, open tasks still bound to this template are migrated after saving; pass false to update only the template for future tasks. Returns a non-blocking promptCheck with duplicate-paragraph and long-stage reminders.", {
    id: field("string", "Template ID"),
    templateId: field("string", "Template ID (alias for id)"),
    version: field("number", "Current template version, non-negative integer. Stale versions return 409."),
    name: field("string", "Template name"),
    description: field("string", "Description"),
    maxRejects: field("number", "Shared task send-back warning threshold, integer 1 to 20. Hard limit is twice this value. When migrateTasks is false, applies only to new tasks; otherwise applied to bound tasks during migration."),
    rejectLimitPrompt: field(["string", "null"], "Guidance shown when send-backs reach the limit, up to 4000 characters after trimming. Omit to keep; blank or null restores the built-in English guidance. When migrateTasks is false, applies only to new tasks; otherwise applied to bound tasks during migration."),
    catalogConnectionId: field("string", "Host connection ID used by the template editor to fetch the model catalog. Does not affect runtime connections; null is rejected."),
    stages: field("array", "Stage list", { items: STAGE_ITEM }),
    archiveAgentOnStageDeliver: field("boolean", "Archive the agent after stage delivery. Omit to keep."),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "Archive the dedicated workspace when the workflow completes or the task is closed. Omit to keep. When both archive options are enabled, normal completion waits for the final stage agent archive to confirm first."),
    reuseStageAgent: field("boolean", "Prefer reusing the same stage agent. Omit to keep."),
    migrateTasks: field("boolean", "Migrate open tasks still bound to this template after saving. Defaults to true."),
  }, ["version"]),
  delete_template: schema("Delete a workflow template. Admin only. Provide id or templateId (validated at runtime).", {
    id: field("string", "Template ID"),
    templateId: field("string", "Template ID (alias for id)"),
  }),
  list_tasks: schema("List tasks matching optional filters. Admin only.", {
    projectId: field("string", "Project ID"),
    status: field("string", "Task status"),
    q: field("string", "Search query (matches task ID, title, description, next action, and project name)"),
    priority: field("string", "Priority filter: urgent, high, medium, low, or none. Omit or pass an empty string for all."),
    taskTypeId: field("string", "Task type filter: a task type ID (disabled types allowed), 'none' for unset tasks, or omit/empty for all."),
    summary: field("boolean", "Return compact task metadata without description, acceptance criteria, or policy text. Search query q still matches descriptions. Defaults to false."),
    activeOnly: field("boolean", "Exclude tasks whose status is done or closed. Defaults to false."),
    limit: field("number", "Maximum number of tasks to return, integer 1 to 200. When provided, response includes total and hasMore."),
  }),
  create_task: schema(`Create a task. Admin only. The workflow snapshot is bound when the task starts. ${TASK_CARD_TOOL}`, {
    projectId: field("string", "Project ID. Omit, pass null, or pass blank to place in the default project (initial name: folio-task). Explicit unknown IDs are rejected."),
    title: field("string", "Title"),
    description: field("string", `Description, 0 to 20000 characters. ${TASK_CARD_FIELD}`),
    ownerName: field("string", "Owner name"),
    templateId: field(["string", "null"], "Intended template ID. Omit or leave blank to follow the project default on start."),
    acceptanceCriteria: field("string", `Acceptance criteria, 0 to 4000 characters. ${TASK_CARD_FIELD}`),
    nextAction: field("string", "Next action, 0 to 500 characters"),
    autoStart: field("boolean", "When true, attempt to start immediately: uses the explicit or project default template for multi-stage execution; routes into task dispatch when auto-dispatch is enabled on the default project; runs a single stage directly when the project has a valid default host and working directory (auto-selecting a model if none is configured); otherwise started is false."),
    stages: field("array", "Custom stages on start. Mutually exclusive with non-empty templateId and stagePatches. Effective only when autoStart is true.", { items: STAGE_ITEM }),
    stagePatches: field("array", "Patches keyed by template stage ID on start. Mutually exclusive with stages; an empty array has no effect.", { items: field("object", "Workflow patch") }),
    reason: field("string", "Customization reason, 1 to 4000 characters (optional)"),
    maxRejects: field("number", "Send-back warning threshold (only when starting with custom stages)"),
    rejectLimitPrompt: field("string", "Send-back limit guidance prompt (only when starting with custom stages)"),
    archiveAgentOnStageDeliver: field("boolean", "Archive agent on stage delivery (only when starting with custom stages)"),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "Archive workspace on workflow completion (only when starting with custom stages)"),
    reuseStageAgent: field("boolean", "Reuse stage agent (only when starting with custom stages)"),
    worktreeEnabled: field(["boolean", "null"], "Task worktree toggle. Omit or pass null to follow the project; true forces enabled; false forces disabled. Locked once started."),
    worktreeBase: field(["string", "null"], "Task worktree base ref. Omit or pass null to follow the project's current base; 1 to 200 characters stored verbatim without verifying the ref."),
    priority: field("string", "Priority: urgent, high, medium, low, or none. Defaults to none."),
    taskTypeId: field(["string", "null"], "Optional enabled task type ID. Omit, null, or empty string for unset."),
    attachSession: CREATE_TASK_ATTACH_SESSION_FIELD,
  }, ["title"]),
  update_task: schema(`Update a task. Admin only. ${TASK_CARD_TOOL}`, {
    taskId: field("string", "Task ID"),
    templateId: field(["string", "null"], "Editable only on unbound tasks before start. Leave blank to follow the project default on start."),
    title: field("string", "Title"),
    description: field("string", `Description, 0 to 20000 characters. ${TASK_CARD_FIELD}`),
    projectId: field("string", "Project ID. Moving a task with bound workflow stages across projects is rejected by default; pass keepBoundWorkflow: true to move ownership while preserving bound stages and execution environment."),
    keepBoundWorkflow: field("boolean", "Used only when moving a task with bound workflow stages to another project. When true, only project ownership and concurrency accounting move; bound stages, host, working directory, and worktree stay unchanged."),
    status: field("string", "Task status"),
    ownerName: field("string", "Owner name"),
    reviewerName: field("string", "Reviewer name"),
    nextAction: field("string", "Next action"),
    acceptanceCriteria: field("string", `Acceptance criteria, 0 to 4000 characters. ${TASK_CARD_FIELD}`),
    worktreeEnabled: field(["boolean", "null"], "Editable only before binding and start. null follows the project."),
    worktreeBase: field(["string", "null"], "Editable only before binding and start. Empty string or null follows the project's current base."),
    priority: field("string", "Priority: urgent, high, medium, low, or none"),
    taskTypeId: field(["string", "null"], "Optional task type ID. Omit to keep unchanged (preserves disabled types); null or empty string clears; switching requires an enabled type."),
  }, ["taskId"]),
  start_workflow: schema("Bind and start a task workflow. Admin only. Pass custom stages, or templateId plus stagePatches; without a template, runs a single stage using the project's default environment, or routes to task dispatch when auto-dispatch is enabled on the default project.", {
    taskId: field("string", "Task ID"),
    templateId: field("string", "Overrides the unbound task's template preference and project default"),
    stages: field("array", "Custom stages. Mutually exclusive with non-empty templateId and stagePatches.", { items: STAGE_ITEM }),
    stagePatches: field("array", "Patches keyed by template stage ID. Mutually exclusive with stages; an empty array has no effect.", { items: field("object", "Workflow patch") }),
    reason: field("string", "Customization reason, 1 to 4000 characters (optional)"),
    maxRejects: field("number", "Only allowed with custom stages"),
    rejectLimitPrompt: field("string", "Only allowed with custom stages"),
    archiveAgentOnStageDeliver: field("boolean", "Only allowed with custom stages"),
    archiveWorkspaceOnWorkflowComplete: field("boolean", "Only allowed with custom stages"),
    reuseStageAgent: field("boolean", "Only allowed with custom stages"),
    worktreeEnabled: field(["boolean", "null"], "Override worktree toggle on start. Omit to keep the task preference or project default; null clears the override and locks the project setting."),
    worktreeBase: field(["string", "null"], "Override worktree base ref on start. Omit to keep the current value; empty string or null resets to following the project base."),
  }, ["taskId"]),
  attach_session: ATTACH_SESSION_TOOL,
  patch_task_workflow: schema("Patch the workflow of an active task with a bound snapshot. Clients need workflow:write; changing protected human gates, final acceptance or resources can also require workflow:approve_human, tasks:accept or config:write, respectively. Stage tokens need allowAgentEditFutureStages on their current run and can only patch later unstarted stages of their own task; no policy changes, shared prompt binding changes, effective resource changes, removal of human_only stages or propagation of future-edit, setup or dispatch permission. Pending review blocks patches to the current stage and policy. A successful patch detaches template sync without changing running sessions.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
    ops: WORKFLOW_PATCH_OPS_FIELD,
    reason: field("string", "Reason, 1 to 4000 characters after trimming"),
    expectedStageId: field(["string", "null"], "Current stage ID. Pass null when there is no current stage; cannot be omitted."),
    expectedRunId: field(["string", "null"], "Current run ID. Pass null when there is no active run; cannot be omitted."),
  }, ["ops", "reason", "expectedStageId", "expectedRunId"]),
  close_task: schema("Close a task that will not be done, keeping history without marking it completed. When workspace auto-archiving is enabled, eligible dedicated workspaces are archived asynchronously under the same rules as completion (which may also archive associated agents and terminals); see task activity for results. Admin only.", {
    taskId: field("string", "Task ID"),
    reason: field("string", "Close reason, 1 to 4000 characters after trimming"),
    expectedRunId: field(["string", "null"], "Required for tasks with a workflow: pass the current run ID, or null when no run is active"),
  }, ["taskId", "reason"]),
  approve_stage: schema("Approve the current stage. human_only stages require token authorization.", {
    taskId: field("string", "Task ID"),
    stageId: field("string", "Stage ID"),
    summary: field("string", "Approval summary"),
    nextAction: field("string", "Next action guidance, up to 500 characters; clears the field when omitted"),
    expectedRunId: field(["string", "null"], "Current run ID. Pass null when there is no active run; cannot be omitted."),
  }, ["taskId", "stageId", "expectedRunId"]),
  reject_stage: schema("Send a stage back. Admin only.", {
    taskId: field("string", "Task ID"),
    stageId: field("string", "Current stage ID"),
    targetStageId: field("string", "Target stage ID to send back to"),
    reason: field("string", "Send-back reason"),
    nextAction: field("string", "Next action guidance, up to 500 characters; clears the field when omitted"),
    expectedRunId: field(["string", "null"], "Current run ID. Pass null when there is no active run; cannot be omitted."),
  }, ["stageId", "reason", "expectedRunId"]),
  reset_reject_count: schema("Reset a task's automatic send-back counter without resuming a parked workflow. Admin only.", {
    taskId: field("string", "Task ID"),
    reason: field("string", "Reset reason (optional)"),
  }, ["taskId"]),
  link_tasks: schema("Link two tasks. Admin only.", {
    taskId: field("string", "Source task ID"),
    targetTaskId: field("string", "Target task ID"),
    relation: field("string", "Relation: relates_to, blocks, or parent_of"),
    unlockStageId: field("string", "Unlock stage ID"),
  }, ["taskId", "targetTaskId", "relation"]),
  unlink_tasks: schema("Delete one task link without deleting either task. Deleting a blocker may let the downstream task proceed. Requires a client token with tasks:write.", {
    taskId: field("string", "ID of either task on the link; always pass it explicitly"),
    linkId: field("string", "Link ID from get_task_context links[].id, not the other task's ID"),
  }, ["taskId", "linkId"]),
  list_connections: schema("List Paseo host connections without passwords. Admin only.", {
    connectionId: field("string", "Filter to a single host connection ID (optional). Returns an empty list when not found."),
    summary: field("boolean", "Return compact host and agent summaries with agentCounts, omitting URLs, systemPrompt, and retry details. Defaults to false."),
    includeAgents: field("boolean", "Include the agents list for each host. When false, agents is omitted and agentCounts is included. Defaults to true."),
    includeClosedAgents: field("boolean", "Include closed agents in each host's agents list. Defaults to true when summary is false and false when summary is true; ignored when includeAgents is false."),
  }),
  list_schedules: schema("List sanitized Paseo schedules across hosts (read-only). Admin only. Does not create, edit, pause, resume, delete, or trigger schedules.", {
    connectionId: field("string", "Filter to a single host connection ID (optional)"),
    summary: field("boolean", "Return compact schedule metadata without long prompt text by default. Defaults to false."),
    includePrompts: field("boolean", "Include full prompt and new-agent systemPrompt text. Defaults to true when summary is false and false when summary is true."),
  }),
  ingest_external_event: schema("Ingest a normalized external event. Admin only.", {
    sourceId: field("string", "Event source ID"),
    sourceType: field("string", "Source type"),
    externalKey: field("string", "External key"),
    deliveryId: field("string", "Delivery ID"),
    eventType: field("string", "Event type"),
    title: field("string", "Title"),
    body: field("string", "Body"),
    author: field("string", "Author"),
    projectId: field("string", "Project ID"),
    templateId: field("string", "Template ID"),
    autoStart: field("boolean", "Whether to start automatically"),
    priority: field("string", "Priority"),
  }, ["externalKey", "eventType", "title"]),
  list_external_events: schema("List recent external events. Admin only.", {
    sourceId: field("string", "Event source ID"),
    status: field("string", "Status filter"),
    limit: field("number", "Maximum number of events"),
  }),
  preview_task_template_migration: schema("Preview unified workflow patch migration, stage diffs, and skip reasons (read-only). Admin only. Do not pass scope.", {
    taskId: field("string", "Task ID"),
  }, ["taskId"]),
  get_model_switch_config: schema("Read automatic model-switch configuration. Admin only.", {}),
  update_model_switch_config: schema("Update automatic model-switch configuration. Admin only. version must match the current version; stale versions return 409.", {
    version: field("number", "Current configuration version, non-negative integer"),
    enabled: field("boolean", "Master switch"),
    targetResolutionOrder: { type: "string", enum: ["mapping_first", "stage_first"], description: "Target resolution order" },
    sameProviderMode: { type: "string", enum: ["in_place_then_respawn", "in_place_only", "respawn_only"], description: "Same-provider switching mode" },
    maxSwitchesPerRun: field("number", "Maximum switches per run, 1 to 20"),
    cooldownSeconds: field("number", "Cooldown seconds, 0 to 86400"),
    rules: field("array", "Failure detection rules; built-in rules cannot be deleted", { items: { type: "object", description: "Rule", properties: {
      id: field("string", "Rule ID; optional for custom rules"),
      name: field("string", "Name, 1 to 80 characters"),
      category: { type: "string", enum: ["rate_limit", "balance_exhausted", "quota_exhausted", "overloaded", "account_disabled", "model_unavailable", "custom"], description: "Category" },
      enabled: field("boolean", "Whether enabled"),
      builtin: field("boolean", "Whether built-in"),
      matchType: { type: "string", enum: ["keyword", "regex"], description: "Match type" },
      pattern: field("string", "Match pattern, 1 to 500 characters"),
      providerScope: field(["string", "null"], "Provider prefix or exact provider/model; empty matches all"),
    } } }),
    mappings: field("array", "Source mappings", { items: { type: "object", description: "Mapping", properties: {
      id: field("string", "Mapping ID (optional)"),
      enabled: field("boolean", "Whether enabled"),
      sourcePattern: field("string", "Exact provider/model or prefix wildcard provider/*"),
      targets: field("array", "1 to 16 targets", { items: { type: "object", description: "Candidate model", properties: {
        provider: field("string", "provider/model"),
        modeId: field(["string", "null"], "Mode ID (optional)"),
        thinkingOptionId: field(["string", "null"], "Thinking level (optional)"),
      } } }),
    } } }),
    globalFallbackChain: field("array", "Global fallback chain, 0 to 16 items", { items: { type: "object", description: "Candidate model", properties: {
      provider: field("string", "provider/model"),
      modeId: field(["string", "null"], "Mode ID (optional)"),
      thinkingOptionId: field(["string", "null"], "Thinking level (optional)"),
    } } }),
  }, ["version", "enabled", "targetResolutionOrder", "sameProviderMode", "maxSwitchesPerRun", "cooldownSeconds", "rules", "mappings", "globalFallbackChain"]),
  test_model_switch: schema("Diagnose automatic model switching (read-only). Does not write to the database or call remote hosts. Admin only.", {
    errorText: field("string", "Raw error text"),
    provider: field("string", "Current provider/model"),
    modeId: field(["string", "null"], "Mode ID (optional)"),
    thinkingOptionId: field(["string", "null"], "Thinking level (optional)"),
    stageCandidates: field("array", "Stage model candidates (optional)", { items: { type: "object", description: "Candidate model", properties: {
      provider: field("string", "provider/model"),
      modeId: field(["string", "null"], "Mode ID (optional)"),
      thinkingOptionId: field(["string", "null"], "Thinking level (optional)"),
    } } }),
    candidateIndex: field("number", "Current stage candidate index. Defaults to 0."),
    switchesUsed: field("number", "Switches already performed. Defaults to 0."),
    draft: field("object", "Unsaved configuration draft; omit to use the saved configuration"),
  }, ["errorText", "provider"]),
  list_model_switch_events: schema("List automatic model-switch audit events. Admin only.", {
    outcome: { type: "string", enum: ["switched", "skipped", "failed"], description: "Outcome filter (optional)" },
    taskId: field("string", "Task ID filter (optional)"),
    limit: field("number", "Number of events to return, 1 to 100. Defaults to 50."),
  }, undefined, { optionalTaskId: true }),
  migrate_task_template: schema("Confirm a unified patch migration using the planToken from preview. Admin only. Rejects expired or non-migratable plans without modifying data. Do not pass scope.", {
    taskId: field("string", "Task ID"), planToken: field("string", "planToken returned by the preview"),
  }, ["taskId", "planToken"]),
  list_setup_history: schema("List historical session metadata within the task's permitted scope without message bodies (read-only). Stage tokens may use this only when submission permission is enabled and may omit taskId. Scope is defined by the task body.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
  }),
  read_setup_history_session: schema("Read a sample of user and assistant messages from one historical session. Rejected when reading session bodies is not enabled in the task body. Stage tokens may use this only when submission permission is enabled.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
    connectionId: field("string", "Host connection ID"),
    agentId: field("string", "Session ID"),
  }, ["connectionId", "agentId"]),
  create_setup_task: schema("Create or reuse an unfinished setup task in the default project without adding new workflow templates. Admin only.", {
    autoStart: field("boolean", "Whether to start immediately. Defaults to false."),
    reuseExisting: field("boolean", "Whether to reuse an existing unfinished setup task. Defaults to true."),
    language: { type: "string", enum: ["zh-CN", "en"], description: "Language for the generated task body. Defaults to zh-CN." },
    connectionId: field("string", "Host connection ID for the analysis stage (optional)"),
    cwd: field("string", "Working directory for the analysis stage (optional)"),
    modelCandidates: field("array", "Model candidates for the analysis stage (optional)", { items: field("object", "Candidate model") }),
  }),
  get_dispatch_context: schema("Read sanitized project, host, workflow template, and global role summaries (without role system prompts) needed for task dispatch. Excludes passwords, tokens, keys, and connection URLs. Client tokens with config:read may omit taskId for the global catalog; pass taskId (or paired stage headers) for task-scoped dispatch.", {
    taskId: field("string", "Task ID (optional for client tokens with config:read; defaults from paired x-folio-task-id and x-folio-stage-run-id headers when present; stage tokens may omit it or match their own task)."),
  }, undefined, { optionalTaskId: true }),
  dispatch_task: schema("Route and deliver the current task in one step during its dispatch stage: route_project_template assigns it to a project and template, run_direct attaches 1 to 5 lightweight stages without a template (agent stages may optionally bind a global roleId), complete answers immediately and finishes the task, and split creates 2 to 10 child tasks (custom agent stages may optionally bind roleId). All actions require action and reason. Do not call this tool when core information is missing.", {
    taskId: field("string", "Task ID. Stage tokens may omit it; if provided, it must match their own task."),
    expectedRunId: field(["string", "null"], "Current run ID. Required for admin tokens; optional for stage tokens."),
    action: { type: "string", enum: ["route_project_template", "run_direct", "complete", "split"], description: "Dispatch action" },
    reason: field("string", "Dispatch reason, 1 to 2000 characters after trimming"),
    projectId: field("string", "Required for route_project_template and cannot be the default project; optional for run_direct to stay in the current project"),
    templateId: field("string", "Target workflow template for route_project_template; omit to use the project default"),
    worktreeEnabled: field(["boolean", "null"], "Worktree toggle to lock on the target project"),
    worktreeBase: field(["string", "null"], "Worktree base ref to lock on the target project"),
    nextAction: field("string", "Next action guidance, up to 500 characters"),
    stages: field("array", "1 to 5 stages for run_direct; omitted kind defaults to agent. Only admins can set sharedPromptId on agent stages. Cannot enable allowAgentDispatch or allowAgentSubmitSetupProposal.", { items: STAGE_ITEM }),
    summary: field("string", "Completion summary for complete, 1 to 20000 characters"),
    tasks: field("array", "2 to 10 child tasks for split. Tasks routed to the default project must specify templateId or stages; recursive dispatch is forbidden.", {
      items: {
        type: "object",
        description: "Child task",
        properties: {
          title: { type: "string", description: "Title, 1 to 160 characters" },
          description: { type: "string", description: "Description" },
          acceptanceCriteria: { type: "string", description: "Acceptance criteria, up to 4000 characters" },
          priority: { type: "string", description: "Priority: urgent, high, medium, low, or none" },
          projectId: { type: "string", description: "Target project ID; omit to stay in the current project" },
          templateId: { type: "string", description: "Workflow template ID; mutually exclusive with stages" },
          stages: { type: "array", description: "Custom stages; mutually exclusive with templateId. Only admins can set sharedPromptId on agent stages.", items: STAGE_ITEM },
          worktreeEnabled: { type: ["boolean", "null"], description: "Worktree toggle" },
          worktreeBase: { type: ["string", "null"], description: "Worktree base ref" },
          autoStart: { type: "boolean", description: "Whether to start immediately. Defaults to true." },
        },
        required: ["title"],
      },
    }),
    closeParent: field("boolean", "Whether to close the parent task after split. Defaults to true."),
  }, ["action", "reason"]),
  get_dispatch_config: schema("Read task dispatch configuration. Admin only.", {}),
  update_dispatch_config: schema("Update task dispatch configuration. Admin only. version must match the current version; stale versions return 409.", {
    version: field("number", "Current configuration version, non-negative integer"),
    enabled: field("boolean", "Enable automatic dispatch for tasks created without a specific project or workflow"),
    connectionId: field(["string", "null"], "Default host connection ID for dispatch stages; null enables automatic selection"),
    cwd: field("string", "Working directory for dispatch stages, 0 to 2000 characters"),
    modelCandidates: field("array", "Model candidates for dispatch stages, up to 16 items; each item may bind a host with connectionId", {
      items: {
        type: "object",
        description: "Candidate model",
        properties: {
          provider: { type: "string", description: "provider/model" },
          modeId: { type: "string", description: "Mode ID (optional)" },
          thinkingOptionId: { type: "string", description: "Thinking level (optional)" },
          connectionId: { type: "string", description: "Host connection ID for this candidate (optional)" },
        },
        required: ["provider"],
      },
    }),
    promptTemplate: field("string", "Dispatch prompt template, 0 to 20000 characters; leave blank for the built-in English guidance"),
    conversationalPromptTemplate: field("string", "Conversational dispatch system prompt injected for home-deck free chats, 0 to 20000 characters; leave blank for built-in guidance"),
  }, ["version"]),
  dispatch_from_session: DISPATCH_FROM_SESSION_SCHEMA,
  ...ROLE_TOOL_SCHEMAS,
  ...PROMPT_TEMPLATE_TOOL_SCHEMAS,
};

function field(type: string | string[], description: string, extra?: Pick<JsonField, "items" | "properties">): JsonField {
  return { type, description, ...extra };
}

function schema(
  description: string,
  properties: ToolSchema["properties"],
  required?: string[],
  options?: { optionalTaskId?: boolean },
): { description: string; inputSchema: ToolSchema; optionalTaskId?: boolean } {
  return {
    description,
    inputSchema: {
      type: "object",
      properties,
      ...(required ? { required } : {}),
    },
    ...(options?.optionalTaskId ? { optionalTaskId: true } : {}),
  };
}

export function toolSchema(name: string, requireTaskId = false, variant: "default" | "run-reject" | "run-edit" = "default") {
  if (variant === "run-reject") {
    return {
      name,
      description: "Send the current task back to an earlier stage. Omit targetStageId to use this stage's default target.",
      inputSchema: {
        type: "object" as const,
        properties: {
          reason: { type: "string" as const, description: "Send-back reason" },
          nextAction: { type: "string" as const, description: "Next action guidance, up to 500 characters; clears the field when omitted" },
          targetStageId: { type: "string" as const, description: "Target stage ID (optional)" },
          taskId: { type: "string" as const, description: "Task ID (optional; if provided, must match this task)" },
        },
        required: ["reason"],
      },
    };
  }
  if (variant === "run-edit") {
    return {
      name,
      description: `Update only the current task's requirement fields (title, description, acceptanceCriteria). reason is required, and at least one field must change. Status and workflow fields cannot be modified. taskId is optional; if provided, it must match this task. ${TASK_CARD_TOOL}`,
      inputSchema: {
        type: "object" as const,
        properties: {
          taskId: { type: "string" as const, description: "Task ID (optional; if provided, must match this task)" },
          title: { type: "string" as const, description: "Title, 1 to 160 characters" },
          description: { type: "string" as const, description: `Description, 0 to 20000 characters. ${TASK_CARD_FIELD}` },
          acceptanceCriteria: { type: "string" as const, description: `Acceptance criteria, 0 to 4000 characters. ${TASK_CARD_FIELD}` },
          reason: { type: "string" as const, description: "Reason for change, 1 to 2000 characters" },
        },
        required: ["reason"],
      },
    };
  }
  const defined = TOOL_SCHEMAS[name];
  const inputSchema = defined?.inputSchema ?? { type: "object" as const, properties: {} };
  if (!requireTaskId || !inputSchema.properties.taskId || defined?.optionalTaskId) {
    return { name, description: defined?.description ?? name, inputSchema };
  }
  const required = [...new Set([...(inputSchema.required ?? []), "taskId"])];
  const taskIdField = inputSchema.properties.taskId;
  const properties = STAGE_CONTEXT_DEFAULT_TASK_ID_TOOLS.has(name) && taskIdField
    ? {
        ...inputSchema.properties,
        taskId: {
          ...taskIdField,
          description: `${taskIdField.description}${EXPECTED_RUN_ANCHORED_TOOLS.has(name)
            ? " May be omitted with a non-empty expectedRunId when valid paired x-folio-task-id and x-folio-stage-run-id headers are provided."
            : " May be omitted when valid paired x-folio-task-id and x-folio-stage-run-id headers are provided."}`,
        },
      }
    : inputSchema.properties;
  return { name, description: defined?.description ?? name, inputSchema: { ...inputSchema, properties, required } };
}

export function toolHasTaskIdProp(name: string): boolean {
  return Boolean(TOOL_SCHEMAS[name]?.inputSchema.properties.taskId);
}

export function assertToolArgs(name: string, args: Record<string, unknown>, requireTaskId = false): void {
  const defined = TOOL_SCHEMAS[name];
  if (!defined) return;
  if (name === "update_project" && !presentArg(args.id, "string") && !presentArg(args.projectId, "string")) {
    throw httpError(400, "bad_field", "field.required", { label: "项目" });
  }
  if (name === "update_template" && !presentArg(args.id, "string") && !presentArg(args.templateId, "string")) {
    throw httpError(400, "bad_field", "field.required", { label: "模板" });
  }
  if (name === "delete_template" && !presentArg(args.id, "string") && !presentArg(args.templateId, "string")) {
    throw httpError(400, "bad_field", "field.required", { label: "模板" });
  }
  if ((name === "get_role" || name === "update_role" || name === "delete_role")
    && !presentArg(args.id, "string") && !presentArg(args.roleId, "string")) {
    throw httpError(400, "bad_field", "role.id_required");
  }
  if (requireTaskId && defined.inputSchema.properties.taskId && !defined.optionalTaskId && !presentArg(args.taskId, "string")) {
    throw httpError(400, "bad_field", "field.required", { label: "taskId" });
  }
  const required = defined.inputSchema.required ?? [];
  for (const key of required) {
    if (!presentArg(args[key], defined.inputSchema.properties[key]?.type)) {
      if (key === "expectedRunId") {
        throw httpError(400, "expected_run_required", "task.expected_run_required");
      }
      throw httpError(400, "bad_field", "field.required", { label: key });
    }
  }
  for (const [key, prop] of Object.entries(defined.inputSchema.properties)) {
    if (key === "catalogConnectionId" || CUSTOM_LIST_FIELDS[name]?.has(key)) continue;
    const value = args[key];
    if (value === undefined || value === null || value === "") continue;
    if (!typeOk(value, prop.type)) throw httpError(400, "bad_field", "field.wrong_type", { label: key });
  }
}

const CUSTOM_LIST_FIELDS: Record<string, ReadonlySet<string>> = {
  list_connections: new Set(["connectionId", "summary", "includeAgents", "includeClosedAgents"]),
  list_templates: new Set(["templateId", "summary", "includePrompts"]),
  list_schedules: new Set(["summary", "includePrompts"]),
  list_tasks: new Set(["summary", "activeOnly", "limit"]),
};

function presentArg(value: unknown, type: string | string[] | undefined): boolean {
  if (value === undefined) return false;
  const types = Array.isArray(type) ? type : [type ?? "string"];
  if (value === null) return types.includes("null");
  if (typeof value === "string" && types.includes("string")) {
    if (types.includes("null")) return true;
    return value.trim().length > 0;
  }
  return typeOk(value, type ?? "string");
}

function typeOk(value: unknown, type: string | string[]): boolean {
  const types = Array.isArray(type) ? type : [type];
  return types.some((item) => {
    if (item === "null") return value === null;
    if (item === "string") return typeof value === "string";
    if (item === "number") return typeof value === "number" && Number.isFinite(value);
    if (item === "boolean") return typeof value === "boolean";
    if (item === "array") return Array.isArray(value);
    if (item === "object") return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    return true;
  });
}
