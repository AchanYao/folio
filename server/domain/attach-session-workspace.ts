import path from "node:path";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { selectPendingStage } from "@shared/pending-stage.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import { HttpError, httpError } from "../errors.js";
import { effectiveWorktreeEnabled, type StartWorktree } from "../project-fields.js";
import type { ConnectionRow } from "../store/connections.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../store/tasks.js";
import type { WorkflowStageRow } from "../store/templates.js";
import type { TaskStageRow } from "../store/workflow.js";
import { resolveServerId, sameEndpoint } from "./ports/paseo-helpers.js";
import { evaluateUnifiedAdmission, type AdmissionEligibility } from "./resource-pools/admission.js";
import { assertStagePoolsValidForTask } from "./resource-pools/guards.js";
import { isTaskClosed } from "./task-closure.js";
import { isBlockSatisfied, type WorkflowActor } from "./workflow/rules.js";

const OPEN_STATUS: Record<string, true> = {
  starting: true, running: true, waiting_human: true, waiting_timer: true, awaiting_delivery: true,
};

export type TargetPlan =
  | { kind: "existing"; stageId: string; targetPosition: number; currentPosition: number; stageSignature: string; expectedConnectionId: string | null }
  | { kind: "template"; templateId: string; templateStageId: string; targetPosition: number; stages: WorkflowStageRow[]; expectedConnectionId: string | null };

export function assertCanAttach(actor: WorkflowActor): void {
  if (actor.kind === "human" || (actor.kind === "agent" && actor.allowWorkflowAdmin === true && !actor.stageRunId)) return;
  throw httpError(403, "forbidden", "session.admin_or_human_only");
}

export type KnownSource = { sourceRunId: string; workspaceId: string } | null;

export type WorkspaceResolution = {
  knownSource: KnownSource;
  carryOwnerPosition: number | null;
};

export type AttachConnectionRef = {
  connection: ConnectionRow;
  serverId: string | null;
};

export type AttachLiveInspector = {
  store: FolioStore;
  ready(connectionId: string): boolean;
  inspect(connectionId: string, agentId: string): Promise<{ ok: true; value: NormalizedAgent | null } | { ok: false; reason: string; unreachable: boolean }>;
  cachedAgent?(connectionId: string, agentId: string): NormalizedAgent | null;
  liveServerId?(connectionId: string): string | null;
};

export function effectiveConnectionServerId(
  connection: ConnectionRow,
  liveServerId?: (connectionId: string) => string | null,
): string | null {
  const live = liveServerId?.(connection.id)?.trim() || null;
  if (live) return live;
  return resolveServerId(connection);
}

export function attachAgentLockKey(
  store: FolioStore,
  liveServerId: ((connectionId: string) => string | null) | undefined,
  connectionId: string,
  agentId: string,
  explicitServerId?: string | null,
): string {
  const connection = store.connections.getConnection(connectionId);
  const resolved = (connection ? effectiveConnectionServerId(connection, liveServerId) : null)
    ?? explicitServerId?.trim()
    ?? null;
  return resolved
    ? `attach-agent:srv:${resolved}:${agentId}`
    : `attach-agent:con:${connectionId}:${agentId}`;
}

export function resolveAttachConnection(input: {
  store: FolioStore;
  liveServerId?: (connectionId: string) => string | null;
  connectionId?: string;
  serverId?: string;
  expectedConnectionId: string | null;
}): AttachConnectionRef {
  const { store, liveServerId, connectionId, serverId, expectedConnectionId } = input;
  if ((connectionId && store.connections.getConnection(connectionId)?.driver_type === "webhook")
    || (expectedConnectionId && store.connections.getConnection(expectedConnectionId)?.driver_type === "webhook")) {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }
  if (connectionId) {
    const connection = store.connections.getConnection(connectionId);
    if (!connection) throw httpError(404, "not_found", "connection.not_found");
    if (serverId) assertConnectionMatchesServerId(connection, serverId, liveServerId);
    return { connection, serverId: effectiveConnectionServerId(connection, liveServerId) };
  }
  if (serverId) {
    const matched = store.connections.listPaseoConnections().filter((conn) => {
      const stored = resolveServerId(conn);
      const live = liveServerId?.(conn.id)?.trim() || null;
      if (stored && stored !== serverId) return false;
      if (live && live !== serverId) return false;
      return stored === serverId || live === serverId;
    });
    if (matched.length === 0) throw httpError(404, "not_found", "connection.not_found");
    if (matched.length === 1) return { connection: matched[0]!, serverId };
    if (expectedConnectionId) {
      const preferred = matched.find((conn) => conn.id === expectedConnectionId);
      if (preferred) return { connection: preferred, serverId };
    }
    throw httpError(409, "ambiguous_connection", "session.ambiguous_connection");
  }
  if (!expectedConnectionId) {
    throw httpError(400, "bad_field", "session.connection_required");
  }
  const fallback = store.connections.getConnection(expectedConnectionId);
  if (!fallback) throw httpError(404, "not_found", "connection.not_found");
  return { connection: fallback, serverId: effectiveConnectionServerId(fallback, liveServerId) };
}

export function assertConnectionMatchesServerId(
  connection: ConnectionRow,
  serverId: string,
  liveServerId?: (connectionId: string) => string | null,
  requireVerified = false,
): void {
  const stored = resolveServerId(connection);
  const live = liveServerId?.(connection.id)?.trim() || null;
  if ((stored && stored !== serverId) || (live && live !== serverId)) {
    throw httpError(409, "workspace_mismatch", "session.server_id_mismatch");
  }
  if (requireVerified && stored !== serverId && live !== serverId) {
    throw httpError(409, "workspace_mismatch", "session.server_id_mismatch");
  }
}

export type AliasAttachEndpoint = {
  connectionId: string;
  endpointGeneration: number;
  verifiedHost: boolean;
};

export function aliasEndpointsForAttach(
  store: FolioStore,
  connection: ConnectionRow,
  serverId: string | null,
  liveServerId?: (connectionId: string) => string | null,
): AliasAttachEndpoint[] {
  const resolved = serverId?.trim() || effectiveConnectionServerId(connection, liveServerId);
  const verifiedHost = Boolean(resolved);
  const endpoints: AliasAttachEndpoint[] = [
    { connectionId: connection.id, endpointGeneration: connection.endpoint_generation, verifiedHost },
  ];
  if (!resolved) return endpoints;
  for (const candidate of store.connections.listPaseoConnections()) {
    if (candidate.id === connection.id) continue;
    const stored = resolveServerId(candidate);
    const live = liveServerId?.(candidate.id)?.trim() || null;
    if (stored === resolved || live === resolved) {
      endpoints.push({ connectionId: candidate.id, endpointGeneration: candidate.endpoint_generation, verifiedHost: true });
    }
  }
  return endpoints;
}

export async function assertAttachWorkspace(input: {
  ctx: AttachLiveInspector;
  project: ProjectRow;
  stages: Array<TaskStageRow | WorkflowStageRow>;
  target: TaskStageRow | WorkflowStageRow;
  taskId: string | null;
  connectionId: string;
  agent: NormalizedAgent;
  worktreeEnabled: boolean;
  expectedWorkspaceId?: string;
}): Promise<WorkspaceResolution> {
  const { ctx, project, stages, target, taskId, connectionId, agent, worktreeEnabled, expectedWorkspaceId } = input;
  if (expectedWorkspaceId && agent.workspaceId !== expectedWorkspaceId) throw mismatch();
  if (!worktreeEnabled) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return { knownSource: null, carryOwnerPosition: null };
  }
  let known: KnownSource = null;
  if (taskId) {
    const source = unresolvedOwnerSource(ctx.store, project, stages, target, taskId);
    if (source && !source.paseo_workspace_id && source.paseo_agent_id && source.connection_id) {
      if (!ctx.ready(source.connection_id)) throw httpError(409, "paseo_unreachable", "session.earlier_workspace_offline");
      const answer = await ctx.inspect(source.connection_id, source.paseo_agent_id);
      if (!answer.ok) {
        throw new HttpError(409, "paseo_unreachable", answer.reason, undefined, "Paseo could not be reached to verify the earlier workspace.");
      }
      if (!answer.value?.workspaceId) throw mismatch();
      known = { sourceRunId: source.id, workspaceId: answer.value.workspaceId };
    }
  }
  return decideAttachWorkspace({
    store: ctx.store,
    project,
    stages,
    target,
    taskId,
    connectionId,
    agent,
    known,
    worktreeEnabled,
    expectedWorkspaceId,
  });
}

export function decideAttachWorkspace(input: {
  store: FolioStore;
  project: ProjectRow;
  stages: Array<TaskStageRow | WorkflowStageRow>;
  target: TaskStageRow | WorkflowStageRow;
  taskId: string | null;
  connectionId: string;
  agent: NormalizedAgent;
  known: KnownSource;
  worktreeEnabled: boolean;
  expectedWorkspaceId?: string;
}): WorkspaceResolution {
  const { store, project, stages, target, taskId, connectionId, agent, known, worktreeEnabled, expectedWorkspaceId } = input;
  if (expectedWorkspaceId && agent.workspaceId !== expectedWorkspaceId) throw mismatch();
  if (!worktreeEnabled) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return { knownSource: null, carryOwnerPosition: null };
  }
  const roles = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id ?? project.default_connection_id, stage.cwd || project.default_cwd || null),
  })));
  const role = roles.get(target.position);
  if (!role) {
    assertLocalWorkspace(target, project, connectionId, agent);
    return { knownSource: null, carryOwnerPosition: null };
  }
  const owner = stages.find((stage) => stage.position === role.ownerPosition);
  if (!owner) throw mismatch();
  if (taskId) {
    const ownerStage = owner as TaskStageRow;
    const source = workspaceSource(store, taskId, ownerStage);
    if (source) {
      const connection = source.connection_id ? store.connections.getConnection(source.connection_id) : null;
      if (!sameEndpoint(source, connection)) throw mismatch();
      const workspaceId = source.paseo_workspace_id || (known?.sourceRunId === source.id ? known.workspaceId : null);
      if (!workspaceId || connectionId !== source.connection_id || agent.workspaceId !== workspaceId) throw mismatch();
      return { knownSource: { sourceRunId: source.id, workspaceId }, carryOwnerPosition: null };
    }
    if (hasDeliveredWorkspaceCandidate(store, taskId, ownerStage)) {
      throw mismatch();
    }
  }
  assertStrictIsolatedWorktree(target, project, connectionId, agent);
  return {
    knownSource: null,
    carryOwnerPosition: role.role === "follower" ? role.ownerPosition : null,
  };
}

function assertLocalWorkspace(
  target: TaskStageRow | WorkflowStageRow,
  project: ProjectRow,
  connectionId: string,
  agent: NormalizedAgent,
): void {
  const expectedConnectionId = target.connection_id ?? project.default_connection_id;
  const expectedRaw = (target.cwd || project.default_cwd || "").trim();
  const expectedCwd = expectedRaw ? canonicalPathKey(expectedRaw) : "";
  if (expectedConnectionId && connectionId !== expectedConnectionId) throw mismatch();
  if (expectedRaw && (!expectedCwd || canonicalPathKey(agent.cwd) !== expectedCwd)) throw mismatch();
}

function assertStrictIsolatedWorktree(
  target: TaskStageRow | WorkflowStageRow,
  project: ProjectRow,
  connectionId: string,
  agent: NormalizedAgent,
): void {
  const expectedConnectionId = target.connection_id ?? project.default_connection_id;
  const expectedRaw = (target.cwd || project.default_cwd || "").trim();
  const expectedCwd = expectedRaw ? canonicalPathKey(expectedRaw) : "";
  if (expectedConnectionId && connectionId !== expectedConnectionId) throw mismatch();
  if (!agent.workspaceId?.trim()) throw mismatch();
  if (expectedRaw && !expectedCwd) throw mismatch();
  if (expectedCwd && canonicalPathKey(agent.cwd) === expectedCwd) throw mismatch();
  if (agent.isWorktree !== true) throw mismatch();
  const mainRepoRoot = agent.mainRepoRoot?.trim() ?? "";
  if (expectedRaw && mainRepoRoot && !isWithinMainRepoRoot(expectedRaw, mainRepoRoot)) throw mismatch();
}

export function isWithinMainRepoRoot(expectedCwd: string, mainRepoRoot: string): boolean {
  const expectedKey = canonicalPathKey(expectedCwd);
  const repoKey = canonicalPathKey(mainRepoRoot);
  if (expectedKey === null || repoKey === null) return false;
  if (!expectedKey || !repoKey) return true;
  if (expectedKey === repoKey) return true;
  const prefix = repoKey.endsWith("/") ? repoKey : `${repoKey}/`;
  return expectedKey.startsWith(prefix);
}

function workspaceSource(store: FolioStore, taskId: string, owner: TaskStageRow): StageRunRow | null {
  const rows = store.runs.listStageRuns(taskId)
    .filter((run) => run.task_stage_id === owner.id && (run.paseo_agent_id || run.paseo_workspace_id))
    .sort((left, right) => right.started_at.localeCompare(left.started_at) || right.id.localeCompare(left.id));
  if (rows[0]) return rows[0];
  const carried = owner.carried_workspace_run_id ? store.runs.getStageRun(owner.carried_workspace_run_id) : null;
  return carried?.task_id === taskId && carried.paseo_workspace_id ? carried : null;
}

function hasDeliveredWorkspaceCandidate(store: FolioStore, taskId: string, owner: TaskStageRow): boolean {
  return store.runs.listStageRuns(taskId).some((item) => item.task_stage_id === owner.id
    && item.status === "delivered"
    && Boolean(item.spawn_nonce)
    && Boolean(item.connection_id)
    && !item.paseo_agent_id
    && !item.paseo_workspace_id);
}

function unresolvedOwnerSource(
  store: FolioStore,
  project: ProjectRow,
  stages: Array<TaskStageRow | WorkflowStageRow>,
  target: TaskStageRow | WorkflowStageRow,
  taskId: string,
): StageRunRow | null {
  const role = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id ?? project.default_connection_id, stage.cwd || project.default_cwd || null),
  }))).get(target.position);
  if (!role) return null;
  const owner = stages.find((stage) => stage.position === role.ownerPosition);
  return owner ? workspaceSource(store, taskId, owner as TaskStageRow) : null;
}

function canonicalPathKey(value: string): string | null {
  const slashed = value.trim().replace(/\\/g, "/");
  if (!slashed) return "";
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(slashed);
  if (driveMatch) {
    const drive = driveMatch[1]!;
    const rest = driveMatch[2] ?? "/";
    const normalized = path.posix.normalize(rest).replace(/\/+$/, "");
    return normalized ? `${drive}${normalized}` : `${drive}/`;
  }
  if (slashed.startsWith("//")) {
    const normalized = path.posix.normalize(`/${slashed.slice(2)}`).replace(/\/+$/, "");
    return normalized ? `/${normalized}` : "//";
  }
  if (slashed.startsWith("/")) {
    const normalized = path.posix.normalize(slashed).replace(/\/+$/, "");
    return normalized || "/";
  }
  const normalized = path.posix.normalize(slashed).replace(/\/+$/, "");
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

function mismatch(): HttpError {
  return httpError(409, "workspace_mismatch", "session.workspace_mismatch");
}

export function resolveExistingTarget(
  store: FolioStore,
  task: TaskRow,
  project: ProjectRow,
  input: { stageId?: string; templateId?: string | null; templateStageId?: string },
): TargetPlan {
  if (store.workflow.taskHasStages(task.id)) {
    if (input.templateStageId) throw httpError(400, "bad_field", "session.template_stage_not_allowed");
    if (input.templateId && input.templateId !== task.template_id) {
      throw httpError(409, "already_bound", "session.template_locked");
    }
    const stages = store.workflow.listTaskStages(task.id);
    const currentPending = selectPendingStage(task.current_stage_id, stages);
    if (!currentPending) throw httpError(400, "bad_stage", "session.no_stage_to_enter");
    let target = currentPending;
    if (input.stageId) {
      const named = store.workflow.getActiveTaskStage(input.stageId);
      if (!named || named.task_id !== task.id) throw httpError(400, "bad_stage", "session.stage_missing");
      if (named.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
      if (named.allow_agent_dispatch === 1) throw httpError(400, "invalid_stage_kind", "session.dispatch_stage_forbidden");
      if (named.status === "delivered" || named.status === "skipped") throw httpError(400, "bad_stage", "session.stage_finished");
      if (named.position < currentPending.position) throw httpError(409, "not_current_stage", "session.not_next_stage");
      target = named;
    } else {
      if (target.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.next_stage_not_agent");
      if (target.allow_agent_dispatch === 1) throw httpError(400, "invalid_stage_kind", "session.dispatch_stage_forbidden");
    }
    return {
      kind: "existing",
      stageId: target.id,
      targetPosition: target.position,
      currentPosition: currentPending.position,
      stageSignature: stageSignatureOf(stages),
      expectedConnectionId: target.connection_id ?? project.default_connection_id,
    };
  }
  if (task.workflow_state !== "idle") {
    throw httpError(409, "workflow_busy", "session.not_idle");
  }
  if (input.stageId) throw httpError(400, "bad_field", "session.unstarted_stage_given");
  const templateId = input.templateId || task.template_id || project.default_template_id;
  if (!templateId) {
    throw httpError(400, "no_template", "template.none_available");
  }
  return resolveTemplateTarget(store, project, templateId, input.templateStageId);
}

export function resolveTemplateTarget(
  store: FolioStore,
  project: ProjectRow,
  templateId: string,
  templateStageId?: string,
): Extract<TargetPlan, { kind: "template" }> {
  const { stages } = store.workflow.requireTaskTemplate(templateId);
  const first = stages[0];
  if (!first) throw httpError(400, "bad_stage", "session.template_empty");
  let target = first;
  if (templateStageId) {
    const named = stages.find((stage) => stage.id === templateStageId);
    if (!named) throw httpError(400, "bad_stage", "session.template_stage_missing");
    if (named.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
    if (named.allow_agent_dispatch === 1) throw httpError(400, "invalid_stage_kind", "session.dispatch_stage_forbidden");
    target = named;
  } else {
    if (first.kind !== "agent") throw httpError(400, "invalid_stage_kind", "session.template_first_not_agent");
    if (first.allow_agent_dispatch === 1) throw httpError(400, "invalid_stage_kind", "session.dispatch_stage_forbidden");
  }
  return {
    kind: "template",
    templateId,
    templateStageId: target.id,
    targetPosition: target.position,
    stages,
    expectedConnectionId: target.connection_id ?? project.default_connection_id,
  };
}

export function stageSignatureOf(stages: readonly TaskStageRow[]): string {
  return stages.map((item) => `${item.id}:${item.position}:${item.status}`).join("\0");
}

export function assertStageBindable(stage: TaskStageRow): void {
  if (stage.kind !== "agent") {
    throw httpError(400, "invalid_stage_kind", "session.agent_stage_only");
  }
  if (stage.allow_agent_dispatch === 1) {
    throw httpError(400, "invalid_stage_kind", "session.dispatch_stage_forbidden");
  }
  if (stage.status === "delivered" || stage.status === "skipped") {
    throw httpError(400, "bad_stage", "session.stage_finished");
  }
}

export function requireOpenTask(store: FolioStore, taskId: string): TaskRow {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  if (isTaskClosed(task)) throw httpError(409, "task_closed", "session.task_closed");
  if (task.status === "done" || task.workflow_state === "completed") {
    throw httpError(409, "already_done", "session.task_done");
  }
  return task;
}

export function assertNoUnmetBlocks(store: FolioStore, task: TaskRow): void {
  const unmet = store.tasks.listBlockLinks().filter((link) => link.target_task_id === task.id && !isBlockSatisfied(store, link));
  if (unmet.length > 0) throw httpError(409, "waiting_dependencies", "session.blocked");
}

export function assertAdoptConcurrencyCapacity(
  store: FolioStore,
  task: TaskRow,
  stage: TaskStageRow,
  connectionId: string,
  adoptedRunning: boolean,
  eligibility?: AdmissionEligibility,
): void {
  if (stage.kind !== "agent") return;
  assertStagePoolsValidForTask(store, task, stage, connectionId);
  const evaluation = evaluateUnifiedAdmission(store, {
    eligibility,
    prospective: {
      taskId: task.id,
      projectId: task.project_id,
      resourceTemplateId: task.resource_template_id ?? null,
      createdAt: task.created_at,
      stage,
      connectionId,
      mode: "start",
      checkReleases: adoptedRunning ? "both" : "stage_only",
      slotWaitSeq: task.slot_wait_seq ?? Number.POSITIVE_INFINITY,
      slotContinuation: (task.slot_continuation ?? 0) === 1,
      replaceOwnHoldings: true,
      bypassOfflineEligibility: true,
    },
  });
  if (!evaluation.prospective?.admissible) {
    throw httpError(409, "resource_pool_full", "resource.pool_full");
  }
}

export function assertEnterable(task: TaskRow, runs: StageRunRow[]): StageRunRow | null {
  const open = runs.filter((run) => OPEN_STATUS[run.status] === true);
  if (task.workflow_state === "waiting_dependencies") {
    throw httpError(409, "waiting_dependencies", "session.blocked");
  }
  if (task.workflow_state === "waiting_human") {
    throw httpError(409, "waiting_human", "session.waiting_human");
  }
  if (task.workflow_state !== "idle" && task.workflow_state !== "waiting_slot" && task.workflow_state !== "failed") {
    throw open.length
      ? httpError(409, "stage_run_open", "session.run_open")
      : httpError(409, "workflow_busy", "session.workflow_busy");
  }
  if (open.length === 0) return null;
  const only = open.length === 1 ? open[0] : null;
  const placeholder = only && task.workflow_state === "waiting_slot" && only.status === "starting"
    && !only.paseo_agent_id && !only.spawn_nonce && !only.reuse_dispatch_json && !only.unreconciled_nonce
    ? only : null;
  if (!placeholder) throw httpError(409, "stage_run_open", "session.run_open");
  return placeholder;
}

export function assertSessionEligible(agent: NormalizedAgent): void {
  if (agent.archivedAt !== null) {
    throw httpError(409, "session_not_eligible", "session.archived");
  }
  const resumableClosed = agent.status === "closed" && agent.resumable !== false;
  if (agent.status !== "idle" && agent.status !== "running" && !resumableClosed) {
    throw httpError(409, "session_not_eligible", "session.not_eligible");
  }
  if (agent.pendingPermissions.length > 0) {
    throw httpError(409, "session_has_permissions", "session.pending_permissions");
  }
  if (agent.labels?.["folio.task_id"]?.trim()) {
    throw httpError(409, "session_owned_by_folio", "session.owned_by_folio");
  }
}

function attachStateFingerprint(agent: NormalizedAgent): string {
  const perms = agent.pendingPermissions.map((permission) => permission.id).join(",");
  return [
    agent.status,
    agent.waitingOn ?? 0,
    agent.archivedAt ?? "",
    agent.resumable === false ? "0" : "1",
    `${agent.pendingPermissions.length}:${perms}`,
    agent.labels?.["folio.task_id"]?.trim() ?? "",
    agent.workspaceId ?? "",
    agent.cwd,
    agent.isWorktree === true ? "1" : "0",
    agent.mainRepoRoot ?? "",
  ].join("\0");
}

export function attachSnapshotChanged(
  inspected: NormalizedAgent,
  cachedBefore: NormalizedAgent | null,
  cachedAfter: NormalizedAgent | null,
): boolean {
  if (!cachedAfter) return cachedBefore !== null;
  if (cachedAfter.updatedAt < inspected.updatedAt) return false;
  const afterFp = attachStateFingerprint(cachedAfter);
  if (afterFp === attachStateFingerprint(inspected)) return false;
  if (cachedAfter.updatedAt > inspected.updatedAt) return true;
  return !cachedBefore || cachedBefore.updatedAt !== cachedAfter.updatedAt || afterFp !== attachStateFingerprint(cachedBefore);
}

export async function inspectEligibleSession(
  ctx: AttachLiveInspector,
  connectionId: string,
  endpointGeneration: number,
  input: { agentId: string; serverId?: string },
  resolvedServerId: string | null,
): Promise<{ agent: NormalizedAgent; endpointGeneration: number; serverId: string | null }> {
  if (!ctx.ready(connectionId)) throw httpError(409, "paseo_unreachable", "session.host_offline");
  const inspected = await ctx.inspect(connectionId, input.agentId);
  if (!inspected.ok) {
    throw new HttpError(409, "paseo_unreachable", inspected.reason, undefined, "Paseo could not be reached to verify the session.");
  }
  const agent = inspected.value;
  if (!agent || agent.id !== input.agentId) {
    throw httpError(404, "agent_missing", "session.agent_missing");
  }
  const connection = ctx.store.connections.getConnection(connectionId);
  if (!connection || connection.endpoint_generation !== endpointGeneration) {
    throw httpError(409, "paseo_unreachable", "session.endpoint_changed");
  }
  if (input.serverId) assertConnectionMatchesServerId(connection, input.serverId, ctx.liveServerId, true);
  assertSessionEligible(agent);
  const liveServerId = ctx.liveServerId?.(connectionId)?.trim() || null;
  return { agent, endpointGeneration, serverId: liveServerId ?? resolvedServerId };
}

export async function inspectAndVerifyWorkspace(params: {
  ctx: AttachLiveInspector;
  project: ProjectRow;
  stages: Array<TaskStageRow | WorkflowStageRow>;
  target: TaskStageRow | WorkflowStageRow;
  taskId: string | null;
  connectionId: string;
  endpointGeneration: number;
  input: { agentId: string; serverId?: string; workspaceId?: string };
  resolvedServerId: string | null;
  worktreeEnabled: boolean;
}): Promise<{ agent: NormalizedAgent; endpointGeneration: number; serverId: string | null; workspace: WorkspaceResolution }> {
  const { ctx, project, stages, target, taskId, connectionId, endpointGeneration, input, resolvedServerId, worktreeEnabled } = params;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const cachedBefore = ctx.cachedAgent?.(connectionId, input.agentId) ?? null;
    const inspected = await inspectEligibleSession(ctx, connectionId, endpointGeneration, input, resolvedServerId);
    const workspace = await assertAttachWorkspace({
      ctx, project, stages, target, taskId, connectionId, agent: inspected.agent, worktreeEnabled, expectedWorkspaceId: input.workspaceId,
    });
    const cachedAfter = ctx.cachedAgent?.(connectionId, inspected.agent.id) ?? null;
    if (!attachSnapshotChanged(inspected.agent, cachedBefore, cachedAfter)) {
      return { ...inspected, workspace };
    }
  }
  throw httpError(409, "workflow_busy", "session.state_changed");
}

export function humanHeld(store: FolioStore, task: TaskRow): boolean {
  if (task.status !== "blocked") return false;
  if (task.workflow_state !== "blocked" && task.workflow_state !== "failed") return true;
  return store.collaboration.humanBlockMarked(task.id);
}

export function worktreeEnabledFor(task: { worktree_enabled: number | null }, project: ProjectRow, worktree: StartWorktree | undefined): boolean {
  const specified = worktree !== undefined && Object.hasOwn(worktree, "enabled");
  if (!specified) return effectiveWorktreeEnabled(task, project);
  if (worktree.enabled == null) return (project.worktree_enabled ?? 1) === 1;
  return worktree.enabled === 1;
}

export function assertWorktreeMutable(task: TaskRow, worktree: StartWorktree | undefined, hasStages: boolean): void {
  if (!worktree || (!Object.hasOwn(worktree, "enabled") && !Object.hasOwn(worktree, "base"))) return;
  if (task.workflow_state === "idle" && task.worktree_frozen === 0 && !hasStages) return;
  throw httpError(409, "already_bound", "session.worktree_locked");
}

export function freezeWorktree(store: FolioStore, task: TaskRow, project: ProjectRow | null, worktree: StartWorktree | undefined, now: string): void {
  const specified = worktree !== undefined && Object.hasOwn(worktree, "enabled");
  const enabled = !specified
    ? (task.worktree_enabled ?? project?.worktree_enabled ?? 1)
    : (worktree.enabled ?? project?.worktree_enabled ?? 1);
  const base = worktree !== undefined && Object.hasOwn(worktree, "base") ? worktree.base ?? null : task.worktree_base;
  store.tasks.updateTask(task.id, { worktree_enabled: enabled, worktree_base: base, worktree_frozen: 1, updated_at: now });
}
