import type { SetupProposalStatus } from "@shared/vocab.js";
import type { FolioStore } from "../store/index.js";
import type {
  InboxActivityTimeRow,
  InboxBriefRevisionSummary,
  InboxDispatchRow,
  InboxRunRow,
  InboxStageRow,
  InboxTaskRow,
} from "../store/inbox-queries.js";
import type { ReviewBriefRow } from "../store/review-briefs.js";
import type { TaskLinkRow } from "../store/tasks.js";
import type { InboxTriageState } from "../store/timeout-triage.js";
import type { StageWaitConditionRow, StageWaitRow } from "../store/workflow.js";
import { sameEndpoint } from "./ports/paseo-helpers.js";
import type { BriefSummaryPrefetch } from "./review-brief-validation.js";
import type { StageWaitLookup } from "./stage-waits.js";
import { isTaskClosed } from "./task-closure.js";
import {
  isBlockSatisfied,
  isSetupProposalOpenStatus,
  parsePendingPermissionTitles,
  UNRECONCILED_SPAWN_KIND,
  workflowAlreadyDone,
  workflowCloseBlocked,
} from "./workflow/rules.js";

export type InboxTaskLike = Omit<InboxTaskRow, "project_name"> & { project_name?: string };

export type InboxReadLookup = {
  getDispatches(taskId: string): InboxDispatchRow[];
  getRun(runId: string): InboxRunRow | null;
  getIncomingBlockLinks(taskId: string): TaskLinkRow[];
  getOutgoingBlockLinks(taskId: string): TaskLinkRow[];
  getTask(taskId: string): InboxTaskLike | null;
  getTaskStage(stageId: string): InboxStageRow | null;
  getActiveTaskStage(stageId: string): InboxStageRow | null;
  getActiveTaskStages(taskId: string): InboxStageRow[];
  getActiveStageWait(taskId: string): StageWaitRow | null;
  getStageWaitConditions(waitId: string): StageWaitConditionRow[];
  getObservedPermissions(run: InboxRunRow): string[];
  getInboxTriageState(runId: string, escalationCount: number): InboxTriageState | null;
  getPendingBrief(taskId: string, taskStageId: string | null): ReviewBriefRow | null;
  getBlockingBrief(taskId: string, taskStageId: string | null): ReviewBriefRow | null;
  getUnreconciledBody(taskId: string): string;
  getActivityTimes(taskId: string): InboxActivityTimeRow[];
  getBriefSummaryPrefetch(brief: ReviewBriefRow): BriefSummaryPrefetch | undefined;
  isSetupProposalOpen(taskId: string): boolean;
  stageWaitLookup: Partial<StageWaitLookup>;
  isBlockSatisfied(link: TaskLinkRow): boolean;
  isDeliveredFinalAcceptance(task: InboxTaskLike, stages: readonly InboxStageRow[]): boolean;
};

export type InboxBatchContext = {
  lookup: InboxReadLookup;
  tasksById: Map<string, InboxTaskRow>;
  stagesById: Map<string, InboxStageRow>;
  activeStagesByTask: Map<string, InboxStageRow[]>;
  outgoingBlocksBySource: Map<string, TaskLinkRow[]>;
  briefRevisions: Map<string, InboxBriefRevisionSummary>;
  briefAnnotationCounts: Map<string, { open: number; total: number }>;
  setupProposalStatuses: Map<string, SetupProposalStatus>;
  activityTimesByTask: Map<string, InboxActivityTimeRow[]>;
};

export function selectPendingBrief(
  briefs: readonly ReviewBriefRow[],
  taskStageId: string | null,
): ReviewBriefRow | null {
  for (const row of briefs) {
    if (row.status !== "pending_review") continue;
    if (taskStageId && row.task_stage_id !== taskStageId) continue;
    return row;
  }
  return null;
}

export function selectBlockingBrief(
  briefs: readonly ReviewBriefRow[],
  taskStageId: string | null,
): ReviewBriefRow | null {
  if (taskStageId) {
    return briefs.find((row) => row.task_stage_id === taskStageId) ?? null;
  }
  return briefs.find((row) => row.status === "pending_review") ?? briefs[0] ?? null;
}

export function createInboxBatchContext(
  store: FolioStore,
  tasks: readonly InboxTaskRow[],
  knownTasksById?: ReadonlyMap<string, InboxTaskRow>,
): InboxBatchContext {
  const tasksById = new Map<string, InboxTaskRow>(knownTasksById);
  for (const task of tasks) tasksById.set(task.id, task);

  const taskIds = tasks.map((task) => task.id);
  const dispatchesByTask = taskIds.length > 0 ? store.inbox.listDispatchesByTaskIds(taskIds) : new Map<string, InboxDispatchRow[]>();
  const runIds = tasks.map((task) => task.current_run_id).filter((id): id is string => Boolean(id));
  const runsById = runIds.length > 0 ? store.inbox.listRunsByIds(runIds) : new Map<string, InboxRunRow>();
  const liveBriefsByTask = taskIds.length > 0
    ? store.inbox.listLiveReviewBriefsByTaskIds(taskIds)
    : new Map<string, ReviewBriefRow[]>();

  // On-demand: connections & observations only for running non-unreachable, non-blocked runs.
  const obsCandidates: InboxRunRow[] = [];
  const connIds = new Set<string>();
  const waitingTaskIds: string[] = [];
  const phase1StageIds = new Set<string>();
  const siteDefaultTimeoutRunIds: string[] = [];
  const unreconciledTaskIds: string[] = [];

  for (const task of tasks) {
    const run = task.current_run_id ? runsById.get(task.current_run_id) ?? null : null;
    const unreachable = run != null
      && run.paseo_unreachable_at != null
      && (run.status === "starting" || run.status === "running");
    if (
      run != null
      && !unreachable
      && task.workflow_state !== "blocked"
      && run.status === "running"
      && run.connection_id
      && run.paseo_agent_id
    ) {
      obsCandidates.push(run);
      connIds.add(run.connection_id);
    }
    if (task.workflow_state === "waiting_dependencies") {
      waitingTaskIds.push(task.id);
    }
    if (
      !unreachable
      && task.workflow_state === "running"
      && run?.kind === "agent"
      && run.status === "running"
      && run.auto_reject_parked !== 1
      && run.timeout_escalated_at
      && run.task_stage_id === task.current_stage_id
    ) {
      phase1StageIds.add(run.task_stage_id);
      if (run.timeout_source === "site_default") siteDefaultTimeoutRunIds.push(run.id);
    }
    if (
      task.workflow_state !== "waiting_slot"
      && run?.status === "starting"
      && run.unreconciled_nonce != null
      && run.unreconciled_nonce === run.spawn_nonce
    ) {
      unreconciledTaskIds.push(task.id);
    }
  }

  const connectionsById = connIds.size > 0 ? store.inbox.listConnectionsByIds([...connIds]) : new Map();
  const obsPairs: Array<{ connectionId: string; agentId: string }> = [];
  for (const run of obsCandidates) {
    if (!run.connection_id || !run.paseo_agent_id) continue;
    if (sameEndpoint(run, connectionsById.get(run.connection_id) ?? null)) {
      obsPairs.push({ connectionId: run.connection_id, agentId: run.paseo_agent_id });
    }
  }
  const observationPayloads = obsPairs.length > 0
    ? store.inbox.listObservationsByConnectionAgents(obsPairs)
    : new Map<string, string>();
  const permissionTitlesByRun = new Map<string, string[]>();
  for (const run of obsCandidates) {
    if (!run.connection_id || !run.paseo_agent_id) continue;
    if (!sameEndpoint(run, connectionsById.get(run.connection_id) ?? null)) {
      permissionTitlesByRun.set(run.id, []);
      continue;
    }
    const payload = observationPayloads.get(`${run.connection_id}\0${run.paseo_agent_id}`);
    permissionTitlesByRun.set(run.id, payload ? parsePendingPermissionTitles(payload) : []);
  }

  // On-demand: incoming block links & active stage waits for waiting_dependencies tasks.
  let incomingBlocksByTarget = new Map<string, TaskLinkRow[]>();
  let activeWaitsByTask = new Map<string, StageWaitRow>();
  let waitConditionsByWait = new Map<string, StageWaitConditionRow[]>();
  if (waitingTaskIds.length > 0) {
    incomingBlocksByTarget = store.inbox.listIncomingBlockLinks(waitingTaskIds);
    activeWaitsByTask = store.inbox.listActiveStageWaitsByTaskIds(waitingTaskIds);
    const waitIds = [...activeWaitsByTask.values()].map((wait) => wait.id);
    if (waitIds.length > 0) {
      waitConditionsByWait = store.inbox.listStageWaitConditionsByWaitIds(waitIds);
    }
    const missingRefTaskIds = new Set<string>();
    for (const links of incomingBlocksByTarget.values()) {
      for (const link of links) {
        if (!tasksById.has(link.source_task_id)) missingRefTaskIds.add(link.source_task_id);
        if (link.unlock_stage_id) phase1StageIds.add(link.unlock_stage_id);
      }
    }
    for (const conditions of waitConditionsByWait.values()) {
      for (const condition of conditions) {
        if (!tasksById.has(condition.target_task_id)) missingRefTaskIds.add(condition.target_task_id);
        if (condition.target_stage_id) phase1StageIds.add(condition.target_stage_id);
      }
    }
    if (missingRefTaskIds.size > 0) {
      for (const [id, row] of store.inbox.listTasksByIds([...missingRefTaskIds])) {
        tasksById.set(id, row);
      }
    }
  }

  const stagesById = phase1StageIds.size > 0
    ? store.inbox.listStagesByIds([...phase1StageIds])
    : new Map<string, InboxStageRow>();
  const unreconciledBodyByTask = unreconciledTaskIds.length > 0
    ? store.inbox.listLatestActivityBodies(unreconciledTaskIds, UNRECONCILED_SPAWN_KIND)
    : new Map<string, string>();
  const triageStatesByRunEscalation = siteDefaultTimeoutRunIds.length > 0 && store.timeoutTriage
    ? store.timeoutTriage.listInboxTriageStatesByRunIds(siteDefaultTimeoutRunIds)
    : new Map<string, InboxTriageState>();

  const activeStagesByTask = new Map<string, InboxStageRow[]>();
  const outgoingBlocksBySource = new Map<string, TaskLinkRow[]>();
  const briefRevisions = new Map<string, InboxBriefRevisionSummary>();
  const briefAnnotationCounts = new Map<string, { open: number; total: number }>();
  const setupProposalStatuses = new Map<string, SetupProposalStatus>();
  const activityTimesByTask = new Map<string, InboxActivityTimeRow[]>();

  const getTask = (taskId: string) => tasksById.get(taskId) ?? null;
  const getTaskStage = (stageId: string) => stagesById.get(stageId) ?? null;
  const getActiveTaskStage = (stageId: string) => {
    const stage = stagesById.get(stageId);
    return stage?.archived_at === null ? stage : null;
  };
  const stageWaitLookup: Partial<StageWaitLookup> = {
    getTask,
    getTaskStage,
    getActiveTaskStage,
    getActiveWait: (taskId) => activeWaitsByTask.get(taskId) ?? null,
    getConditions: (waitId) => waitConditionsByWait.get(waitId) ?? [],
  };

  const lookup: InboxReadLookup = {
    getDispatches: (taskId) => dispatchesByTask.get(taskId) ?? [],
    getRun: (runId) => runsById.get(runId) ?? null,
    getIncomingBlockLinks: (taskId) => incomingBlocksByTarget.get(taskId) ?? [],
    getOutgoingBlockLinks: (taskId) => outgoingBlocksBySource.get(taskId) ?? [],
    getTask,
    getTaskStage,
    getActiveTaskStage,
    getActiveTaskStages: (taskId) => activeStagesByTask.get(taskId) ?? [],
    getActiveStageWait: (taskId) => activeWaitsByTask.get(taskId) ?? null,
    getStageWaitConditions: (waitId) => waitConditionsByWait.get(waitId) ?? [],
    getObservedPermissions: (run) => permissionTitlesByRun.get(run.id) ?? [],
    getInboxTriageState: (runId, escalationCount) => triageStatesByRunEscalation.get(`${runId}\0${escalationCount}`) ?? null,
    getPendingBrief: (taskId, taskStageId) => selectPendingBrief(liveBriefsByTask.get(taskId) ?? [], taskStageId),
    getBlockingBrief: (taskId, taskStageId) => selectBlockingBrief(liveBriefsByTask.get(taskId) ?? [], taskStageId),
    getUnreconciledBody: (taskId) => unreconciledBodyByTask.get(taskId) ?? "",
    getActivityTimes: (taskId) => activityTimesByTask.get(taskId) ?? [],
    getBriefSummaryPrefetch: (brief) => {
      const latest = briefRevisions.get(`${brief.id}\0${brief.latest_rev}`) ?? null;
      const counts = briefAnnotationCounts.get(brief.id) ?? { open: 0, total: 0 };
      const stage = brief.task_stage_id ? stagesById.get(brief.task_stage_id) ?? null : null;
      return {
        latest,
        counts,
        stageMeta: stage ? { stageName: stage.name, stagePosition: stage.position } : { stageName: null, stagePosition: null },
      };
    },
    isSetupProposalOpen: (taskId) => isSetupProposalOpenStatus(setupProposalStatuses.get(taskId)),
    stageWaitLookup,
    isBlockSatisfied: (link) => isBlockSatisfied(store, link, { getTask, getActiveTaskStage }),
    isDeliveredFinalAcceptance: (task, stages) => {
      if (isTaskClosed(task)) return false;
      if (isSetupProposalOpenStatus(setupProposalStatuses.get(task.id))) return false;
      if (selectBlockingBrief(liveBriefsByTask.get(task.id) ?? [], task.current_stage_id)) return false;
      if (stages.length === 0 || workflowAlreadyDone(task)) return false;
      if (stages.slice(0, -1).some((stage) => stage.status !== "delivered" && stage.status !== "skipped")) return false;
      return !workflowCloseBlocked(store, task);
    },
  };

  return {
    lookup,
    tasksById,
    stagesById,
    activeStagesByTask,
    outgoingBlocksBySource,
    briefRevisions,
    briefAnnotationCounts,
    setupProposalStatuses,
    activityTimesByTask,
  };
}

export function ensureCurrentStagesLoaded(
  store: FolioStore,
  ctx: InboxBatchContext,
  tasks: readonly InboxTaskRow[],
): void {
  const missing = new Set<string>();
  for (const task of tasks) {
    if (task.current_stage_id && !ctx.stagesById.has(task.current_stage_id)) {
      missing.add(task.current_stage_id);
    }
  }
  if (missing.size === 0) return;
  for (const [id, stage] of store.inbox.listStagesByIds([...missing])) {
    ctx.stagesById.set(id, stage);
  }
}

export function preloadInboxEnrichment(
  store: FolioStore,
  ctx: InboxBatchContext,
  hits: ReadonlyArray<{
    task: InboxTaskRow;
    reason: string;
    run: InboxRunRow | null;
    pendingBrief: ReviewBriefRow | null;
    activityKinds: readonly string[];
    checkDeliveredFinal: boolean;
  }>,
): void {
  if (hits.length === 0) return;
  const hitTaskIds = hits.map((hit) => hit.task.id);

  for (const [taskId, stages] of store.inbox.listActiveStagesByTaskIds(hitTaskIds)) {
    ctx.activeStagesByTask.set(taskId, stages);
    for (const stage of stages) ctx.stagesById.set(stage.id, stage);
  }

  for (const [sourceId, links] of store.inbox.listOutgoingBlockLinks(hitTaskIds)) {
    ctx.outgoingBlocksBySource.set(sourceId, links);
  }

  const missingTargetIds = new Set<string>();
  const missingStageIds = new Set<string>();
  for (const links of ctx.outgoingBlocksBySource.values()) {
    for (const link of links) {
      if (!ctx.tasksById.has(link.target_task_id)) missingTargetIds.add(link.target_task_id);
      if (link.unlock_stage_id && !ctx.stagesById.has(link.unlock_stage_id)) {
        missingStageIds.add(link.unlock_stage_id);
      }
    }
  }

  const pendingBriefs: ReviewBriefRow[] = [];
  const proposalTaskIds: string[] = [];
  const activityTaskIds: string[] = [];
  const activityKinds = new Set<string>();

  for (const hit of hits) {
    const stages = ctx.activeStagesByTask.get(hit.task.id) ?? [];
    if (hit.pendingBrief) {
      pendingBriefs.push(hit.pendingBrief);
      if (hit.pendingBrief.task_stage_id && !ctx.stagesById.has(hit.pendingBrief.task_stage_id)) {
        missingStageIds.add(hit.pendingBrief.task_stage_id);
      }
    }
    if (hit.checkDeliveredFinal && stages.at(-1)?.status === "delivered") {
      proposalTaskIds.push(hit.task.id);
    }
    let effectiveKinds = hit.activityKinds;
    if (effectiveKinds.length > 0 && hit.reason === "awaiting_review" && !hit.pendingBrief && hit.run?.auto_reject_parked !== 1) {
      const current = stages.find((stage) => stage.id === hit.task.current_stage_id) ?? null;
      const unstaged = !hit.task.template_id && stages.length === 0 && !hit.run;
      const humanOnlyWait = hit.run?.status === "waiting_human" && (current?.kind ?? hit.run.kind) === "human_only";
      if (unstaged || humanOnlyWait) effectiveKinds = [];
    }
    if (effectiveKinds.length > 0) {
      activityTaskIds.push(hit.task.id);
      for (const kind of effectiveKinds) activityKinds.add(kind);
    }
  }

  if (missingTargetIds.size > 0) {
    for (const [id, row] of store.inbox.listTasksByIds([...missingTargetIds])) {
      ctx.tasksById.set(id, row);
    }
  }
  if (missingStageIds.size > 0) {
    for (const [id, row] of store.inbox.listStagesByIds([...missingStageIds])) {
      ctx.stagesById.set(id, row);
    }
  }
  if (pendingBriefs.length > 0) {
    const pairs = pendingBriefs.map((brief) => ({ briefId: brief.id, rev: brief.latest_rev }));
    for (const [key, rev] of store.inbox.listBriefRevisionsByPairs(pairs)) {
      ctx.briefRevisions.set(key, rev);
    }
    for (const [briefId, count] of store.inbox.countBriefAnnotationsByBriefIds(pendingBriefs.map((b) => b.id))) {
      ctx.briefAnnotationCounts.set(briefId, count);
    }
  }
  if (proposalTaskIds.length > 0) {
    for (const [taskId, status] of store.inbox.listLatestSetupProposalStatuses(proposalTaskIds)) {
      ctx.setupProposalStatuses.set(taskId, status);
    }
  }
  if (activityTaskIds.length > 0 && activityKinds.size > 0) {
    for (const [taskId, rows] of store.inbox.listActivityTimesByTaskIds(activityTaskIds, [...activityKinds])) {
      ctx.activityTimesByTask.set(taskId, rows);
    }
  }
}
