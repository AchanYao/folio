import { rejectHardLimit } from "@shared/reject-policy.js";
import type { FolioActor } from "../../actors.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import type { FolioStore } from "../../store/index.js";
import { taskBodyHash, type ModelRespawnHandoff, type StageRejection, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { CommentRow } from "../../store/collaboration.js";
import { rejectLimitGuidance } from "../../domain/reject-guidance.js";
import { buildChecklist, evidenceSummary, insertEvidence, listEvidence } from "../../domain/acceptance.js";
import { parseInformationalDeliveryBrief, recordInformationalDeliveryBriefInTx } from "../../domain/review-briefs.js";
import { buildStageContextReviewBrief } from "../../domain/review-brief-validation.js";
import { setupProposalSummary } from "../../domain/setup-proposal.js";
import { pageAscending, previewText, PROMPT_HISTORY_LIMIT } from "../../domain/task-history.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { protectWebhookCapabilityWrite, redactWebhookRunWrite } from "../../domain/webhook-run-write.js";
import { redactSensitiveText } from "../../redact.js";
import { HttpError, httpError } from "../../errors.js";
import { optionalNextAction, optionalRequiredText, text } from "../../http/validate.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { summarizeTaskCost } from "../../domain/task-cost.js";
import { summarizeTaskHierarchy } from "../../domain/task-links.js";
import { publishComment } from "../../events/bus.js";
import { redactCommentInputRecord } from "../../domain/comment-attachments.js";
import {
  readRedactor, redactAcceptanceChecklist, redactContextLink, redactContextStages, redactContextTask,
  redactEvidence, redactEvidenceList, redactModelRespawnHandoff, redactStageRejection, redactTaskParent, truncateJsonBytes,
} from "../../read-redact.js";
import {
  presentArtifact,
  presentAttachment,
  presentTask,
  presentTaskLink,
  presentTaskStages,
  presentTaskTypeRefFromTask,
} from "../present.js";
import { assertStageRunCurrent } from "../../domain/stage-run-guard.js";
import { OPEN_RUN, workflowAvailableActions } from "./available-actions.js";
import { resolveStageAttribution, type StageContextHeaders } from "./stage-attribution.js";
import { resolveDefaultedStageRunForWrite } from "./stage-task-context.js";
import { omittedStagePromptGuidance, stagePromptContext } from "./stage-prompt-context.js";
import { parsePendingSwitch } from "../../domain/workflow/model-switch-state.js";
import { createTaskComment, updateTaskComment, commentHasOpenItems } from "../../domain/comments.js";
import { buildStageCommentContext, lowestPriorityCommentIndex, selectContextComments } from "../../domain/comment-context.js";
import { isCommentKind, isCommentScope, isCommentStatus } from "@shared/vocab.js";
import { commentView, countLinkedAttachments, fieldPreview, isLinkedCommentVisible, linkedAttachments, linkedHistoryPrivacy, namedRun } from "./history-view.js";
import { requireLinkedTaskAccess, requireTaskAccess } from "./task-access.js";

const DEFAULT_CONTEXT_BYTES = 48 * 1024;
const DEFAULT_CONTEXT_ATTACHMENTS = 50;
const STAGE_CANDIDATES_BYTES = 1024;
const LINKED_TASK_GUIDANCE = "get_linked_task: pass the source taskId and the peer ID as linkedTaskId. The default is capped at 48 KiB; mode=full removes that cap, not the comment or run previews. Follow readMore.comments in the linked response to read one comment or find older comments.";

export function listVisibleTasks(
  store: FolioStore,
  actor: FolioActor,
  query: { projectId?: string; status?: string; q?: string },
): TaskRow[] {
  if (actor.kind === "run") {
    const task = store.tasks.getTask(actor.taskId);
    return task ? [task] : [];
  }
  return store.tasks.listTasks(query);
}

export function readTaskContext(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  query: { mode?: unknown; runId?: unknown; includeOmitted?: unknown },
) {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const { mode } = query;
  if (mode !== undefined && mode !== "stage" && mode !== "full") {
    throw httpError(400, "bad_field", "agent.mode_stage_or_full");
  }
  const includeOmitted = parseIncludeOmitted(query.includeOmitted);
  let runId: string | undefined;
  if (query.runId !== undefined) {
    if (typeof query.runId !== "string" || !query.runId.trim()) throw httpError(400, "bad_field", "agent.run_id_required");
    runId = query.runId.trim();
    if (actor.kind === "run" && runId !== actor.stageRunId) {
      throw httpError(403, "forbidden", "agent.context_own_run");
    }
  }
  if (mode !== "stage" && runId === undefined) return buildTaskContext(store, task, mode === "full", actor);
  const selectedRunId = runId ?? (actor.kind === "run" ? actor.stageRunId : task.current_run_id);
  const found = selectedRunId ? store.runs.getStageRun(selectedRunId) : null;
  const run = found?.task_id === task.id ? found : null;
  if (runId !== undefined && !run) throw httpError(404, "not_found", "stage_run.not_found");
  return mode === "stage" ? buildStageContext(store, task, run, actor, includeOmitted) : buildTaskContext(store, task, mode === "full", actor);
}

function buildStageContext(
  store: FolioStore,
  task: TaskRow,
  run: StageRunRow | null,
  actor: FolioActor,
  includeOmitted: boolean,
) {
  const redactor = readRedactor(store);
  const stageId = run?.task_stage_id ?? task.current_stage_id;
  const stage = stageId ? store.workflow.getTaskStage(stageId) : null;
  const stages = store.workflow.listTaskStages(task.id);
  const hasAgentPerm = (perm: TokenPermission) =>
    actor.kind !== "agent" || actor.permissionSet.has(perm);
  const workflowDone = task.status === "done" || task.workflow_state === "completed";
  const rejectLimitReached = !workflowDone && task.auto_reject_count >= rejectHardLimit(task.max_rejects);
  const canReject = stage != null
    && stages.some(({ position, allow_agent_dispatch }) => position < stage.position && allow_agent_dispatch !== 1)
    && !rejectLimitReached
    && hasAgentPerm("workflow:write");
  const defaultReject = stage?.default_reject_position != null
    ? stages.find(({ position, allow_agent_dispatch }) => position === stage.default_reject_position && position < stage.position && allow_agent_dispatch !== 1)
    : undefined;
  const defaultRejectName = redactor.text(defaultReject?.name ?? "");
  const stageAllowsEdit = stage?.allow_agent_edit_task === 1;
  const canDispatch = Boolean(stage && stage.allow_agent_dispatch === 1 && hasAgentPerm("workflow:write"));
  const handoff = run?.handoff_json ? JSON.parse(run.handoff_json) as ModelRespawnHandoff : null;
  // createAgent can start executing before its ACK binds the replacement to the run.
  const pendingSwitch = run ? parsePendingSwitch(run.pending_switch_json) : null;
  const startingReplacement = pendingSwitch && pendingSwitch.transport !== "continue" && !run?.paseo_agent_id ? handoff : null;
  const attachments = store.collaboration.listAttachments(task.id, 50).map(({ id, filename, mime_type, size_bytes, created_at }) => ({
    id, filename, mimeType: mime_type, sizeBytes: size_bytes, createdAt: created_at,
  }));
  const attachmentsTotal = store.collaboration.countAttachments(task.id);
  const attachmentsOmitted = attachmentsTotal - attachments.length;
  const linkRows = store.tasks.listTaskLinks(task.id);
  const { parents, childProgress } = summarizeTaskHierarchy(store, task.id, linkRows);
  const links = linkRows.map((row) => {
    const { id, sourceTaskId, targetTaskId, relation, unlockStageId, unlockStageName, peer } = redactContextLink(presentTaskLink(store, row, task.id), redactor);
    const { id: peerId, title, projectName, status, workflowState, currentStageName, taskTypeId, taskType } = peer;
    return {
      id, sourceTaskId, targetTaskId, relation, unlockStageId, unlockStageName,
      peer: { id: peerId, title, projectName, status, workflowState, currentStageName, taskTypeId, taskType },
      peerAttachmentsCount: countLinkedAttachments(store, peerId),
    };
  });
  const hasLinkedAttachments = links.some((link) => link.peerAttachmentsCount > 0);
  const hasAttachments = attachmentsTotal > 0 || hasLinkedAttachments;
  const external = run?.external_session === 1;
  const inject = !external && (!run?.connection_id || store.connections.getConnection(run.connection_id)?.inject_folio_mcp !== 0);
  const canEditTask = stageAllowsEdit && inject && hasAgentPerm("tasks:write");
  const { omitPrompt, fields: promptFields, runPromptFields } = stagePromptContext(store, task, stage, run, includeOmitted, redactor);
  const bodyUnchanged = Boolean(
    run
    && run.kind === "agent"
    && !external
    && run.reused_body_hash != null
    && run.reused_body_hash === taskBodyHash(task),
  );
  const omitDescription = bodyUnchanged && !includeOmitted && task.description.trim() !== "";
  const omitAcceptance = bodyUnchanged && !includeOmitted && task.acceptance_criteria.trim() !== "";
  const hasOmittedFields = omitPrompt || omitDescription || omitAcceptance;
  const deliveryGuidance = canDispatch
    ? "Complete this dispatch stage by calling dispatch_task after inspecting get_dispatch_context; do not call deliver_stage."
    : inject
      ? "When finished, call deliver_stage with a delivery summary. Omit stageRunId or use this run's ID, never an old run ID. Only the current open run can be delivered. Human-only stages require authorization."
      : "Writing a delivery summary in your reply does not deliver this stage or advance the workflow. Call deliver_stage with the current taskId and stageRunId, or stop without claiming delivery.";
  const rejectGuidance = rejectLimitReached
    ? "Automatic send-backs have reached the hard limit. Leave the decision to a human."
    : !inject
      ? canReject
        ? "Call reject_stage with the current stageId, targetStageId, expectedRunId, and a reason, or leave the blocker for a human in Folio."
        : "There is no earlier stage to send this task back to."
      : canReject
        ? `With a stage token, call reject_stage with a reason to send work back to an earlier stage only. ${defaultReject ? `Omitting targetStageId sends the task back to "${defaultRejectName}".` : "Supply targetStageId."} Once the hard limit is reached, further automatic send-backs are blocked and handed to a human. Admins must supply the current stageId and expectedRunId.`
        : "A stage token cannot send this task back because there is no earlier stage.";
  const editGuidance = canEditTask
    ? "Use the current stage token to call update_task and edit the task requirements. A reason is required and changes are recorded automatically."
    : stageAllowsEdit && !inject
      ? "This run did not inject a stage token, so you cannot call update_task on the audited stage-token path. Do not assume you have stage-token edit rights."
      : null;
  const attachmentsReadMore = hasAttachments
    ? "Download raw bytes with Authorization: Bearer <token>; no Folio CLI or local site is needed. "
      + "GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}."
      + (hasLinkedAttachments ? " Linked task (stage token): GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}." : "")
      + " Encode each ID as a path segment."
      + (attachmentsOmitted > 0 ? " Use mode=full to list all attachments." : "")
    : null;
  const canSubmitSetupProposal = Boolean(stage?.allow_agent_submit_setup_proposal === 1 && hasAgentPerm("workflow:write"));
  const evSummary = evidenceSummary(store, task.id);
  const stageRoleName = stage?.role_id ? store.roles.getRole(stage.role_id)?.name ?? null : null;
  const reviewBrief = buildStageContextReviewBrief(store, task.id, stageId, redactor);
  return {
    task: {
      id: task.id, projectId: task.project_id, projectName: redactor.text(task.project_name ?? ""), title: redactor.text(task.title),
      ...(omitDescription
        ? { descriptionInSession: true, descriptionLength: task.description.length }
        : { description: redactor.text(task.description) }),
      ...(omitAcceptance
        ? { acceptanceCriteriaInSession: true, acceptanceCriteriaLength: task.acceptance_criteria.length }
        : { acceptanceCriteria: redactor.text(task.acceptance_criteria) }),
      priority: task.priority,
      taskTypeId: task.task_type_id ?? null,
      taskType: presentTaskTypeRefFromTask(task),
      status: task.status, workflowState: task.workflow_state,
      currentStageId: task.current_stage_id, currentRunId: task.current_run_id,
      maxRejects: task.max_rejects, autoRejectCount: task.auto_reject_count, nextAction: redactor.text(task.next_action),
      external: { ref: task.external_ref, url: task.external_url, sourceId: task.external_source_id },
    },
    currentRun: run ? {
      id: run.id, taskStageId: run.task_stage_id, stageName: stage ? redactor.text(stage.name) : run.task_stage_id,
      attempt: run.attempt, kind: run.kind, status: run.status, startedAt: run.started_at,
      provider: startingReplacement?.toProvider ?? run.provider,
      candidateIndex: startingReplacement?.toCandidateIndex ?? run.candidate_index,
      roleId: run.role_id ?? null,
      roleName: run.role_name ?? null,
      roleVersion: run.role_version ?? null,
      rolePromptDelivery: run.role_prompt_delivery ?? null,
      ...runPromptFields,
    } : null,
    currentStage: stage ? {
      id: stage.id, position: stage.position, name: redactor.text(stage.name), kind: stage.kind,
      roleId: stage.role_id ?? null,
      roleName: stageRoleName,
      ...promptFields,
      autoAdvance: stage.auto_advance === 1,
      allowAgentEditTask: stageAllowsEdit, defaultRejectPosition: stage.default_reject_position,
      allowAgentSpawnTasks: stage.allow_agent_spawn_tasks === 1,
      allowAgentEditFutureStages: stage.allow_agent_edit_future_stages === 1,
      allowAgentSubmitSetupProposal: stage.allow_agent_submit_setup_proposal === 1,
      allowAgentDispatch: stage.allow_agent_dispatch === 1,
    } : null,
    stagesSummary: stages.map(({ id, position, name, kind, status }) => ({ id, position, name: redactor.text(name), kind, status })),
    rules: {
      folioMcpInjected: inject,
      deliverableStatuses: Object.keys(OPEN_RUN),
      deliveryGuidance,
      canReject,
      defaultRejectStage: defaultReject ? { id: defaultReject.id, name: defaultRejectName, position: defaultReject.position } : null,
      autoRejectCount: task.auto_reject_count,
      maxRejects: task.max_rejects,
      hardRejectLimit: rejectHardLimit(task.max_rejects),
      rejectLimitGuidance: rejectLimitGuidance(task, inject, canReject) || null,
      rejectGuidance,
      canEditTask,
      editableFields: canEditTask ? ["title", "description", "acceptanceCriteria"] : [],
      editGuidance,
      canEditFutureStages: Boolean(stage && stage.allow_agent_edit_future_stages === 1 && inject && hasAgentPerm("workflow:write")),
      canSubmitSetupProposal,
      setupProposalGuidance: canSubmitSetupProposal
        ? "Call get_setup_context and list_setup_history, then submit_setup_proposal for human confirmation; read session bodies only if the task allows it and do not create settings directly."
        : null,
      canDispatch,
      dispatchGuidance: canDispatch
        ? "Inspect projects, hosts, and templates with get_dispatch_context, then route once with dispatch_task; ask via add_comment and stop if core information is missing."
        : null,
      availableActions: workflowAvailableActions(store, actor, task),
    },
    setupProposal: setupProposalSummary(store.setupProposals.latestSetupProposal(task.id)),
    reviewBrief,
    rejection: run?.rejection_json ? redactStageRejection(JSON.parse(run.rejection_json) as StageRejection, redactor) : null,
    handoff: handoff ? redactModelRespawnHandoff(handoff, redactor) : null,
    commentContext: buildStageCommentContext(store, task.id, stageId, redactor),
    historySummary: store.runs.taskHistoryCounts(task.id),
    evidenceSummary: evSummary,
    readMore: {
      comments: "get_task_comments", runs: "get_stage_runs", linkedTask: LINKED_TASK_GUIDANCE,
      ...(reviewBrief ? { brief: "get_review_brief" } : {}),
      ...(evSummary.total > 0 ? { evidences: "Use mode=full or GET /api/agent/v1/tasks/{taskId}/evidences to read evidence." } : {}),
      ...(attachmentsReadMore ? { attachments: attachmentsReadMore } : {}),
      ...(hasOmittedFields ? { omitted: omitPrompt && run ? omittedStagePromptGuidance(run.id) : "Re-read omitted prompt or task body fields with includeOmitted=true (mode=stage) or mode=full." } : {}),
    },
    attachments, attachmentsTotal, attachmentsOmitted,
    artifacts: store.collaboration.listArtifacts(task.id).map(({ id, label, href }) => ({ id, label: redactor.text(label), href })),
    links,
    parents: parents.map((parent) => redactTaskParent(parent, redactor)),
    childProgress,
  };
}

function buildTaskContext(store: FolioStore, task: TaskRow, full: boolean, actor: FolioActor, linkedFrom?: { taskId: string; allowEvidence: boolean }) {
  const taskId = task.id;
  const redactor = readRedactor(store);
  const source = task.external_source_id ? store.events.getEventSource(task.external_source_id) : null;
  const allCommentRows = store.collaboration.listComments(taskId);
  const commentRows = linkedFrom ? allCommentRows.filter(isLinkedCommentVisible) : allCommentRows;
  const privacy = linkedFrom ? linkedHistoryPrivacy(store, taskId) : undefined;
  const hiddenAttachments = privacy?.attachmentIds;
  const visibleAttachments = hiddenAttachments ? linkedAttachments(store, taskId, hiddenAttachments) : undefined;
  const runRows = store.runs.listStageRuns(taskId);
  const stages = store.workflow.listTaskStages(taskId);
  const comments = selectContextComments(commentRows, PROMPT_HISTORY_LIMIT).map((row) => commentView(store, row, false, redactor, privacy));
  const runs = runRows.slice(-PROMPT_HISTORY_LIMIT).map((row) => namedRun(store, row, false, redactor));
  const linkRows = store.tasks.listTaskLinks(taskId);
  const hierarchy = linkedFrom ? null : summarizeTaskHierarchy(store, taskId, linkRows);
  const linkedCommentsReadMore = linkedFrom && [
    `get_task_comments with ${JSON.stringify({ taskId: linkedFrom.taskId, linkedTaskId: taskId })}.`,
    "These are selected previews (up to 20, 200 UTF-16 code units each before an ellipsis; truncated flags shortened text). Add commentId for one redacted full body.",
    "To find a comment, start the separate preview list without beforeId or full, then use only that list's nextBeforeId as beforeId. Do not page from a selected preview ID.",
  ].join(" ");
  const context = {
    task: redactContextTask(presentTask(task), redactor),
    ...(linkedFrom ? {} : { rules: { availableActions: workflowAvailableActions(store, actor, task) } }),
    stages: redactContextStages(presentTaskStages(store, stages, {
      includeSharedPrompt: full && !linkedFrom,
      redactResources: !(actor.kind === "agent" && actor.permissionSet.has("config:read")),
    }), redactor),
    runs,
    comments,
    commentsMeta: historyMeta(commentRows.length, comments),
    runsMeta: historyMeta(runRows.length, runs),
    ...(linkedCommentsReadMore ? { readMore: { comments: linkedCommentsReadMore } } : {}),
    attachments: (visibleAttachments
      ? (full ? visibleAttachments : visibleAttachments.slice(0, DEFAULT_CONTEXT_ATTACHMENTS))
      : store.collaboration.listAttachments(taskId, full ? -1 : DEFAULT_CONTEXT_ATTACHMENTS)).map(presentAttachment),
    artifacts: store.collaboration.listArtifacts(taskId).map((row) => ({ ...presentArtifact(row), label: redactor.text(row.label) })),
    links: linkRows
      .filter((row) => !linkedFrom || row.source_task_id === linkedFrom.taskId || row.target_task_id === linkedFrom.taskId)
      .map((row) => {
        const link = redactContextLink(presentTaskLink(store, row, taskId), redactor);
        if (linkedFrom) return link; // Do not embed more task details in a one-hop view.
        const peerId = link.peer.id;
        const latest = store.runs.listStageRuns(peerId).reverse().find((run) => run.status === "delivered");
        const delivery = redactor.nullable(latest?.delivery_summary ?? null);
        if (full) return { ...link, latestDelivery: delivery, peerAttachments: linkedAttachments(store, peerId).map(presentAttachment) };
        const preview = fieldPreview(delivery, false);
        const count = countLinkedAttachments(store, peerId);
        return {
          ...link, latestDelivery: preview.text, latestDeliveryTruncated: preview.truncated,
          latestDeliveryLength: preview.length, latestDeliveryRunId: latest?.id ?? null,
          peerAttachments: [], peerAttachmentsCount: count, peerAttachmentsOmitted: count,
        };
      }),
    external: {
      ref: task.external_ref,
      url: task.external_url,
      sourceId: task.external_source_id,
      sourceType: source?.source_type ?? null,
      sourceName: source?.name ?? null,
    },
    ...(hierarchy ? { parents: hierarchy.parents.map((parent) => redactTaskParent(parent, redactor)), childProgress: hierarchy.childProgress } : {}),
  };
  if (full) {
    const costSummary = summarizeTaskCost(task, runRows, [...stages, ...store.workflow.listArchivedTaskStages(taskId)], new Date());
    const window = costSummary.contextWindow;
    if (window && window.stageName !== runRows.find((run) => run.id === window.runId)?.task_stage_id) {
      window.stageName = redactor.text(window.stageName);
    }
    if (linkedFrom && !linkedFrom.allowEvidence) return { ...context, costSummary };
    const evidences = listEvidence(store, taskId);
    if (hiddenAttachments) for (const evidence of evidences) {
      evidence.attachmentIds = evidence.attachmentIds.filter((id) => !hiddenAttachments.has(id));
    }
    return { ...context, costSummary, evidences: redactEvidenceList(evidences, redactor), acceptanceChecklist: redactAcceptanceChecklist(buildChecklist(store, task, evidences), redactor) };
  }
  const current = runRows.find(({ id }) => id === task.current_run_id);
  const currentRun = current ? { id: current.id, status: current.status, taskStageId: current.task_stage_id } : null;
  return boundTaskContext();

  function boundTaskContext() {
    const attachmentTotal = visibleAttachments?.length ?? store.collaboration.countAttachments(taskId);
    const activeStageId = context.task.currentStageId;
    const fullStages = context.stages.map((stage) => {
      const { promptTemplate, modelCandidates } = stage;
      const preview = stage.id === activeStageId ? null : previewText(promptTemplate);
      const omitModels = jsonBytes(modelCandidates) > STAGE_CANDIDATES_BYTES;
      return {
        ...stage,
        ...(preview?.truncated ? { promptTemplate: preview.text, promptTemplateTruncated: true, promptTemplateLength: preview.length } : {}),
        ...(omitModels ? { modelCandidates: [], modelCandidatesOmitted: modelCandidates.length } : {}),
      };
    });
    const task = context.task;
    const trimmedFields: Array<{ field: string; length: number }> = [];
    let parentsTrimmed = false;
    let compact = false;
    let capLabels = false;
    let pinned = currentRun && !context.runs.some(({ id }) => id === currentRun.id) ? currentRun : null;
    if (pinned) context.runs.shift(); // Keep the 20-entry cap with an out-of-window current run.
    const artifactTotal = context.artifacts.length;
    const linkTotal = context.links.length;
    const readMore = {
      full: linkedFrom
        ? { tool: "get_linked_task", taskId: linkedFrom.taskId, linkedTaskId: task.id, mode: "full" }
        : { tool: "get_task_context", taskId: task.id, mode: "full" },
      comments: linkedCommentsReadMore || "get_task_comments: commentId for original text; beforeId=commentsMeta.nextBeforeId, or omit beforeId when null.",
      ...(linkedFrom ? {} : {
        runs: "get_stage_runs: runId for original text; beforeId=runsMeta.nextBeforeId, or omit beforeId when null. De-duplicate the pinned current run by id.",
        linkedTask: `${LINKED_TASK_GUIDANCE} For a link's full latestDelivery summary, use readMore.full here.`,
      }),
      attachments: "Use readMore.full to list visible attachments, then download by id via the existing attachment HTTP route.",
    };
    const snapshot = () => {
      const runs = pinned ? [{ ...pinned, truncated: true }, ...context.runs] : context.runs;
      const commentsMeta = linkedFrom ? historyMeta(context.commentsMeta.total, context.comments) : contextHistoryMeta(context.commentsMeta.total, context.comments);
      const runsMeta = contextHistoryMeta(context.runsMeta.total, runs, context.runs[0]?.id ?? null);
      const attachmentsMeta = collectionMeta(attachmentTotal, context.attachments.length);
      const artifactsMeta = collectionMeta(artifactTotal, context.artifacts.length);
      const linksMeta = collectionMeta(linkTotal, context.links.length);
      const stages = compact ? fullStages.map(({ id, position, name, kind, status, autoAdvance, allowAgentEditTask, allowAgentSpawnTasks, allowAgentDispatch, promptTemplate, promptTemplateTruncated, promptTemplateLength }) => {
        const label = capLabels ? truncateJsonBytes(name, 240) : name;
        return {
          id, position, name: label, kind, status, autoAdvance, allowAgentEditTask, allowAgentSpawnTasks, allowAgentDispatch,
          ...(label === name ? {} : { nameTruncated: true, nameLength: name.length }),
          ...(id === activeStageId || !promptTemplate
            ? { promptTemplate, promptTemplateTruncated, promptTemplateLength }
            : { promptTemplateTruncated: true, promptTemplateLength: promptTemplateLength ?? promptTemplate.length }),
        };
      }) : fullStages;
      const { id, projectId, projectName, title, description, acceptanceCriteria, priority, taskTypeId, taskType, status, workflowState, currentStageId, currentRunId } = task;
      return {
        ...context,
        task: compact ? { id, projectId, projectName, title, description, acceptanceCriteria, priority, taskTypeId, taskType, status, workflowState, currentStageId, currentRunId } : task,
        stages, runs, currentRun, commentsMeta, runsMeta, attachmentsMeta,
        external: compact ? { ref: null, url: "", sourceId: null, sourceType: null, sourceName: null } : context.external,
        contextMeta: {
          mode: "default", budgetBytes: DEFAULT_CONTEXT_BYTES,
          truncated: compact || parentsTrimmed || !!trimmedFields.length || !!pinned
            || [commentsMeta, runsMeta, attachmentsMeta, artifactsMeta, linksMeta].some(({ hasMore }) => hasMore)
            || commentsMeta.truncatedCount > 0 || runsMeta.truncatedCount > 0
            || fullStages.some((stage) => stage.promptTemplateTruncated || stage.modelCandidatesOmitted)
            || context.links.some((link) => "latestDeliveryTruncated" in link && (link.latestDeliveryTruncated || link.peerAttachmentsOmitted > 0)),
          truncatedFields: trimmedFields, ...(compact ? { navigationOnly: true } : {}),
          ...(stages.length < context.stages.length ? { stagesMeta: collectionMeta(context.stages.length, stages.length) } : {}),
          ...(pinned ? { pinnedCurrentRunId: pinned.id } : {}), artifactsMeta, linksMeta,
        },
        readMore,
      };
    };
    let result = snapshot();
    let excess = jsonBytes(result) - DEFAULT_CONTEXT_BYTES;
    const refresh = () => {
      result = snapshot();
      excess = jsonBytes(result) - DEFAULT_CONTEXT_BYTES;
    };
    while (excess > 0 && (context.comments.length || context.runs.length)) {
      // Account for removed entries before reserializing the whole view; refresh also counts metadata changes.
      do {
        // Remove oldest entries from the longer suffix; the other list can still provide a cursor.
        if (context.comments.length >= context.runs.length) {
          const removeAt = lowestPriorityCommentIndex(context.comments);
          const [removed] = context.comments.splice(removeAt, 1);
          excess -= jsonBytes(removed!);
        } else {
          const removed = context.runs.shift()!;
          excess -= jsonBytes(removed);
          if (currentRun && removed.id === currentRun.id) {
            pinned = currentRun;
            excess += jsonBytes({ ...pinned, truncated: true });
          }
        }
      } while (excess > 0 && (context.comments.length || context.runs.length));
      refresh();
    }
    for (const items of [context.attachments, context.artifacts, context.links, context.parents]) {
      if (excess <= 0) break;
      if (!items?.length) continue;
      if (items === context.attachments) {
        do { excess -= jsonBytes(items.pop()!); } while (excess > 0 && items.length);
      } else {
        parentsTrimmed ||= items === context.parents;
        items.length = 0;
      }
      refresh();
    }
    if (excess <= 0) return result;
    compact = true;
    refresh();
    for (const fields of [["description", "acceptanceCriteria"], ["title", "projectName"]] as const) {
      if (excess <= 0) return result;
      capLabels = fields[0] === "title";
      for (const field of fields) {
        const original = task[field];
        const text = capLabels ? truncateJsonBytes(original, 240) : previewText(original).text;
        if (text !== original) trimmedFields.push({ field: `task.${field}`, length: original.length });
        task[field] = text;
      }
      const stage = capLabels ? undefined : fullStages.find(({ id }) => id === activeStageId);
      const prompt = stage && previewText(stage.promptTemplate);
      if (stage && prompt?.truncated) {
        trimmedFields.push({ field: "currentStage.promptTemplate", length: prompt.length });
        Object.assign(stage, { promptTemplate: prompt.text, promptTemplateTruncated: true, promptTemplateLength: prompt.length });
      }
      refresh();
    }
    let tail = fullStages.length;
    while (excess > 0 && tail > 0) {
      do {
        const stage = result.stages[--tail]!;
        if (stage.id === activeStageId) continue;
        excess -= jsonBytes(stage) + 1;
        fullStages.splice(tail, 1);
      } while (excess > 0 && tail > 0);
      refresh();
    }
    return result;
  }
}

export function readTaskComments(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  query: {
    linkedTaskId?: unknown; commentId?: unknown; limit?: unknown; beforeId?: unknown; full?: unknown;
    kind?: unknown; status?: unknown; scope?: unknown; onlyOpen?: unknown;
  },
) {
  const linkedTaskId = optionalRequiredText(query.linkedTaskId, "linkedTaskId");
  const linked = linkedTaskId !== undefined;
  const task = linked ? requireLinkedTaskAccess(store, actor, taskId, linkedTaskId) : requireTaskAccess(store, taskId, actor);
  if (!linked && actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const commentId = optionalRequiredText(query.commentId, "id ");
  if (commentId) {
    const row = store.collaboration.getComment(commentId);
    if (!row || row.task_id !== task.id || (linked && !isLinkedCommentVisible(row))) {
      throw httpError(404, "not_found", "comment.not_found");
    }
    return { comment: commentView(store, row, true, readRedactor(store), linked ? linkedHistoryPrivacy(store, task.id) : undefined) };
  }
  if (linked && historyFull(query.full)) throw httpError(400, "bad_field", "agent.linked_comments_preview_only");
  const kind = parseEnumFilter(query.kind, isCommentKind, "comment.kind_invalid");
  const status = parseEnumFilter(query.status, isCommentStatus, "comment.status_invalid");
  const scope = parseEnumFilter(query.scope, isCommentScope, "comment.scope_invalid");
  const onlyOpen = parseOnlyOpenFilter(query.onlyOpen);
  const rows = store.collaboration.listComments(task.id).filter((row) => {
    if (linked && !isLinkedCommentVisible(row)) return false;
    if (kind !== undefined && (row.kind ?? "note") !== kind) return false;
    if (status !== undefined && (row.status ?? null) !== status) return false;
    if (scope !== undefined && (row.scope ?? "task") !== scope) return false;
    if (onlyOpen === true && (row.status ?? null) !== "open" && !commentHasOpenItems(row)) return false;
    return true;
  });
  const page = pageAscending(rows, optionalRequiredText(query.beforeId, "id "), historyLimit(query.limit));
  if (page.missingCursor) throw httpError(404, "not_found", "comment.not_found");
  const full = !linked && historyFull(query.full);
  const redactor = readRedactor(store);
  const privacy = linked && page.page.length ? linkedHistoryPrivacy(store, task.id) : undefined;
  return {
    comments: page.page.map((row) => commentView(store, row, full, redactor, privacy)),
    total: page.total,
    hasMore: page.hasMore,
    nextBeforeId: page.nextBeforeId,
  };
}

function parseEnumFilter<T extends string>(value: unknown, isValid: (value: string) => value is T, key: Parameters<typeof httpError>[2]): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isValid(value)) throw httpError(400, "bad_field", key);
  return value;
}

function parseOnlyOpenFilter(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === "true" || value === "1") return true;
  if (value === false || value === "false" || value === "0") return false;
  throw httpError(400, "bad_field", "comment.only_open_boolean");
}

export function readStageRuns(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  query: { runId?: unknown; limit?: unknown; beforeId?: unknown; full?: unknown },
) {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  const redactor = readRedactor(store);
  const runId = optionalRequiredText(query.runId, "id ");
  if (runId) {
    const row = store.runs.getStageRun(runId);
    if (!row || row.task_id !== task.id) throw httpError(404, "not_found", "stage_run.not_found");
    return { run: namedRun(store, row, true, redactor) };
  }
  const rows = store.runs.listStageRuns(task.id);
  const page = pageAscending(rows, optionalRequiredText(query.beforeId, "id "), historyLimit(query.limit));
  if (page.missingCursor) throw httpError(404, "not_found", "stage_run.not_found");
  const full = historyFull(query.full);
  return {
    runs: page.page.map((row) => namedRun(store, row, full, redactor)),
    total: page.total,
    hasMore: page.hasMore,
    nextBeforeId: page.nextBeforeId,
  };
}

export function linkedTaskContext(store: FolioStore, actor: FolioActor, taskId: string, linkedTaskId: string, mode?: unknown) {
  const task = requireLinkedTaskAccess(store, actor, taskId, linkedTaskId);
  if (mode !== undefined && mode !== "full") throw httpError(400, "bad_field", "agent.mode_full");
  return buildTaskContext(store, task, mode === "full", actor, { taskId, allowEvidence: actor.kind !== "run" });
}

export function addTaskComment(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  input: unknown,
  knownSecrets: readonly string[] = [],
  contextHeaders?: StageContextHeaders,
): { comment: CommentRow; replay: boolean } {
  const task = requireTaskAccess(store, taskId, actor);
  const record: Record<string, unknown> = typeof input === "string" ? { body: input } : input && typeof input === "object" && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) } : (() => { throw httpError(400, "bad_field", "body.not_object"); })();
  const result = store.transaction(() => {
    const currentTask = store.tasks.getTask(task.id);
    if (!currentTask) throw httpError(404, "not_found", "task.not_found");
    assertTaskNotClosed(currentTask);
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    const attribution = resolveStageAttribution(store, actor, task, record, {
      surface: "comment",
      headers: contextHeaders,
    });
    const stage = attribution.run ? store.workflow.getTaskStage(attribution.run.task_stage_id) : null;
    if (attribution.run?.driver_type === "webhook") {
      return createTaskComment(store, task.id, { kind: "agent", name: actor.name, stageRunId: attribution.stageRunId,
        defaultStageId: attribution.defaultStageId }, protectWebhookCapabilityWrite(store, attribution.run.id, record), { idempotencyKey: record.idempotencyKey });
    } else if (stage?.allow_agent_submit_setup_proposal === 1 || stage?.allow_agent_dispatch === 1) {
      redactCommentInputRecord(record, knownSecrets);
    }
    return createTaskComment(store, task.id, {
      kind: "agent",
      name: actor.name,
      stageRunId: attribution.stageRunId,
      defaultStageId: attribution.defaultStageId,
    }, record, { idempotencyKey: record.idempotencyKey });
  });
  if (!result.replay) publishComment(result.row);
  return { comment: result.row, replay: result.replay };
}

export function updateCommentStatusForActor(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  commentId: string,
  input: unknown,
): CommentRow {
  const task = requireTaskAccess(store, taskId, actor);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw httpError(400, "bad_field", "body.not_object");
  const record = input as Record<string, unknown>;
  return store.transaction(() => {
    const currentTask = store.tasks.getTask(task.id);
    if (!currentTask) throw httpError(404, "not_found", "task.not_found");
    assertTaskNotClosed(currentTask);
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    const run = actor.kind === "run" ? store.runs.getStageRun(actor.stageRunId) : null;
    return updateTaskComment(store, task.id, commentId, {
      kind: "agent",
      name: actor.name,
      stageRunId: actor.kind === "run" ? actor.stageRunId : null,
      defaultStageId: run?.task_stage_id ?? null,
    }, record);
  });
}

export function addEvidenceForActor(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  body: Record<string, unknown>,
  contextHeaders?: StageContextHeaders,
) {
  return store.transaction(() => {
    const task = requireTaskAccess(store, taskId, actor);
    assertTaskNotClosed(task);
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    const attribution = resolveStageAttribution(store, actor, task, body, {
      surface: "evidence",
      headers: contextHeaders,
    });
    const redactor = readRedactor(store);
    return { evidence: redactEvidence(insertEvidence(store, task, actor.name, attribution.stageRunId, body, redactor.secrets), redactor) };
  });
}

function deliveryTextInput(
  store: FolioStore,
  run: StageRunRow | null,
  body: Record<string, unknown>,
): { summary: unknown; nextAction: unknown } {
  if (run?.driver_type !== "webhook") {
    const secrets = store.knownSecrets();
    return {
      summary: typeof body.summary === "string" ? redactSensitiveText(body.summary, secrets) : body.summary,
      nextAction: typeof body.nextAction === "string" ? redactSensitiveText(body.nextAction, secrets) : body.nextAction,
    };
  }
  const selected: { summary?: string; nextAction?: string } = {};
  if (typeof body.summary === "string") selected.summary = body.summary;
  if (typeof body.nextAction === "string") selected.nextAction = body.nextAction;
  if (Object.keys(selected).length === 0) return { summary: body.summary, nextAction: body.nextAction };
  const redacted = redactWebhookRunWrite(store, run, selected);
  return {
    summary: typeof body.summary === "string" && typeof redacted.summary === "string" ? redacted.summary : body.summary,
    nextAction: typeof body.nextAction === "string" && typeof redacted.nextAction === "string" ? redacted.nextAction : body.nextAction,
  };
}

function parseDeliveryText(store: FolioStore, run: StageRunRow | null, body: Record<string, unknown>) {
  const input = deliveryTextInput(store, run, body);
  return {
    summary: input.summary === undefined ? "" : text(input.summary, "交付摘要", 0, 20000),
    nextAction: optionalNextAction(input.nextAction),
  };
}

export async function deliverForActor(
  store: FolioStore,
  engine: WorkflowEngine,
  actor: FolioActor,
  taskId: string,
  body: Record<string, unknown>,
  responseFinished?: Promise<boolean>,
  knownSecrets: readonly string[] = [],
  defaultedStageRun?: StageRunRow | null,
): Promise<TaskRow> {
  const task = requireTaskAccess(store, taskId, actor);
  if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
  assertTaskNotClosed(task);
  if (actor.kind === "run") {
    const requested = typeof body.stageRunId === "string" && body.stageRunId.trim() ? body.stageRunId.trim() : undefined;
    if (requested && requested !== actor.stageRunId) throw httpError(403, "forbidden", "agent.stage_token_deliver");
    const run = store.runs.getStageRun(actor.stageRunId);
    const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
    const { summary, nextAction } = parseDeliveryText(store, run, body);
    const parsedBrief = body.brief === undefined ? null : parseInformationalDeliveryBrief(store, run, body.brief, task, stage, knownSecrets);
    await engine.deliverStage(task.id, actor.stageRunId, { kind: "agent", name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId }, {
      summary, nextAction, responseFinished,
      ...(parsedBrief ? { onDeliveredInTx: (ctx) => { recordInformationalDeliveryBriefInTx(store, ctx, { type: "agent", name: actor.name }, parsedBrief); } } : {}),
    });
    return store.tasks.getTask(task.id) ?? task;
  }
  const { stageRunId: requested, expectedRunId } = resolveDefaultedStageRunForWrite(store, task, body.stageRunId, defaultedStageRun);
  const run = requested ? store.runs.getStageRun(requested) : activeRun(store, task.id);
  if (!run || run.task_id !== task.id) throw httpError(404, "not_found", "stage_run.not_found");
  const stage = store.workflow.getTaskStage(run.task_stage_id);
  const { summary, nextAction } = parseDeliveryText(store, run, body);
  const parsedBrief = body.brief === undefined ? null : parseInformationalDeliveryBrief(store, run, body.brief, task, stage, knownSecrets);
  try {
    await engine.deliverStage(task.id, run.id, {
      kind: "agent",
      name: actor.name,
      stageRunId: run.id,
      allowWorkflowAdmin: true,
      allowHumanStage: actor.canApproveHumanStages,
      allowTasksAccept: actor.permissionSet.has("tasks:accept"),
      tokenPermissions: actor.permissionSet,
    }, {
      summary, nextAction, expectedRunId, responseFinished,
      ...(parsedBrief ? { onDeliveredInTx: (ctx) => { recordInformationalDeliveryBriefInTx(store, ctx, { type: "agent", name: actor.name }, parsedBrief); } } : {}),
    });
  } catch (error) {
    if (requested && task.current_run_id === run.id && error instanceof HttpError && error.code === "paseo_unreachable") {
      engine.noteOutageDeliveryBlocked(run.id);
    }
    throw error;
  }
  return store.tasks.getTask(task.id) ?? task;
}

function activeRun(store: FolioStore, taskId: string, stageId?: string) {
  return store.runs.listStageRuns(taskId).filter((run) => (!stageId || run.task_stage_id === stageId) && OPEN_RUN[run.status] === true).at(-1) ?? null;
}

function historyMeta(total: number, shown: Array<{ truncated: boolean }>) {
  return {
    ...collectionMeta(total, shown.length),
    truncatedCount: shown.filter((item) => item.truncated).length,
  };
}

function collectionMeta(total: number, shown: number) {
  return { total, shown, omitted: total - shown, hasMore: shown < total };
}

function contextHistoryMeta(total: number, shown: Array<{ id: string; truncated: boolean }>, earliest = shown[0]?.id ?? null) {
  const meta = historyMeta(total, shown);
  return { ...meta, nextBeforeId: meta.hasMore ? earliest : null };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function historyLimit(value: unknown): number {
  if (value === undefined) return PROMPT_HISTORY_LIMIT;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100) return value;
  if (typeof value === "string" && /^(?:[1-9]\d?|100)$/.test(value)) return Number(value);
  throw httpError(400, "bad_field", "agent.limit_range");
}

function historyFull(value: unknown): boolean {
  if (value === undefined || value === null || value === "" || value === false || value === "false" || value === "0") return false;
  if (value === true || value === "true" || value === "1") return true;
  throw httpError(400, "bad_field", "agent.full_boolean");
}

function parseIncludeOmitted(value: unknown): boolean {
  if (value === undefined || value === false || value === "false" || value === "0") return false;
  if (value === true || value === "true" || value === "1") return true;
  throw httpError(400, "bad_field", "agent.include_omitted_boolean");
}

