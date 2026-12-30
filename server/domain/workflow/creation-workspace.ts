import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import { DISPATCH_TOOLS, SETUP_TOOLS, STAGE_TOOLS } from "@shared/agent-tools.js";
import { composeSystemPrompt, formatStageInstructionsPrompt, formatStageRolePrompt, resolveStagePromptDelivery } from "@shared/system-prompt-support.js";
import { truncateUtf16 } from "@shared/text.js";
import { isolationGroupKey, isolationRoles } from "@shared/workspace-isolation.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { effectiveWorktreeBase, effectiveWorktreeEnabled } from "../../project-fields.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { stageEnvMissingText } from "../../stage-env.js";
import { updateUsageHistory } from "../task-cost.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { candidateFastSettings } from "../ports/paseo-fast.js";
import type { CreateAgentOptions, CreatedAgent } from "../ports/paseo.js";
import { waitResumeText } from "../stage-waits.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { deliveredBindingIdentityPatch } from "./creation-binding.js";
import { matchSpawn } from "./creation-ledger.js";
import { parsePendingSwitch, type PendingSwitch } from "./model-switch-state.js";
import { STAGE_FIRST_READ } from "./rules.js";
import { appendRoleAndStageInstructions, type FrozenStageRole } from "./role-prompt.js";
import type { WorkspacePlacement } from "./workspace-placement.js";

// Where a stage agent is allowed to run and how its create call is assembled:
// the isolation group or plain directory a spawn reuses, the plain-workspace
// fallback that follows a lost workspace, and the creation options themselves.
// The engine owns the launch lock and the dispatch; this collaborator only asks
// for the narrow actions declared in CreationWorkspaceHost.

const TITLE_UNITS = 180;

export type CreationWorkspaceHost = {
  stopped(): boolean;
  stamp(): string;
  activity(taskId: string, kind: string, body: string): void;
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  requireTask(taskId: string): TaskRow;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  setDeferredToken(runId: string, token: string): void;
  resumeDeferredSpawn(run: StageRunRow, fallbackToken: string): void;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch): void;
};

export type CreationWorkspaceDeps = {
  store: FolioStore;
  observations: WorkflowObservations;
  agentBaseUrl: string;
  host: CreationWorkspaceHost;
};

export class CreationWorkspace {
  private readonly unavailablePlainWorkspaces = new Set<string>();

  constructor(private readonly deps: CreationWorkspaceDeps) {}

  async resolveSharedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow): Promise<WorkspacePlacement | null> {
    if (this.deps.host.stopped()) return null;
    const project = this.deps.store.tasks.getProject(task.project_id);
    if (effectiveWorktreeEnabled(task, project)) {
      const isolated = await this.resolveIsolatedWorkspace(task, stage, run, project);
      if (isolated) return isolated;
      if (this.deps.host.stopped()) return null;
    }
    return this.resolvePlainWorkspace(task, run, project);
  }

  private async resolveIsolatedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow, project: ProjectRow | null): Promise<WorkspacePlacement | null> {
    const { store, observations, host } = this.deps;
    const stages = store.workflow.listTaskStages(task.id);
    const roles = this.isolationRolesFor(task, project);
    const role = roles.get(stage.position);
    if (!role) return null;
    const owner = stages.find((item) => item.position === role.ownerPosition);
    if (!owner) return { mode: "local" };
    const source = this.workspaceSourceRun(task.id, owner, run);
    if (!source) {
      const candidate = this.deliveredWorkspaceCandidate(task.id, owner);
      if (candidate) return this.backfillDeliveredWorkspace(owner, run, candidate);
      if (role.role === "owner") return { mode: "branch-off" };
      return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：同项目阶段『${owner.name}』还没有建过代理` };
    }
    const connectionId = source.connection_id;
    if (!connectionId) return { mode: "fail", error: stageEnvMissingText(["connection"]).zh };
    const connection = store.connections.getConnection(connectionId);
    const retargeted = { mode: "fail", workspaceInvalid: true, error: `连接端点已变更，无法复用阶段『${owner.name}』的 worktree。` } as const;
    if (!sameEndpoint(source, connection)) return retargeted;
    const endpointGeneration = connection.endpoint_generation;
    if (source.paseo_workspace_id) return { mode: "reuse", workspaceId: source.paseo_workspace_id, connectionId, endpointGeneration };

    const agentId = source.paseo_agent_id;
    const answer = agentId ? await observations.inspect(connectionId, agentId) : null;
    if (host.stopped()) return null;
    if (!sameEndpoint(source, store.connections.getConnection(connectionId))) return retargeted;
    if (answer && !answer.ok) return { mode: "unverified", error: answer.reason, unreachable: answer.unreachable };
    const inspected = answer?.value ?? null;
    return store.transaction<WorkspacePlacement | null>(() => {
      // The requester, not the historical source run, authorizes this backfill.
      if (!host.runIsCurrent(run.id, run.status, run.candidate_index)) return null;
      const latest = store.connections.getConnection(connectionId);
      if (!sameEndpoint(source, latest)) return retargeted;
      const workspaceId = inspected?.workspaceId?.trim();
      if (!workspaceId) return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：阶段『${owner.name}』的代理 ${agentId ?? ""} 没有 workspace` };
      const current = store.runs.getStageRun(source.id);
      if (!current || !sameEndpoint(current, latest)
        || (current.paseo_agent_id ?? parsePendingSwitch(current.pending_switch_json)?.oldAgentId) !== agentId) {
        return { mode: "fail", workspaceInvalid: true, error: `阶段『${owner.name}』的 worktree 来源已变更。` };
      }
      const boundId = current.paseo_workspace_id || workspaceId;
      if (!current.paseo_workspace_id) {
        store.runs.updateStageRun(source.id, { ...spawnWorkspaceBinding(current, boundId), paseo_endpoint_generation: endpointGeneration, updated_at: host.stamp() });
      }
      return { mode: "reuse", workspaceId: boundId, connectionId, endpointGeneration };
    });
  }

  // The owner delivered before its create receipt or directory push arrived, so no
  // local binding exists. Ask the host directory once and backfill metadata only.
  private async backfillDeliveredWorkspace(
    owner: TaskStageRow,
    run: StageRunRow,
    candidate: StageRunRow,
  ): Promise<WorkspacePlacement | null> {
    const { store, observations, host } = this.deps;
    const connectionId = candidate.connection_id ?? "";
    const retargeted = { mode: "fail", workspaceInvalid: true, error: `连接端点已变更，无法复用阶段『${owner.name}』的 worktree。` } as const;
    if (!sameEndpoint(candidate, store.connections.getConnection(connectionId))) return retargeted;
    const answer = await observations.directory(connectionId);
    if (host.stopped()) return null;
    if (!sameEndpoint(candidate, store.connections.getConnection(connectionId))) return retargeted;
    if (!answer.ok) return { mode: "unverified", error: answer.reason, unreachable: answer.unreachable };
    return store.transaction<WorkspacePlacement | null>(() => {
      if (!host.runIsCurrent(run.id, run.status, run.candidate_index)) return null;
      const latest = store.connections.getConnection(connectionId);
      if (!sameEndpoint(candidate, latest)) return retargeted;
      const current = store.runs.getStageRun(candidate.id);
      if (!current || current.status !== "delivered" || current.spawn_nonce !== candidate.spawn_nonce
        || current.connection_id !== connectionId || !sameEndpoint(current, latest)) {
        return { mode: "fail", workspaceInvalid: true, error: `阶段『${owner.name}』的 worktree 来源已变更。` };
      }
      const endpointGeneration = latest.endpoint_generation;
      if (current.paseo_workspace_id) {
        return { mode: "reuse", workspaceId: current.paseo_workspace_id, connectionId, endpointGeneration };
      }
      const remote = matchSpawn(answer.value, current, parsePendingSwitch(current.pending_switch_json));
      if (!remote) {
        return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：阶段『${owner.name}』的远端目录中没有对应的代理` };
      }
      if (current.paseo_agent_id && current.paseo_agent_id !== remote.id) {
        return { mode: "fail", workspaceInvalid: true, error: `阶段『${owner.name}』的 worktree 来源已变更。` };
      }
      const workspaceId = remote.workspaceId?.trim();
      if (!workspaceId) {
        return { mode: "fail", workspaceInvalid: true, error: `找不到前序 worktree：阶段『${owner.name}』的代理 ${remote.id} 没有 workspace` };
      }
      const now = host.stamp();
      const binding = spawnWorkspaceBinding(current, workspaceId);
      const identityPatch = deliveredBindingIdentityPatch(store, current);
      const usageHistory = updateUsageHistory({ ...current, ...binding, ...identityPatch, paseo_agent_id: remote.id }, remote.lastUsage
        ? { usage: remote.lastUsage, updatedAt: remote.updatedAt, observedAt: now } : null);
      store.runs.updateStageRun(current.id, {
        paseo_agent_id: remote.id,
        paseo_agent_title: remote.title,
        ...binding,
        ...identityPatch,
        paseo_endpoint_generation: endpointGeneration,
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        updated_at: now,
      });
      store.runs.confirmPendingStagePrompt(current.id, now, {
        connectionId, endpointGeneration, agentId: remote.id,
      });
      return { mode: "reuse", workspaceId, connectionId, endpointGeneration };
    });
  }

  private deliveredWorkspaceCandidate(taskId: string, owner: TaskStageRow): StageRunRow | null {
    const rows = this.deps.store.runs.listStageRuns(taskId).filter((item) => item.task_stage_id === owner.id
      && item.status === "delivered" && Boolean(item.spawn_nonce) && Boolean(item.connection_id)
      && !item.paseo_agent_id && !item.paseo_workspace_id);
    rows.sort((left, right) => {
      if (left.started_at !== right.started_at) return left.started_at < right.started_at ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    return rows[0] ?? null;
  }

  // A normal directory is not an isolation group. Reuse only a workspace this task's own
  // Folio dispatch already bound on the same connection, endpoint, and directory.
  private resolvePlainWorkspace(task: TaskRow, run: StageRunRow, project: ProjectRow | null): WorkspacePlacement {
    const { store } = this.deps;
    const connectionId = run.connection_id;
    const cwd = run.cwd ?? "";
    if (!connectionId) return { mode: "local" };
    const connection = store.connections.getConnection(connectionId);
    if (!connection) return { mode: "local" };
    const wanted = isolationGroupKey(connectionId, cwd);
    const blocked = this.unavailablePlainWorkspaceIds(task.id);
    const roles = effectiveWorktreeEnabled(task, project) ? this.isolationRolesFor(task, project) : new Map();
    const stageAt = new Map(store.workflow.listTaskStages(task.id).map((item) => [item.id, item]));
    const candidates = store.runs.listStageRuns(task.id).filter((item) => {
      const workspaceId = item.paseo_workspace_id?.trim() ?? "";
      // A switch can clear the agent id and spawn nonce while the bound workspace id remains.
      if (item.kind !== "agent" || item.external_session === 1 || !workspaceId) return false;
      if (!sameEndpoint(item, connection) || isolationGroupKey(item.connection_id, item.cwd) !== wanted) return false;
      const sourceStage = stageAt.get(item.task_stage_id);
      if (sourceStage && roles.has(sourceStage.position)) return false;
      if (blocked.has(workspaceId)) return false;
      return !store.runs.workspaceUsedByOtherTask(task.id, connectionId, connection.endpoint_generation, workspaceId);
    });
    candidates.sort((left, right) => {
      if (left.started_at !== right.started_at) return left.started_at < right.started_at ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    const workspaceId = candidates[0]?.paseo_workspace_id?.trim();
    if (!workspaceId) return { mode: "local" };
    return { mode: "reuse", plain: true, workspaceId, connectionId, endpointGeneration: connection.endpoint_generation };
  }

  private isolationRolesFor(task: TaskRow, project: ProjectRow | null) {
    return isolationRoles(this.deps.store.workflow.listTaskStages(task.id).map((item) => ({
      position: item.position,
      kind: this.deps.store.connections.getConnection(item.connection_id ?? project?.default_connection_id ?? "")?.driver_type === "webhook" ? "human_only" : item.kind,
      isolateWorkspace: item.isolate_workspace === 1,
      groupKey: isolationGroupKey(item.connection_id ?? project?.default_connection_id ?? null, item.cwd || project?.default_cwd || null),
    })));
  }

  private unavailablePlainWorkspaceIds(taskId: string): Set<string> {
    const ids = new Set<string>();
    const prefix = `${taskId}\0`;
    for (const key of this.unavailablePlainWorkspaces) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const row of this.deps.store.collaboration.listActivity(taskId)) {
      if (row.kind !== "plain_workspace_unavailable") continue;
      const match = /^普通工作区「([^」]*)」已确认不存在或已归档/.exec(row.body);
      if (match?.[1]) ids.add(match[1]);
    }
    return ids;
  }

  private notePlainWorkspaceUnavailable(taskId: string, workspaceId: string): void {
    this.unavailablePlainWorkspaces.add(`${taskId}\0${workspaceId}`);
    const body = `普通工作区「${workspaceId}」已确认不存在或已归档，没有创建代理，改为在原目录继续。`;
    if (this.deps.store.collaboration.listActivity(taskId).some((row) => row.kind === "plain_workspace_unavailable" && row.body === body)) return;
    this.deps.host.activity(taskId, "plain_workspace_unavailable", body);
  }

  // Re-enters the spawn path only after the caller's launch lock is released.
  schedulePlainFallback(run: StageRunRow, workspaceId: string, reason: string): void {
    const { store, host } = this.deps;
    if (host.stopped()) return;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (fresh.paseo_agent_id || fresh.status !== "starting" || !host.runIsCurrent(fresh.id, "starting", fresh.candidate_index)) return;
    if (this.unavailablePlainWorkspaces.has(`${fresh.task_id}\0${workspaceId}`)) {
      host.failRun(fresh, reason);
      return;
    }
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    const task = store.tasks.getTask(fresh.task_id);
    if (!stage || !task) {
      host.failRun(fresh, reason);
      return;
    }
    this.notePlainWorkspaceUnavailable(fresh.task_id, workspaceId);
    const now = host.stamp();
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    if (pending && pending.transport !== "continue") {
      store.transaction(() => {
        store.runs.updateStageRun(fresh.id, {
          spawn_nonce: null,
          workspace_creation_nonce: null,
          unreconciled_nonce: null,
          updated_at: now,
        });
        store.runs.clearPendingStagePrompt(fresh.id);
        reconcileInboxNotificationTasks(store, [fresh.task_id], { now });
      });
      queueMicrotask(() => {
        if (host.stopped()) return;
        const current = store.runs.getStageRun(fresh.id);
        if (!current || current.status !== "starting" || current.paseo_agent_id || current.spawn_nonce
          || !host.runIsCurrent(current.id, "starting", current.candidate_index)) return;
        const plan = parsePendingSwitch(current.pending_switch_json);
        if (!plan || plan.transport === "continue") return;
        host.continuePendingSwitch(current, stage, task, plan);
      });
      return;
    }
    const token = store.transaction(() => {
      store.auth.revokeRunTokens(fresh.id, now);
      const nextToken = host.issueToken(fresh, stage, now);
      store.runs.updateStageRun(fresh.id, {
        spawn_nonce: null,
        workspace_creation_nonce: null,
        unreconciled_nonce: null,
        updated_at: now,
      });
      store.runs.clearPendingStagePrompt(fresh.id);
      reconcileInboxNotificationTasks(store, [fresh.task_id], { now });
      return nextToken;
    });
    host.setDeferredToken(fresh.id, token);
    queueMicrotask(() => {
      if (host.stopped()) return;
      const current = store.runs.getStageRun(fresh.id);
      if (!current || current.status !== "starting" || current.paseo_agent_id || current.spawn_nonce
        || !host.runIsCurrent(current.id, "starting", current.candidate_index)) return;
      host.resumeDeferredSpawn(current, token);
    });
  }

  private workspaceSourceRun(taskId: string, owner: TaskStageRow, hint: StageRunRow): StageRunRow | null {
    const rows = this.deps.store.runs.listStageRuns(taskId).filter((item) => item.task_stage_id === owner.id && (item.paseo_agent_id || item.paseo_workspace_id));
    if (hint.task_stage_id === owner.id && (hint.paseo_agent_id || hint.paseo_workspace_id)) {
      const index = rows.findIndex((item) => item.id === hint.id);
      if (index >= 0) {
        const current = rows[index];
        if (current) rows[index] = { ...current, ...hint, paseo_workspace_id: hint.paseo_workspace_id ?? current.paseo_workspace_id };
      } else {
        rows.push(hint);
      }
    }
    rows.sort((left, right) => {
      if (left.started_at !== right.started_at) return left.started_at < right.started_at ? 1 : -1;
      return left.id < right.id ? 1 : -1;
    });
    if (rows[0]) return rows[0];
    const carried = owner.carried_workspace_run_id ? this.deps.store.runs.getStageRun(owner.carried_workspace_run_id) : null;
    return carried?.task_id === taskId && carried.paseo_workspace_id ? carried : null;
  }

  workspaceBinding(run: StageRunRow, created: CreatedAgent & { endpointGeneration: number }, placement: WorkspacePlacement) {
    return {
      ...spawnWorkspaceBinding(run, created.workspaceId || (placement.mode === "reuse" ? placement.workspaceId : null)),
      paseo_endpoint_generation: created.endpointGeneration,
      ...(placement.mode === "reuse" && created.cwd ? { cwd: created.cwd } : {}),
    };
  }

  agentOptions(
    stage: TaskStageRow,
    run: StageRunRow,
    token: string,
    selected: ModelCandidate,
    respawn: boolean,
    nonce: string,
    connectionId: string,
    placement: WorkspacePlacement,
    cwd: string,
    promptTemplate: string,
    frozenRole: FrozenStageRole | null = null,
  ): CreateAgentOptions {
    const { store, agentBaseUrl, host } = this.deps;
    const task = host.requireTask(run.task_id);
    const normalizedTitle = task.title.replace(/\r\n|[\r\n\u2028\u2029]/g, " ").trim();
    const project = store.tasks.getProject(task.project_id);
    const enabled = effectiveWorktreeEnabled(task, project);
    const base = effectiveWorktreeBase(task, project);
    const connection = store.connections.getConnection(connectionId);
    const inject = connection?.inject_folio_mcp !== 0;
    const hostPrompt = connection?.system_prompt.trim() ?? "";
    const formattedRolePrompt = frozenRole
      ? formatStageRolePrompt(frozenRole.roleName, frozenRole.rolePrompt)
      : "";
    const native = resolveStagePromptDelivery(selected.provider) === "native";
    const systemPrompt = composeSystemPrompt(hostPrompt, native ? formattedRolePrompt : null,
      native ? formatStageInstructionsPrompt(promptTemplate) : null);
    const branch = `folio/${shortTaskId(task.id)}-s${stage.position}-a${run.attempt}${respawn ? `-f${run.candidate_index + 1}` : ""}-n${nonce.slice(-6)}`;
    // An unattended mode already runs every tool without prompts. Some providers (omp) reject
    // toolPolicy outright, so only send preapprovals when the mode would otherwise ask.
    const unattended = selected.modeId != null && selected.modeId === getUnattendedModeId(selected.provider.split("/")[0] ?? "");
    const tools = this.stageTools(task, stage);
    const env: Record<string, string> = {
      ...(inject ? { FOLIO_BASE_URL: agentBaseUrl } : {}),
      FOLIO_TASK_ID: task.id,
      FOLIO_STAGE_RUN_ID: run.id,
      ...(inject ? { FOLIO_TOKEN: token } : {}),
    };
    const startup = startupPrompt(task.id, normalizedTitle, native ? "" : promptTemplate, native ? null : formattedRolePrompt);
    const waitResume = waitResumeText(store, run.id);
    const prompt = waitResume ? `${startup}\n\n${waitResume}` : startup;
    return {
      provider: selected.provider,
      cwd,
      title: truncateUtf16(`[${shortTaskId(task.id)}] ${stage.name} - ${task.title}`, TITLE_UNITS),
      prompt,
      modeId: selected.modeId ?? null,
      thinkingOptionId: selected.thinkingOptionId ?? null,
      ...candidateFastSettings(selected.fast, (body) => host.activity(task.id, "stage_fast_unavailable", body)),
      ...(systemPrompt ? { systemPrompt } : {}),
      idempotencyKey: `${run.id}:${nonce}`,
      labels: {
        "folio.run_id": run.id,
        "folio.spawn_nonce": nonce,
        "folio.task_id": task.id,
        "folio.stage_id": stage.id,
        // Not a secret. In-place continuation reads it back because the normalized agent has no mcpServers field.
        ...(inject ? { "folio.mcp": "1" } : {}),
      },
      env,
      ...(inject
        ? {
            mcpServers: {
              folio: {
                type: "http",
                url: `${agentBaseUrl}/api/agent/v1/mcp`,
                headers: { Authorization: `Bearer ${token}` },
              },
            },
          }
        : {}),
      ...(inject && !unattended ? { toolPolicy: { preapproved: tools.map((tool) => ({ kind: "mcp" as const, server: "folio", tool })) } } : {}),
      ...(placement.mode === "reuse"
        ? { workspaceId: placement.workspaceId }
        : enabled && (placement.mode === "branch-off" || (placement.mode === "local" && stage.isolate_workspace === 1))
          ? { worktree: branchOffWorktree(branch, base) }
          : {}),
    };
  }

  injectsFolioMcp(connectionId: string): boolean {
    return this.deps.store.connections.getConnection(connectionId)?.inject_folio_mcp !== 0;
  }

  private stageTools(task: TaskRow, stage: TaskStageRow): string[] {
    const { store } = this.deps;
    const tools: string[] = [...STAGE_TOOLS];
    if (stage.allow_agent_spawn_tasks === 1) tools.push("spawn_child_tasks");
    const earlier = store.workflow.listTaskStages(task.id).some((item) => item.position < stage.position && item.allow_agent_dispatch !== 1);
    if (earlier) tools.push("reject_stage");
    if (stage.allow_agent_edit_task === 1) tools.push("update_task");
    if (stage.allow_agent_edit_future_stages === 1) tools.push("patch_task_workflow");
    if (stage.allow_agent_submit_setup_proposal === 1) tools.push(...SETUP_TOOLS);
    if (stage.allow_agent_dispatch === 1) tools.push(...DISPATCH_TOOLS);
    return tools;
  }
}

function shortTaskId(id: string): string {
  const raw = id.startsWith("tsk_") ? id.slice(4) : id;
  return raw.slice(0, 12);
}

function startupPrompt(
  taskId: string,
  normalizedTitle: string,
  promptTemplate: string,
  fallbackRolePrompt: string | null = null,
): string {
  return appendRoleAndStageInstructions(
    `Task ID: ${taskId}\nTitle: ${normalizedTitle}\n\n${STAGE_FIRST_READ}`,
    fallbackRolePrompt,
    promptTemplate,
  );
}

function branchOffWorktree(branch: string, base: string | null | undefined): { mode: "branch-off"; newBranch: string; base?: string } {
  if (base == null || base === "") return { mode: "branch-off", newBranch: branch };
  return { mode: "branch-off", newBranch: branch, base };
}