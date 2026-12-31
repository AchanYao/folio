import { setImmediate } from "node:timers/promises";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { isolationGroupKey } from "@shared/workspace-isolation.js";
import { effectiveWorktreeEnabled } from "../project-fields.js";
import { newId } from "../crypto.js";
import type { ConnectionRow } from "../store/connections.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { ExecutionDriverRegistry } from "./ports/execution-driver.js";
import { driverTypeOf, isPaseoRun } from "./execution-target.js";
import { resolveServerId, sameEndpoint } from "./ports/paseo-helpers.js";
import { IncompleteArchiveDirectory, type WorkflowArchivePaseoPort } from "./ports/paseo.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";

// Record the nonce before sending a create without workspaceId. Discovery of that
// exact spawn (including after restart) can establish ownership; ordinary reuse cannot.
export function spawnWorkspaceBinding(run: StageRunRow, workspaceId: string | null | undefined) {
  const id = workspaceId?.trim() || null;
  const createsWorkspace = run.workspace_creation_nonce !== null && run.workspace_creation_nonce === run.spawn_nonce;
  const keepsWorkspace = !createsWorkspace && (!id || id === run.paseo_workspace_id);
  return {
    paseo_workspace_id: id ?? (createsWorkspace ? null : run.paseo_workspace_id),
    workspace_created_by_folio: id && createsWorkspace ? 1 : keepsWorkspace ? run.workspace_created_by_folio : 0,
    workspace_creation_cwd: id && createsWorkspace ? run.cwd : keepsWorkspace ? run.workspace_creation_cwd : null,
  };
}

export function workspaceOriginCwd(run: StageRunRow): string | null {
  // Legacy cwd is evidence only while it still belongs to the workspace-creating spawn.
  return run.workspace_creation_cwd ?? (run.workspace_creation_nonce !== null && run.workspace_creation_nonce === run.spawn_nonce ? run.cwd : null);
}

type ArchiveScope = { taskId: string; onClose?: true };

export class WorkflowArchive {
  private closed = false;
  private readonly deliveryResponses = new Map<string, Set<Promise<boolean>>>();
  private readonly pendingAgents = new Map<string, Promise<boolean>>();
  private readonly interruptWrites = new Set<() => void>();

  constructor(private store: FolioStore, private bridge: WorkflowArchivePaseoPort, private stamp: () => string,
    private drivers: ExecutionDriverRegistry,
    private onAgentArchived?: (connectionId: string, agentId: string, endpointGeneration: number) => void) {}

  hasPendingAgentArchive(runId: string): boolean {
    return this.pendingAgents.has(runId);
  }

  enqueue(taskId: string, deliveredRunId: string | null, completionId: string | null, response?: Promise<boolean>, nextLaunch?: Promise<unknown>): void {
    const scope = { taskId };
    const task = this.taskForArchive(scope);
    if (!task) return;
    const delivered = deliveredRunId ? this.store.runs.getStageRun(deliveredRunId) : null;
    const agent = delivered?.kind === "agent" && delivered.status === "delivered" ? delivered : null;
    if (response && task.archive_workspace_on_workflow_complete === 1) this.protectDelivery(taskId, response);

    if (agent) {
      this.drivers.require(driverTypeOf(agent)).onStageDelivered(agent, () => {
        if (task.archive_agent_on_stage_deliver !== 1 || agent.external_session === 1) return;
        const attempt = (async () => {
          if (!await this.afterResponse(response)) {
            this.skip(scope, "Agent", "交付响应未发送完成");
            return false;
          }
          // A successor may still need this Agent to discover its Workspace.
          if (nextLaunch) await nextLaunch.catch(() => undefined);
          return this.archiveDeliveredAgent(agent, task.archive_workspace_on_workflow_complete === 1);
        })().finally(() => this.pendingAgents.delete(agent.id));
        this.pendingAgents.set(agent.id, attempt);
        this.track(attempt);
      });
    }

    if (!completionId) return;
    this.onTerminal(taskId, "completed", (runs) => {
      if (task.archive_workspace_on_workflow_complete !== 1) return;
      const sources = runs.filter(isPaseoRun);
      const lastStage = task.current_stage_id ? this.store.workflow.getTaskStage(task.current_stage_id) : null;
      let terminalAgentRun: StageRunRow | undefined;
      for (const run of runs) if (run.task_stage_id === lastStage?.id && run.status === "delivered") terminalAgentRun = run;
      const needsTerminalAgent = task.archive_agent_on_stage_deliver === 1 && lastStage?.kind === "agent"
        && (terminalAgentRun ? isPaseoRun(terminalAgentRun) : true) && terminalAgentRun?.external_session !== 1;
      const terminalAgentRunId = needsTerminalAgent ? terminalAgentRun?.id : undefined;
      const attempt = terminalAgentRunId ? this.pendingAgents.get(terminalAgentRunId) : undefined;
      const deliveries = [...(this.deliveryResponses.get(taskId) ?? [])];
      this.track((async () => {
        if (!await this.afterResponse(response)) {
          this.skip(scope, "Workspace", "交付响应未发送完成");
          return;
        }
        await Promise.all(deliveries);
        if (this.closed) return;
        // Separate acceptance can arrive before or long after the terminal Agent's
        // attempt. Reuse its active result or existing success activity; never resend.
        if (needsTerminalAgent) {
          const confirmed = attempt ? await attempt : terminalAgentRunId !== undefined
            && this.store.collaboration.hasActivity(taskId, agentArchiveActivityId(terminalAgentRunId), "paseo_agent_archived");
          if (!confirmed) {
            this.skip(scope, "Workspace", "末段 Agent 归档未确认");
            return;
          }
        }
        if (!this.closed) await this.archiveWorkspaces(scope, sources, completionId);
      })());
    });
  }

  enqueueClose(taskId: string): void {
    const scope = { taskId, onClose: true } as const;
    this.onTerminal(taskId, "closed", (runs) => {
      if (this.taskForArchive(scope)?.archive_workspace_on_workflow_complete !== 1) return;
      // Snapshot known bindings now; a late create ACK is not evidence for this job.
      const sources = runs.filter((run) => isPaseoRun(run) && (run.paseo_workspace_id || run.paseo_agent_id));
      if (!sources.length) return;
      const interrupt = () => this.skip(scope, "Workspace", "Folio 停机，尚未处理完的归档结果未确认");
      this.interruptWrites.add(interrupt);
      this.track((async () => {
        await setImmediate();
        // Also include a delivery that committed just before close but registered its response later in the same turn.
        await Promise.allSettled(this.deliveryResponses.get(taskId) ?? []);
        await this.archiveWorkspaces(scope, sources);
      })().finally(() => this.interruptWrites.delete(interrupt)));
    });
  }

  private onTerminal(taskId: string, outcome: "completed" | "closed", archive: (runs: StageRunRow[]) => void): void {
    const runs = this.store.runs.listStageRuns(taskId).filter((run) => run.kind === "agent");
    for (const type of new Set(runs.map(driverTypeOf))) {
      this.drivers.require(type).onWorkflowTerminal({ taskId, outcome }, () => { if (type === "paseo") archive(runs); });
    }
  }

  close(): void {
    for (const interrupt of this.interruptWrites) interrupt();
    this.interruptWrites.clear();
    this.closed = true;
  }

  private protectDelivery(taskId: string, response: Promise<boolean>): void {
    const responses = this.deliveryResponses.get(taskId) ?? new Set<Promise<boolean>>();
    if (responses.has(response)) return;
    responses.add(response);
    this.deliveryResponses.set(taskId, responses);
    const forget = () => {
      responses.delete(response);
      if (!responses.size) this.deliveryResponses.delete(taskId);
    };
    void response.then(forget, forget);
  }

  private async afterResponse(response?: Promise<boolean>): Promise<boolean> {
    if (response) return response;
    await setImmediate();
    return true;
  }

  private track(work: Promise<unknown>): void {
    this.bridge.track(work.then(() => undefined, () => console.error("[folio] 自动归档收尾失败")));
  }

  private async archiveDeliveredAgent(delivered: StageRunRow, archiveWorkspaces: boolean): Promise<boolean> {
    if (delivered.external_session === 1) return true;
    if (!isPaseoRun(delivered)) return true;
    const { task_id: taskId, connection_id: connectionId, paseo_agent_id: agentId } = delivered;
    const scope = { taskId };
    const task = this.taskForArchive(scope);
    if (!task) return false;
    const stage = this.store.workflow.getTaskStage(delivered.task_stage_id);
    const name = `${stage?.name ?? "阶段"} Agent${agentId ? ` ${agentId}` : ""}`;
    try {
      if (!connectionId || !agentId) throw new ArchiveSkip("缺少运行关联的连接或 Agent");
      const { endpoint_generation: generation } = this.onlineEndpoint(delivered);
      const fresh = this.store.runs.getStageRun(delivered.id) ?? delivered;
      const project = this.store.tasks.getProject(task.project_id);
      const enabled = effectiveWorktreeEnabled(task, project);
      const group = stage && isolationGroupKey(stage.connection_id ?? project?.default_connection_id ?? null, stage.cwd || project?.default_cwd || null);
      const laterReuse = enabled && stage?.isolate_workspace === 1 && this.store.workflow.listTaskStages(taskId).some((later) =>
        later.position > stage.position && later.kind === "agent" && group === isolationGroupKey(later.connection_id ?? project?.default_connection_id ?? null, later.cwd || project?.default_cwd || null));
      if (!fresh.paseo_workspace_id && (laterReuse || archiveWorkspaces)) {
        const bound = await this.resolveWorkspace(fresh, connectionId, () => Boolean(this.taskForArchive(scope)));
        if (!bound.paseo_workspace_id && laterReuse) throw new ArchiveSkip("无法确认后续阶段需要复用的 Workspace");
      }
      return await this.archiveOnce(scope, name, async () => {
        const result = await this.bridge.archiveAgent(connectionId, agentId, generation);
        if (!result.archivedAt?.trim()) throw new ArchiveSkip("Paseo 未确认此 Agent 已归档");
        this.onAgentArchived?.(connectionId, agentId, generation);
        this.activity(scope, "paseo_agent_archived", `Paseo 已确认 ${name} 已归档。`, agentArchiveActivityId(delivered.id));
      });
    } catch (error) {
      this.recordSkip(scope, name, error);
      return false;
    }
  }

  private async archiveWorkspaces(scope: ArchiveScope, sources: StageRunRow[], completionId?: string): Promise<void> {
    const { taskId } = scope;
    const isCurrent = () => Boolean(this.taskForArchive(scope)) && (scope.onClose === true
      || (completionId !== undefined && this.store.tasks.isCurrentWorkflowCompletion(taskId, completionId)));
    const checkCurrent = () => {
      if (isCurrent()) return true;
      if (completionId !== undefined) this.activity(scope, "paseo_archive_skipped", "跳过旧一轮流程的 Workspace 归档：流程已重新打开或再次完成。");
      return false;
    };
    const candidates = new Map<string, StageRunRow>();
    for (const source of sources) {
      if (!checkCurrent()) return;
      const current = this.store.runs.getStageRun(source.id);
      if (!current || current.spawn_nonce !== source.spawn_nonce || current.connection_id !== source.connection_id) continue;
      if (!current.paseo_workspace_id && !current.paseo_agent_id) continue;
      if (!current.connection_id) {
        this.skip(scope, "Workspace", `运行 ${current.id} 缺少 Paseo 连接`);
        continue;
      }
      const run = await this.resolveWorkspace(current, current.connection_id, isCurrent);
      if (!checkCurrent()) return;
      if (!run.paseo_workspace_id) {
        this.skip(scope, "Workspace", `运行 ${run.id} 无法确认关联的 Workspace`);
        continue;
      }
      const key = JSON.stringify([run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_workspace_id]);
      if (!candidates.has(key) || run.workspace_created_by_folio === 1) candidates.set(key, run);
    }

    for (const run of candidates.values()) {
      if (!checkCurrent()) return;
      const { connection_id: connectionId, paseo_workspace_id: workspaceId } = run;
      if (!connectionId || !workspaceId) continue;
      const name = `Workspace ${workspaceId}`;
      try {
        const { endpoint_generation: generation } = this.onlineEndpoint(run);
        if (run.workspace_created_by_folio !== 1) throw new ArchiveSkip("没有本任务创建此 Workspace 的记录");
        if (this.store.runs.workspaceUsedByOtherTask(taskId, connectionId, generation, workspaceId)) throw new ArchiveSkip("Folio 中还有其他任务关联此 Workspace");
        const agents = await archiveRead(this.bridge.listAgentsForWorkspaceArchive(connectionId, generation)).catch((error: unknown) => {
          if (error instanceof ArchiveSkip) throw error;
          if (error instanceof IncompleteArchiveDirectory) throw new ArchiveSkip(error.message);
          throw new ArchiveSkip("无法确认 Paseo 当前的 Agent 目录");
        });
        // done/completed can become true again while the directory is in flight.
        if (!checkCurrent()) return;
        const connection = this.onlineEndpoint(run);
        const storedServerId = resolveServerId(connection);
        const liveServerId = this.bridge.liveServerId(connectionId);
        const serverId = liveServerId && storedServerId && liveServerId !== storedServerId ? null : liveServerId ?? storedServerId;
        // External attachments may have neither a Workspace ID nor a task label.
        const externalAgentIds = new Set(this.store.runs.listExternalAgentIdsForEndpoint(connectionId, generation));
        checkWorkspaceDirectory(agents, workspaceId, taskId, this.store.runs.listStageRuns(taskId), connection, serverId, externalAgentIds);
        // A local reference can be added while the remote directory is being read.
        if (this.store.runs.workspaceUsedByOtherTask(taskId, connectionId, generation, workspaceId)) throw new ArchiveSkip("Folio 中还有其他任务关联此 Workspace");
        await this.archiveOnce(scope, name, async () => {
          const result = await this.bridge.archiveWorkspace(connectionId, workspaceId, generation);
          if (result.error === `Workspace not found: ${workspaceId}`) throw new ArchiveSkip("Paseo 中找不到此 Workspace");
          if (result.error) throw new Error(result.error);
          if (!result.archivedAt?.trim() || result.workspaceId !== workspaceId) throw new ArchiveSkip("Paseo 未确认此 Workspace 已归档");
          if (this.closed) return;
          for (const agent of agents) {
            if (agent.archivedAt || agent.workspaceId !== workspaceId) continue;
            this.bridge.markAgentArchived(connectionId, agent, result.archivedAt, generation);
            this.onAgentArchived?.(connectionId, agent.id, generation);
          }
          this.activity(scope, "paseo_workspace_archived", `Paseo 已确认 ${name} 已归档。`);
        });
      } catch (error) {
        this.recordSkip(scope, name, error);
      }
    }
  }

  private async archiveOnce(scope: ArchiveScope, target: string, send: () => Promise<void>): Promise<boolean> {
    if (!this.taskForArchive(scope)) return false;
    const interrupt = () => this.skip(scope, target, "Folio 停机，归档结果未确认");
    if (!scope.onClose) this.interruptWrites.add(interrupt);
    try {
      await send();
      return Boolean(this.taskForArchive(scope));
    } catch (error) {
      this.recordSkip(scope, target, error);
      return false;
    } finally {
      this.interruptWrites.delete(interrupt);
    }
  }

  private async resolveWorkspace(run: StageRunRow, connectionId: string, canBind: () => boolean): Promise<StageRunRow> {
    if (run.paseo_workspace_id || !run.paseo_agent_id) return run;
    try {
      this.onlineEndpoint(run);
      const cached = this.bridge.cachedAgent(connectionId, run.paseo_agent_id)?.workspaceId?.trim();
      const workspaceId = cached || (await archiveRead(this.bridge.inspect(connectionId, run.paseo_agent_id)))?.workspaceId?.trim();
      if (!canBind()) return run;
      const current = this.store.runs.getStageRun(run.id);
      if (!current || current.paseo_agent_id !== run.paseo_agent_id || current.spawn_nonce !== run.spawn_nonce
        || !sameEndpoint(current, this.store.connections.getConnection(connectionId))) return run;
      if (!current.paseo_workspace_id && workspaceId) {
        const binding = spawnWorkspaceBinding(current, workspaceId);
        this.store.runs.updateStageRun(run.id, { ...binding, updated_at: this.stamp() });
        return { ...current, ...binding };
      }
      return current;
    } catch {
      return run;
    }
  }

  private onlineEndpoint(run: StageRunRow): ConnectionRow {
    const id = run.connection_id;
    const connection = id ? this.store.connections.getConnection(id) : null;
    if (!id || !connection) throw new ArchiveSkip("Paseo 连接不存在");
    if (!sameEndpoint(run, connection)) throw new ArchiveSkip("Paseo 连接端点已变更");
    if (!this.bridge.isLive(id)) throw new ArchiveSkip("Paseo 连接未在线");
    return connection;
  }

  private recordSkip(scope: ArchiveScope, target: string, error: unknown): void {
    // Do not persist free-form daemon errors; they may contain connection URLs or credentials.
    this.skip(scope, target, error instanceof ArchiveSkip ? error.message : "Paseo 归档失败或结果未确认");
  }

  private skip(scope: ArchiveScope, target: string, reason: string): void {
    this.activity(scope, "paseo_archive_skipped", `跳过 ${target} 归档：${reason}，可在 Paseo 手动归档。`);
  }

  private taskForArchive({ taskId, onClose }: ArchiveScope) {
    if (this.closed) return null;
    const task = this.store.tasks.getTask(taskId);
    return task && isTaskClosed(task) === (onClose === true) ? task : null;
  }

  private activity(scope: ArchiveScope, kind: string, body: string, id = newId("act")): void {
    if (!this.taskForArchive(scope)) return;
    this.store.collaboration.insertActivity({ id, task_id: scope.taskId, actor_type: "system", actor_name: "Folio", kind,
      body: redactSensitiveText(body, this.bridge.knownSecrets()), created_at: this.stamp() });
  }
}

class ArchiveSkip extends Error {}

function checkWorkspaceDirectory(agents: NormalizedAgent[], workspaceId: string, taskId: string,
  runs: StageRunRow[], connection: ConnectionRow, serverId: string | null, externalAgentIds: ReadonlySet<string>): void {
  const ownedStageAgentIds = new Set<string>();
  const ownedStageRunIds = new Set<string>();
  for (const run of runs) {
    if (run.kind !== "agent" || run.external_session === 1 || !isPaseoRun(run) || !sameEndpoint(run, connection)) continue;
    ownedStageRunIds.add(run.id);
    if (run.paseo_agent_id) ownedStageAgentIds.add(run.paseo_agent_id);
  }

  const stageOwnership = (id: string, agent?: NormalizedAgent) => {
    const labels = agent?.labels;
    const label = labels?.["folio.task_id"]?.trim();
    if (externalAgentIds.has(id) || (label && label !== taskId)) return "foreign";
    if (ownedStageAgentIds.has(id)) return "stage";
    // The directory can identify a stage not present in the agent bindings.
    // A descendant carrying inherited labels still needs the in-flight check.
    if (label === taskId && ownedStageRunIds.has(labels?.["folio.run_id"] ?? "")
      && !agent?.parentAgentId?.trim() && !labels?.["paseo.parent-agent-id"]?.trim()
      && !agent?.parentServerId?.trim() && !labels?.["paseo.parent-server-id"]?.trim()) return "stage";
    return "unproven";
  };

  let byId: Map<string, NormalizedAgent> | undefined;
  const lineage = new Map<string, boolean>();
  const isDescendant = (agentId: string) => {
    if (!byId) {
      byId = new Map();
      for (const agent of agents) if (!agent.archivedAt) byId.set(agent.id, agent);
    }
    const path = new Set<string>();
    let id: string | undefined = agentId;
    let owned = false;
    while (id && !path.has(id)) {
      const known = lineage.get(id);
      if (known !== undefined) { owned = known; break; }
      path.add(id);
      const agent = byId.get(id);
      const ownership = stageOwnership(id, agent);
      if (ownership === "foreign") break;
      const parentServerId = agent?.parentServerId?.trim() || agent?.labels?.["paseo.parent-server-id"]?.trim();
      if (parentServerId && serverId !== parentServerId) break;
      // A stage root may already have been archived and omitted by the directory.
      if (ownership === "stage") { owned = true; break; }
      id = agent?.parentAgentId?.trim() || agent?.labels?.["paseo.parent-agent-id"]?.trim();
    }
    for (const visited of path) lineage.set(visited, owned);
    return owned;
  };

  let unknownWorkspace = false;
  for (const agent of agents) {
    if (agent.archivedAt) continue;
    const inWorkspace = agent.workspaceId === workspaceId;
    if (!inWorkspace && agent.workspaceId?.trim()) continue;
    // Directly owned stage agents keep their existing archive policy.
    const ownership = stageOwnership(agent.id, agent);
    if (ownership === "stage") continue;
    if (ownership === "unproven" && isDescendant(agent.id)) {
      if (isSettledDescendant(agent)) continue;
      if (inWorkspace) throw new ArchiveSkip("Paseo 中仍有在途子孙 Agent");
    }
    if (inWorkspace) throw new ArchiveSkip("Paseo 中还有非本任务的未归档 Agent");
    unknownWorkspace = true;
  }
  if (unknownWorkspace) throw new ArchiveSkip("Paseo Agent 目录缺少 Workspace 关联，无法确认是否共享");
}

function isSettledDescendant(agent: NormalizedAgent): boolean {
  return (agent.status === "idle" || agent.status === "closed" || agent.status === "error")
    && agent.activeTurn === null && agent.pendingPermissions.length === 0 && agent.attentionReason !== "permission"
    && (agent.waitingOn ?? 0) === 0 && agent.nextTurnPending !== true;
}

function agentArchiveActivityId(runId: string): string {
  return `act_archive_${runId}`;
}

async function archiveRead<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ArchiveSkip("Paseo 请求超时，结果未确认")), 10_000);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
