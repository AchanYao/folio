import type { ActivityDto, ArtifactDto, AttachmentDto, CommentDto, CommentMention } from "@shared/dto/collaboration.js";
import type { AssociationDto, DispatchDto, ModelCandidate, ModelSwitchEvent } from "@shared/dto/connection.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import type { DefaultTemplateStageSummaryDto, ProjectDto, TaskDto, TaskLinkDto, TaskSummaryDto, TaskTypeDto, TaskTypeRefDto, CloseTaskResult } from "@shared/dto/task.js";
import type { StageRunDto, TaskStageDto, WorkflowStageDto, WorkflowTemplateDto } from "@shared/dto/workflow.js";
import type { TaskStatus } from "@shared/vocab.js";
import type { EventSourceDto, ExternalEventDto, RoutingRule } from "@shared/dto/events.js";
import {
  canApproveHumanStagesOf,
  deriveTokenScope,
  deriveTokenStatus,
  parseStoredTokenPermissions,
} from "@shared/token-permissions.js";
import type { TokenDto } from "@shared/dto/common.js";
import type { EventRunSummary } from "@shared/event-run-summary.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { effectiveHostWeight, parseResourceClaimsJson } from "@shared/resource-pools.js";
import { emptyTaskStatusCounts } from "../store/task-list-queries.js";
import type { FolioStore } from "../store/index.js";
import type { EventSourceRow, ExternalEventRow } from "../store/events.js";
import type { TaskStageRow } from "../store/workflow.js";
import { isUnreconciledRun, type StageRunRow } from "../store/stage-runs.js";
import { parseWebhookDispatch } from "../store/webhook-execution.js";
import type { WorkflowStageRow, WorkflowStageSummaryRow, WorkflowTemplateRow } from "../store/templates.js";
import type { AssociationRow, DispatchRow, ProjectRow, TaskLinkRow, TaskRow } from "../store/tasks.js";
import type { TaskTypeRow } from "../store/task-types.js";
import type { ActivityRow, ArtifactRow, AttachmentRow, CommentRow, StoredCommentNotification } from "../store/collaboration.js";
import type { TokenRow } from "../store/auth.js";

import { DISPATCH_AUTO_ENV_KIND } from "../domain/dispatch-env.js";
import { stageRunUsage } from "../domain/task-cost.js";
import { commentItems } from "../domain/comments.js";
import {
  commentArtifactIds,
  commentAttachmentIds,
  commentEntityRefs,
  commentImageAnnotations,
} from "../domain/comment-attachments.js";
import { commentRef } from "@shared/comment-semantics.js";
import { recalibrateCommentMentions, redactCommentSummary, redactLabelSync, type ReadRedactor } from "../read-redact.js";

export function presentTaskType(row: TaskTypeRow): TaskTypeDto {
  return {
    id: row.id,
    builtinKey: row.builtin_key,
    name: row.name,
    isCustomName: row.is_custom_name === 1,
    enabled: row.disabled_at === null,
    disabledAt: row.disabled_at,
    sortOrder: row.sort_order,
    ...(row.task_count === undefined ? {} : { taskCount: row.task_count }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentTaskTypeRefFromTask(row: TaskRow | null): TaskTypeRefDto | null {
  if (!row || !row.task_type_id || row.task_type_name == null) return null;
  return {
    id: row.task_type_id,
    builtinKey: row.task_type_builtin_key ?? null,
    name: row.task_type_name,
    isCustomName: row.task_type_is_custom_name === 1,
    enabled: row.task_type_disabled_at == null,
  };
}

export function presentTask(row: TaskRow): TaskDto {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name ?? "",
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    taskTypeId: row.task_type_id ?? null,
    taskType: presentTaskTypeRefFromTask(row),
    ownerType: row.owner_type,
    ownerName: row.owner_name,
    ownerAgentKey: row.owner_agent_key,
    reviewerName: row.reviewer_name,
    nextAction: row.next_action,
    acceptanceCriteria: row.acceptance_criteria,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    templateId: row.template_id,
    resourceTemplateId: row.resource_template_id ?? null,
    archiveAgentOnStageDeliver: row.archive_agent_on_stage_deliver === 1,
    archiveWorkspaceOnWorkflowComplete: row.archive_workspace_on_workflow_complete === 1,
    reuseStageAgent: row.reuse_stage_agent === 1,
    currentStageId: row.current_stage_id,
    currentRunId: row.current_run_id,
    workflowState: row.workflow_state,
    completedAt: row.completed_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
    closeReason: row.close_reason,
    externalRef: row.external_ref,
    externalUrl: row.external_url,
    externalSourceId: row.external_source_id,
    maxRejects: row.max_rejects,
    rejectLimitPrompt: row.reject_limit_prompt,
    autoRejectCount: row.auto_reject_count,
    autoRejectSourceStageId: null,
    worktreeEnabled: row.worktree_enabled === null ? null : row.worktree_enabled === 1,
    worktreeBase: row.worktree_base == null || row.worktree_base === "" ? null : row.worktree_base,
  };
}

export function presentTaskSummary(row: TaskRow): TaskSummaryDto {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name ?? "",
    title: row.title,
    status: row.status,
    priority: row.priority,
    taskTypeId: row.task_type_id ?? null,
    taskType: presentTaskTypeRefFromTask(row),
    ownerType: row.owner_type,
    ownerName: row.owner_name,
    ownerAgentKey: row.owner_agent_key,
    reviewerName: row.reviewer_name,
    nextAction: row.next_action,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    templateId: row.template_id,
    resourceTemplateId: row.resource_template_id ?? null,
    archiveAgentOnStageDeliver: row.archive_agent_on_stage_deliver === 1,
    archiveWorkspaceOnWorkflowComplete: row.archive_workspace_on_workflow_complete === 1,
    reuseStageAgent: row.reuse_stage_agent === 1,
    currentStageId: row.current_stage_id,
    currentRunId: row.current_run_id,
    workflowState: row.workflow_state,
    completedAt: row.completed_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
    closeReason: row.close_reason,
    externalRef: row.external_ref,
    externalUrl: row.external_url,
    externalSourceId: row.external_source_id,
    maxRejects: row.max_rejects,
    autoRejectCount: row.auto_reject_count,
    autoRejectSourceStageId: null,
    worktreeEnabled: row.worktree_enabled === null ? null : row.worktree_enabled === 1,
    worktreeBase: row.worktree_base == null || row.worktree_base === "" ? null : row.worktree_base,
  };
}

export function presentArtifact(row: ArtifactRow): ArtifactDto {
  return {
    id: row.id,
    taskId: row.task_id,
    label: row.label,
    href: row.href,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function isPublicActivity(row: Pick<ActivityRow, "kind">): boolean {
  return row.kind !== DISPATCH_AUTO_ENV_KIND;
}

export function presentActivity(row: ActivityRow, redactor: ReadRedactor): ActivityDto {
  return {
    id: row.id,
    taskId: row.task_id,
    actorType: row.actor_type,
    actorName: redactor.text(row.actor_name),
    kind: row.kind,
    body: redactor.text(row.body),
    createdAt: row.created_at,
  };
}

export function presentAssociation(row: AssociationRow, redactor: ReadRedactor): AssociationDto {
  return {
    id: row.id,
    taskId: row.task_id,
    connectionId: row.connection_id,
    agentId: row.agent_id,
    agentTitle: redactor.text(row.agent_title),
    createdAt: row.created_at,
  };
}

export function presentDispatch(row: DispatchRow, redactor: ReadRedactor): DispatchDto {
  return {
    id: row.id,
    taskId: row.task_id,
    connectionId: row.connection_id,
    agentId: row.agent_id,
    agentTitle: redactor.text(row.agent_title),
    idempotencyKey: row.idempotency_key,
    state: row.state,
    paseoStatus: row.paseo_status,
    lastMessage: redactor.nullable(row.last_message),
    error: redactor.nullable(row.error),
    allowInterrupt: row.allow_interrupt === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentProjects(store: FolioStore, rows: ProjectRow[]): ProjectDto[] {
  if (rows.length === 0) return [];
  const countsByProject = store.tasks.countTaskStatusesByProject();
  const hasDefaultTemplate = rows.some((row) => Boolean(row.default_template_id));
  const stagesByTemplate = hasDefaultTemplate
    ? store.templates.listProjectDefaultTemplateStageSummaries()
    : new Map<string, WorkflowStageSummaryRow[]>();
  return rows.map((row) => presentProject(
    store,
    row,
    countsByProject.get(row.id) ?? emptyTaskStatusCounts(),
    row.default_template_id ? (stagesByTemplate.get(row.default_template_id) ?? []) : [],
  ));
}

export function presentProject(
  store: FolioStore,
  row: ProjectRow,
  precomputedCounts?: Record<TaskStatus, number>,
  precomputedStages?: readonly WorkflowStageSummaryRow[],
): ProjectDto {
  const counts = precomputedCounts ?? store.tasks.countTaskStatusesForProject(row.id);
  const stageRows = precomputedStages ?? (row.default_template_id
    ? store.templates.listWorkflowStageSummaries(row.default_template_id)
    : []);
  const defaultTemplateStages: DefaultTemplateStageSummaryDto[] = stageRows.map((stage) => ({
    id: stage.id,
    position: stage.position,
    name: stage.name,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    autoAdvance: stage.auto_advance === 1,
  }));
  return {
    id: row.id,
    name: row.name,
    isDefault: row.id === DEFAULT_PROJECT_ID,
    summary: row.summary,
    defaultTemplateId: row.default_template_id,
    defaultTemplateStages,
    defaultConnectionId: row.default_connection_id,
    defaultCwd: row.default_cwd,
    defaultModelCandidates: parseModelCandidates(row.default_model_candidates_json ?? "[]"),
    defaultPromptTemplate: row.default_prompt_template ?? "",
    worktreeBase: row.worktree_base == null || row.worktree_base === "" ? null : row.worktree_base,
    worktreeEnabled: row.worktree_enabled !== 0,
    version: row.version,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    counts,
  };
}

export function presentTemplates(store: FolioStore, rows: WorkflowTemplateRow[]): WorkflowTemplateDto[] {
  if (rows.length === 0) return [];
  if (rows.length === 1) return [presentTemplate(store, rows[0]!)];
  const stagesByTemplate = store.templates.listAllActiveWorkflowStages();
  const roleIds: Array<string | null> = [];
  for (const row of rows) {
    for (const stage of stagesByTemplate.get(row.id) ?? []) roleIds.push(stage.role_id);
  }
  const roleNames = store.roles.listRoleNamesByIds(roleIds);
  return rows.map((row) => presentTemplateWithStages(row, stagesByTemplate.get(row.id) ?? [], roleNames));
}

export function presentTemplate(store: FolioStore, row: WorkflowTemplateRow): WorkflowTemplateDto {
  const stages = store.templates.listWorkflowStages(row.id);
  const roleNames = store.roles.listRoleNamesByIds(stages.map((stage) => stage.role_id));
  return presentTemplateWithStages(row, stages, roleNames);
}

function presentTemplateWithStages(
  row: WorkflowTemplateRow,
  stages: readonly WorkflowStageRow[],
  roleNames: ReadonlyMap<string, string>,
): WorkflowTemplateDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    catalogConnectionId: row.catalog_connection_id,
    maxRejects: row.max_rejects,
    rejectLimitPrompt: row.reject_limit_prompt,
    archiveAgentOnStageDeliver: row.archive_agent_on_stage_deliver === 1,
    archiveWorkspaceOnWorkflowComplete: row.archive_workspace_on_workflow_complete === 1,
    reuseStageAgent: row.reuse_stage_agent === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stages: stages.map((stage) => presentWorkflowStage(stage, roleNames)),
  };
}

function presentWorkflowStage(row: WorkflowStageRow, roleNames?: ReadonlyMap<string, string>): WorkflowStageDto {
  return {
    id: row.id,
    templateId: row.template_id,
    position: row.position,
    name: row.name,
    kind: row.kind,
    promptTemplate: row.prompt_template,
    connectionId: row.connection_id,
    cwd: row.cwd,
    provider: row.provider,
    modeId: row.mode_id,
    thinkingOptionId: row.thinking_option_id,
    modelCandidates: parseModelCandidates(row.model_candidates_json),
    isolateWorkspace: row.isolate_workspace === 1,
    autoAdvance: row.auto_advance === 1,
    delaySeconds: row.delay_seconds,
    timeoutSeconds: row.timeout_seconds,
    timeoutEscalation: row.timeout_escalation,
    waitUntil: row.wait_until,
    waitUntilTime: row.wait_until_time,
    waitTimezone: row.wait_timezone,
    defaultRejectPosition: row.default_reject_position,
    allowAgentEditTask: row.allow_agent_edit_task === 1,
    allowAgentSpawnTasks: row.allow_agent_spawn_tasks === 1,
    allowAgentEditFutureStages: row.allow_agent_edit_future_stages === 1,
    allowAgentSubmitSetupProposal: row.allow_agent_submit_setup_proposal === 1,
    allowAgentDispatch: row.allow_agent_dispatch === 1,
    hostWeight: row.kind === "agent" ? effectiveHostWeight(row) : null,
    resourceClaims: presentResourceClaims(row.resource_claims_json),
    roleId: row.role_id ?? null,
    roleName: row.role_id ? roleNames?.get(row.role_id) ?? null : null,
    ...presentSharedPromptMetadata(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type TaskStagePresentation = { redactResources?: boolean; includeSharedPrompt?: boolean };

export function presentTaskStages(
  store: FolioStore,
  rows: readonly TaskStageRow[],
  options?: TaskStagePresentation,
): TaskStageDto[] {
  if (rows.length === 0) return [];
  const roleNames = store.roles.listRoleNamesByIds(rows.map((row) => row.role_id));
  return rows.map((row) => presentTaskStage(row, roleNames, options));
}

export function presentTaskStage(
  row: TaskStageRow,
  roleNames?: ReadonlyMap<string, string>,
  { redactResources, includeSharedPrompt = true }: TaskStagePresentation = {},
): TaskStageDto {
  return {
    id: row.id,
    taskId: row.task_id,
    sourceStageId: row.source_stage_id,
    position: row.position,
    name: row.name,
    kind: row.kind,
    promptTemplate: row.prompt_template,
    connectionId: row.connection_id,
    cwd: row.cwd,
    provider: row.provider,
    modeId: row.mode_id,
    thinkingOptionId: row.thinking_option_id,
    modelCandidates: parseModelCandidates(row.model_candidates_json),
    isolateWorkspace: row.isolate_workspace === 1,
    autoAdvance: row.auto_advance === 1,
    delaySeconds: row.delay_seconds,
    timeoutSeconds: row.timeout_seconds,
    timeoutEscalation: row.timeout_escalation,
    waitUntil: row.wait_until,
    waitUntilTime: row.wait_until_time,
    waitTimezone: row.wait_timezone,
    defaultRejectPosition: row.default_reject_position,
    allowAgentEditTask: row.allow_agent_edit_task === 1,
    allowAgentSpawnTasks: row.allow_agent_spawn_tasks === 1,
    allowAgentEditFutureStages: row.allow_agent_edit_future_stages === 1,
    allowAgentSubmitSetupProposal: row.allow_agent_submit_setup_proposal === 1,
    allowAgentDispatch: row.allow_agent_dispatch === 1,
    hostWeight: redactResources ? null : (row.kind === "agent" ? effectiveHostWeight(row) : null),
    resourceClaims: redactResources ? [] : presentResourceClaims(row.resource_claims_json),
    roleId: row.role_id ?? null,
    roleName: row.role_id ? roleNames?.get(row.role_id) ?? null : null,
    ...presentSharedPromptMetadata(row),
    ...(includeSharedPrompt && row.shared_prompt_id ? { sharedPromptContent: row.shared_prompt_content } : {}),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentStageRun(row: StageRunRow, redactor: ReadRedactor, options?: { includeEndpointGeneration?: boolean }): Omit<StageRunDto, "paseoWorkspaceId" | "paseoAgentUrl"> {
  const driverType = row.driver_type ?? "paseo";
  const dispatch = driverType === "webhook" ? parseWebhookDispatch(row.driver_dispatch_json) : null;
  const receipt = dispatch?.observation ?? dispatch?.verdict;
  return {
    id: row.id,
    ...(!options?.includeEndpointGeneration || row.kind === "agent" ? { driverType, capabilities: capabilitiesForDriver(driverType) } : {}),
    ...(dispatch ? { driverDispatch: receipt ? { deliveryId: receipt.deliveryId, state: dispatch.verdict?.state ?? receipt.state,
      httpStatus: receipt.httpStatus, durationMs: receipt.durationMs, externalRunId: redactor.nullable(receipt.externalRunId),
      dispatchedAt: receipt.dispatchedAt, errorSummary: redactor.nullable(receipt.errorSummary) } : null } : {}),
    taskId: row.task_id,
    taskStageId: row.task_stage_id,
    attempt: row.attempt,
    kind: row.kind,
    status: row.status,
    connectionId: row.connection_id,
    paseoAgentId: row.paseo_agent_id,
    ...(options?.includeEndpointGeneration ? { paseoEndpointGeneration: row.paseo_endpoint_generation ?? null } : {}),
    paseoAgentTitle: redactor.nullable(row.paseo_agent_title),
    provider: row.provider,
    candidateIndex: row.candidate_index,
    fallbackHistory: parseFallbackHistory(row.fallback_history_json, redactor),
    cwd: row.cwd,
    wakeAt: row.wake_at,
    deliverySummary: redactor.nullable(row.delivery_summary),
    deliveredBy: redactor.nullable(row.delivered_by),
    lastMessage: redactor.nullable(row.last_message),
    error: redactor.nullable(row.error),
    ...(row.paseo_session_failure ? { paseoSessionFailure: row.paseo_session_failure } : {}),
    ...(row.workspace_restore_suggested === 1 ? { workspaceRestoreSuggested: true } : {}),
    startedAt: row.started_at,
    activeRunningSince: row.active_running_since ?? null,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    spawnNonce: row.spawn_nonce,
    unreconciled: isUnreconciledRun(row),
    autoRejectParked: row.auto_reject_parked === 1,
    paseoUnreachableAt: row.paseo_unreachable_at ?? null,
    paseoUnreachableReason: redactor.nullable(row.paseo_unreachable_reason ?? null),
    usage: stageRunUsage(row),
    timeoutEscalatedAt: row.timeout_escalated_at ?? null,
    timeoutSnoozedUntil: row.timeout_snoozed_until ?? null,
    timeoutEscalationCount: row.timeout_escalation_count ?? 0,
    ...(row.timeout_source ? { timeoutSource: row.timeout_source } : {}),
    ...(row.timeout_effective_seconds != null ? { timeoutEffectiveSeconds: row.timeout_effective_seconds } : {}),
    ...(row.external_session === 1 ? { externalSession: true } : {}),
    roleId: row.role_id ?? null,
    roleName: row.role_name ?? null,
    roleVersion: row.role_version ?? null,
    rolePromptDelivery: row.role_prompt_delivery ?? null,
    ...presentSharedPromptMetadata(row, redactor),
  };
}

export function presentSharedPromptMetadata(row: {
  shared_prompt_id?: string | null; shared_prompt_name?: string | null; shared_prompt_version?: number | null;
}, redactor?: ReadRedactor) {
  if (!row.shared_prompt_id) return {};
  const name = row.shared_prompt_name ?? null;
  return {
    sharedPromptId: row.shared_prompt_id, sharedPromptName: redactor ? redactor.nullable(name) : name, sharedPromptVersion: row.shared_prompt_version ?? null,
  };
}

export function presentComment(row: CommentRow, redactor: ReadRedactor, options?: { includeChatDelivery?: boolean }): CommentDto {
  const seq = row.seq ?? 0;
  const attachmentIds = commentAttachmentIds(row);
  const artifactIds = commentArtifactIds(row);
  const imageAnnotations = commentImageAnnotations(row);
  const refs = commentEntityRefs(row);
  const body = redactor.text(row.body);
  const mentions = row.mentions_json
    ? recalibrateCommentMentions(JSON.parse(row.mentions_json) as CommentMention[], row.body, body, redactor)
    : [];
  return {
    id: row.id,
    taskId: row.task_id,
    seq,
    ref: commentRef(seq),
    stageRunId: row.stage_run_id,
    actorType: row.actor_type,
    actorName: redactor.text(row.actor_name),
    body,
    createdAt: row.created_at,
    kind: row.kind ?? "note",
    status: row.status ?? null,
    scope: row.scope ?? "task",
    scopeStageId: row.scope_stage_id ?? null,
    summary: redactCommentSummary(row.summary, body, redactor),
    items: commentItems(row).map((item) => ({ ...item, text: redactor.text(item.text), resolvedBy: redactor.nullable(item.resolvedBy) })),
    parentCommentId: row.parent_comment_id ?? null,
    targetItemId: row.target_item_id ?? null,
    resolvedBy: redactor.nullable(row.resolved_by ?? null),
    resolvedAt: row.resolved_at ?? null,
    resolvedByCommentId: row.resolved_by_comment_id ?? null,
    supersededByCommentId: row.superseded_by_comment_id ?? null,
    ...(row.notification_json ? { notifications: (JSON.parse(row.notification_json) as StoredCommentNotification[])
      .map(({ delivery, submissionDigest: _submissionDigest, ...receipt }) => ({
        ...receipt,
        stageName: redactor.text(receipt.stageName),
        ...(options?.includeChatDelivery && delivery ? { delivery } : {}),
      })) } : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(attachmentIds.length ? { attachmentIds } : {}),
    ...(artifactIds.length ? { artifactIds } : {}),
    ...(imageAnnotations.length ? { imageAnnotations: imageAnnotations.map((annotation) => ({ ...annotation, note: redactor.text(annotation.note) })) } : {}),
    ...(refs.length ? { refs: refs.map((ref) => ({ ...ref, label: redactor.text(ref.label) })) } : {}),
  };
}

export function presentAttachment(row: AttachmentRow): AttachmentDto {
  return {
    id: row.id,
    taskId: row.task_id,
    stageRunId: row.stage_run_id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    storageBackend: row.storage_backend,
    uploadedByType: row.uploaded_by_type,
    uploadedByName: row.uploaded_by_name,
    createdAt: row.created_at,
  };
}

export function presentTaskLink(store: FolioStore, row: TaskLinkRow, taskId: string): TaskLinkDto {
  const peerId = row.source_task_id === taskId ? row.target_task_id : row.source_task_id;
  const peer = store.tasks.getTask(peerId);
  const stage = peer?.current_stage_id ? store.workflow.getTaskStage(peer.current_stage_id) : null;
  const unlock = row.unlock_stage_id ? store.workflow.getTaskStage(row.unlock_stage_id) : null;
  return {
    id: row.id,
    sourceTaskId: row.source_task_id,
    targetTaskId: row.target_task_id,
    relation: row.relation,
    unlockStageId: row.unlock_stage_id,
    unlockStageName: unlock?.name ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    peer: {
      id: peer?.id ?? peerId,
      title: peer?.title ?? "",
      projectId: peer?.project_id ?? "",
      projectName: peer?.project_name ?? "",
      status: peer?.status ?? "backlog",
      workflowState: peer?.workflow_state ?? "idle",
      currentStageName: stage?.name ?? null,
      taskTypeId: peer?.task_type_id ?? null,
      taskType: presentTaskTypeRefFromTask(peer),
    },
  };
}

export function presentToken(row: TokenRow, now = Date.now()): TokenDto {
  const permissions = parseStoredTokenPermissions(row.permissions_json) ?? [];
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at ?? null,
    status: deriveTokenStatus({ revokedAt: row.revoked_at, expiresAt: row.expires_at ?? null }, now),
    scope: permissions.length > 0 ? deriveTokenScope(permissions) : "scoped",
    permissions,
    canApproveHumanStages: canApproveHumanStagesOf(permissions),
  };
}

export function presentEventSource(row: EventSourceRow, hasWebhookSecret: boolean): EventSourceDto {
  return {
    id: row.id,
    name: row.name,
    sourceType: row.source_type,
    enabled: row.enabled === 1,
    hasWebhookSecret,
    defaultProjectId: row.default_project_id,
    defaultTemplateId: row.default_template_id,
    autoStart: row.auto_start === 1,
    routingRules: parseRoutingRules(row.routing_rules_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function presentExternalEvent(row: ExternalEventRow): ExternalEventDto {
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceType: row.source_type,
    externalKey: row.external_key,
    deliveryId: row.delivery_id,
    eventType: row.event_type,
    title: row.title,
    body: row.body,
    externalUrl: row.external_url,
    author: row.author,
    labels: parseLabels(row.labels_json),
    taskId: row.task_id,
    status: row.status,
    startStatus: row.start_status,
    error: row.error,
    runSummary: parseRunSummary(row.run_summary_json),
    createdAt: row.created_at,
  };
}

// Domain returns rows. Mapping stays here so present.ts does not import workflow or events (that edge cycles).
export function presentCloseTaskResult(result: Omit<CloseTaskResult, "task"> & { task: TaskRow }): CloseTaskResult {
  return { ...result, task: presentTask(result.task) };
}

export function presentRunTaskContentUpdate(result: {
  task: TaskRow;
  changedFields: string[];
  revisionCommentId: string;
}): { task: TaskDto; changedFields: string[]; revisionCommentId: string } {
  return { task: presentTask(result.task), changedFields: result.changedFields, revisionCommentId: result.revisionCommentId };
}

export function presentExternalEventIngest(result: {
  status: "processed" | "deduplicated" | "ignored" | "error";
  event: ExternalEventRow;
  task: TaskRow | null;
}): {
  status: "processed" | "deduplicated" | "ignored" | "error";
  event: ExternalEventDto;
  task: TaskDto | null;
} {
  return {
    status: result.status,
    event: presentExternalEvent(result.event),
    task: result.task ? presentTask(result.task) : null,
  };
}

export function presentAttachSession(result: {
  task: TaskRow;
  run: StageRunRow;
  skippedStageIds: string[];
  labelSync: { synced: true } | { synced: false; error: string };
}, redactor: ReadRedactor): {
  task: TaskDto;
  run: Omit<StageRunDto, "paseoWorkspaceId" | "paseoAgentUrl">;
  skippedStageIds: string[];
  labelSync: { synced: true } | { synced: false; error: string };
} {
  return {
    task: presentTask(result.task),
    run: presentStageRun(result.run, redactor),
    skippedStageIds: result.skippedStageIds,
    labelSync: redactLabelSync(result.labelSync, redactor),
  };
}

function parseRunSummary(raw: string | null): EventRunSummary | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as EventRunSummary;
    if (!value || typeof value !== "object" || typeof value.summaryText !== "string" || typeof value.outcome !== "string") return null;
    return value;
  } catch {
    return null;
  }
}

function parseModelCandidates(raw: string): ModelCandidate[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const candidates: ModelCandidate[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.provider !== "string" || record.provider.trim().length === 0) continue;
    candidates.push({
      provider: record.provider,
      modeId: typeof record.modeId === "string" ? record.modeId : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
      ...(typeof record.fast === "boolean" ? { fast: record.fast } : {}),
    });
  }
  return candidates;
}

function parseFallbackHistory(raw: string, redactor: ReadRedactor): ModelSwitchEvent[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const events: ModelSwitchEvent[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.fromProvider !== "string" || typeof record.toProvider !== "string") continue;
    if (typeof record.reason !== "string" || typeof record.switchedAt !== "string") continue;
    if (record.mode !== "in_place" && record.mode !== "respawn" && record.mode !== "continue") continue;
    const source = record.source === "stage_candidate" || record.source === "mapping" || record.source === "global_fallback" ? record.source : undefined;
    events.push({
      fromProvider: record.fromProvider,
      toProvider: record.toProvider,
      reason: redactor.text(record.reason),
      switchedAt: record.switchedAt,
      mode: record.mode,
      ...(source ? { source } : {}),
      ...(typeof record.ruleId === "string" || record.ruleId === null ? { ruleId: record.ruleId } : {}),
      ...(typeof record.ruleName === "string" || record.ruleName === null ? { ruleName: record.ruleName } : {}),
      ...(typeof record.fromModeId === "string" || record.fromModeId === null ? { fromModeId: record.fromModeId } : {}),
      ...(typeof record.fromThinkingOptionId === "string" || record.fromThinkingOptionId === null ? { fromThinkingOptionId: record.fromThinkingOptionId } : {}),
      ...(typeof record.toModeId === "string" || record.toModeId === null ? { toModeId: record.toModeId } : {}),
      ...(typeof record.toThinkingOptionId === "string" || record.toThinkingOptionId === null ? { toThinkingOptionId: record.toThinkingOptionId } : {}),
      ...(typeof record.toFast === "boolean" ? { toFast: record.toFast } : {}),
    });
  }
  return events;
}

function parseRoutingRules(raw: string): RoutingRule[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const rules: RoutingRule[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    rules.push(item as RoutingRule);
  }
  return rules;
}

function parseLabels(raw: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function presentResourceClaims(raw: string | null | undefined) {
  const parsed = parseResourceClaimsJson(raw ?? "[]");
  return parsed.ok ? parsed.claims : [];
}
