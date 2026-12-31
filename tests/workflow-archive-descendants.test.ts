import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import type { NormalizedAgent } from "../shared/dto/connection.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, type FakeSession, login, sampleAgent } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human", name: "Owner" } as const;
const outcomes = ["completion", "direct close"] as const;
type Outcome = (typeof outcomes)[number];
const hostId = "srv_local";
type BindingOverrides = { external_session?: 1; paseo_endpoint_generation?: number };
type WorkspaceDirectoryFixture = {
  session: FakeSession;
  taskId: string;
  add: (...agents: NormalizedAgent[]) => void;
  agent: (patch?: Partial<NormalizedAgent>) => NormalizedAgent;
  setStoredServerId: (serverId: string) => void;
  recordRootBinding: (agentId: string, overrides: BindingOverrides) => void;
};

async function setup(archiveAgentOnStageDeliver = false) {
  const desk = await boot();
  desks.push(desk);
  const { bridge, engine, session, store } = desk;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  session.holdWaits = true;
  await bridge.watch(connectionId);
  const post = async (path: string, body: unknown) => {
    const response = await desk.app.request(`http://localhost${path}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
    expect(response.status).toBeLessThan(300);
    return response.json();
  };
  const { project: { id: projectId } } = await post("/api/projects", { name: "Archive", defaultConnectionId: connectionId, defaultCwd: "/repo" });
  const { template: { id: templateId } } = await post("/api/templates", {
    name: "Archive descendants", catalogConnectionId: connectionId, archiveAgentOnStageDeliver, archiveWorkspaceOnWorkflowComplete: true,
    stages: [{ name: "Work", kind: "agent", provider: "codex/gpt", isolateWorkspace: true }, { name: "Confirm", kind: "human_only" }],
  });
  const { task: { id: taskId } } = await post("/api/tasks", { projectId, templateId, title: "Archive" });
  bindTaskSnapshot(store, taskId, templateId);
  const current = () => store.runs.getStageRun(store.tasks.getTask(taskId)!.current_run_id!)!;
  await engine.startWorkflow(taskId, human);
  const root = current();
  const rootId = root.paseo_agent_id!;
  const workspaceId = root.paseo_workspace_id!;
  await engine.deliverStage(taskId, root.id, { kind: "agent", name: "Stage", stageRunId: root.id }, { summary: "Done" });
  await bridge.drain();

  const add = (...agents: NormalizedAgent[]) => {
    session.agents.push(...agents);
    session.emitAgents();
  };
  const agent = (patch: Partial<NormalizedAgent> = {}) => sampleAgent({ id: "child", workspaceId, status: "closed", parentAgentId: rootId, ...patch });
  const finish = async (outcome: Outcome) => {
    const approval = current();
    if (outcome === "completion") await engine.approveStage(taskId, approval.task_stage_id, human, { expectedRunId: approval.id, summary: "Confirmed" });
    else await engine.closeTask(taskId, human, { expectedRunId: approval.id, reason: "No longer needed" });
    await bridge.drain();
    expect(store.tasks.getTask(taskId)?.workflow_state).toBe(outcome === "completion" ? "completed" : "closed");
    return store.collaboration.listActivity(taskId).filter((row) => row.kind === "paseo_archive_skipped").map((row) => row.body);
  };
  const setStoredServerId = (id: string) => store.db.prepare("UPDATE connections SET server_id = ? WHERE id = ?").run(id, connectionId);
  const recordRootBinding = (agentId: string, { external_session, ...binding }: BindingOverrides) => {
    const id = `run_history_${agentId}`;
    store.runs.insertStageRun({ ...root, id, attempt: 2, status: "delivered", paseo_agent_id: agentId, ...binding });
    if (external_session) store.runs.markExternalSession(id);
  };
  return { ...desk, add, agent, finish, post, projectId: projectId as string, connectionId, workspaceId, rootId, rootRunId: root.id, taskId: taskId as string, setStoredServerId, recordRootBinding };
}

describe.each(outcomes)("workspace descendant guard on %s", (outcome) => {
  it.each([false, true])("archives settled descendants (root previously archived: %s)", async (rootArchived) => {
    const f = await setup(rootArchived);
    expect(f.session.agents.some(({ id }) => id === f.rootId)).toBe(!rootArchived);
    if (rootArchived) f.setStoredServerId(hostId);
    else f.session.serverId = hostId;
    // Reverse directory order; a label-only hop, a normalized hop without a
    // server ID, and a settled descendant with no workspace association.
    f.add(
      f.agent({ id: "grandchild", parentAgentId: "child", status: "idle" }),
      f.agent({ parentAgentId: undefined, labels: { "paseo.parent-agent-id": f.rootId, "paseo.parent-server-id": hostId } }),
      f.agent({ id: "unknown-workspace", status: "error", workspaceId: null }),
      f.agent({ id: "other-workspace", parentAgentId: null, status: "running", workspaceId: "elsewhere" }),
    );
    const notifications = vi.fn();
    const unsubscribe = f.bridge.onAgentArchived(notifications);
    try {
      expect(await f.finish(outcome)).toEqual([]);
      expect(f.session.archivedWorkspaces).toEqual([f.workspaceId]);
      const affected = rootArchived ? ["child", "grandchild"] : [f.rootId, "child", "grandchild"];
      const archivedAt = f.bridge.cachedAgent(f.connectionId, "child")?.archivedAt;
      expect(archivedAt).toBeTruthy();
      for (const id of affected) {
        expect(f.bridge.cachedAgent(f.connectionId, id)?.archivedAt).toBe(archivedAt);
        expect(JSON.parse(f.store.connections.getObservation(f.connectionId, id)!.payload_json)).toMatchObject({ archivedAt });
      }
      expect(notifications.mock.calls.map(([, id]) => id).sort()).toEqual(affected.sort());
      for (const id of ["unknown-workspace", "other-workspace"]) expect(f.bridge.cachedAgent(f.connectionId, id)?.archivedAt).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("resolves a visible stage using its run labels before it is locally bound", async () => {
    const f = await setup();
    f.add(
      f.agent({ id: "discovered-root", parentAgentId: null, status: "running", labels: { "folio.task_id": f.taskId, "folio.run_id": f.rootRunId } }),
      f.agent({ parentAgentId: "discovered-root" }),
    );
    expect(await f.finish(outcome)).toEqual([]);
    expect(f.session.archivedWorkspaces).toEqual([f.workspaceId]);
  });

  const activeCases: Array<[string, Partial<NormalizedAgent>]> = [
    ["running", { status: "running" }],
    ["initializing", { status: "initializing" }],
    ["unknown", { status: "unknown" }],
    ["active turn", { activeTurn: { turnId: "turn", startedAt: null } }],
    ["pending permission", { pendingPermissions: [{ id: "perm", name: "Shell", kind: "tool", title: null, description: null }] }],
    ["permission attention", { attentionReason: "permission" }],
    ["background work", { waitingOn: 1 }],
    ["queued turn", { nextTurnPending: true }],
  ];
  it.each(activeCases)("does not archive with %s", async (_label, patch) => {
    const f = await setup();
    f.add(f.agent(), f.agent({ id: "grandchild", parentAgentId: "child", status: "idle", ...patch }));
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("仍有在途子孙 Agent")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("does not archive if an active descendant has no workspace association", async () => {
    const f = await setup();
    f.add(f.agent({ workspaceId: null, waitingOn: 1 }));
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("目录缺少 Workspace 关联")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("still checks activity when a descendant carries the stage labels", async () => {
    const f = await setup();
    f.add(f.agent({ status: "running", labels: { "folio.task_id": f.taskId, "folio.run_id": f.rootRunId } }));
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("仍有在途子孙 Agent")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  const unprovenCases: Array<[string, (f: WorkspaceDirectoryFixture) => void]> = [
    ["an unrelated agent", (f) => f.add(f.agent({ parentAgentId: null }))],
    ["a task label without a stage binding or lineage", (f) => f.add(f.agent({ parentAgentId: null, labels: { "folio.task_id": f.taskId } }))],
    ["a genuine cross-host edge", (f) => {
      f.session.serverId = hostId;
      f.add(f.agent(), f.agent({ id: "grandchild", parentAgentId: "child", parentServerId: "srv_other" }));
    }],
    ["an unverified server ID", (f) => f.add(f.agent({ parentServerId: hostId }))],
    ["conflicting server IDs", (f) => {
      f.session.serverId = hostId;
      f.setStoredServerId("srv_other");
      f.add(f.agent({ parentServerId: hostId }));
    }],
    ["an external agent tagged as this task", (f) => {
      f.recordRootBinding("external", { external_session: 1 });
      f.add(f.agent({ id: "external", labels: { "folio.task_id": f.taskId } }));
    }],
    ["a child of an external agent outside the workspace", (f) => {
      f.recordRootBinding("external", { external_session: 1 });
      f.add(f.agent({ id: "external", workspaceId: "elsewhere" }), f.agent({ parentAgentId: "external" }));
    }],
    ["a self-loop", (f) => f.add(f.agent({ parentAgentId: "child" }))],
    ["a two-node cycle", (f) => f.add(f.agent({ parentAgentId: "grandchild" }), f.agent({ id: "grandchild", parentAgentId: "child" }))],
    ["a missing parent", (f) => f.add(f.agent({ parentAgentId: "absent" }))],
    ["a descendant tagged as another task", (f) => f.add(f.agent({ labels: { "folio.task_id": "other-task" } }))],
    ["an ancestor tagged as another task", (f) => f.add(
      f.agent({ workspaceId: "elsewhere", labels: { "folio.task_id": "other-task" } }),
      f.agent({ id: "grandchild", parentAgentId: "child" }),
    )],
  ];
  it.each(unprovenCases)("fails closed for %s", async (_label, seed) => {
    const f = await setup();
    seed(f);
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("非本任务的未归档 Agent")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("does not use a stage parent from another endpoint generation", async () => {
    const f = await setup();
    f.recordRootBinding("old-root", { paseo_endpoint_generation: 1 });
    f.add(f.agent({ parentAgentId: "old-root" }));
    expect(await f.finish(outcome)).toEqual(expect.arrayContaining([
      expect.stringContaining("连接端点已变更"), expect.stringContaining("非本任务的未归档 Agent"),
    ]));
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("fails closed for an unrelated agent with no workspace association", async () => {
    const f = await setup();
    f.add(f.agent({ parentAgentId: null, workspaceId: null }));
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("目录缺少 Workspace 关联")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("does not admit an unlabelled descendant attached to another task without a workspace", async () => {
    const f = await setup();
    f.add(f.agent({ workspaceId: null, cwd: "/repo" }));
    const { template } = await f.post("/api/templates", {
      name: "Attach external", catalogConnectionId: f.connectionId, stages: [{ name: "Work", kind: "agent", provider: "codex/gpt" }],
    });
    const { task } = await f.post("/api/tasks", { projectId: f.projectId, templateId: template.id, title: "External owner" });
    f.session.failUpdateAgentLabels = new Error("Label update unavailable");
    const { run } = await f.post(`/api/tasks/${task.id}/attach-session`, { connectionId: f.connectionId, agentId: "child", templateId: template.id });
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({ external_session: 1, paseo_workspace_id: null });
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("目录缺少 Workspace 关联")]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it.each(["directory only", "subscription removed before receipt"])("persists and notifies a confirmed archive for %s", async (kind) => {
    const f = await setup();
    f.session.agents.push(f.agent());
    if (kind === "subscription removed before receipt") {
      f.session.emitAgents();
      f.session.archiveWorkspaceHook = () => {
        f.session.agents = f.session.agents.filter(({ id }) => id !== "child");
        f.session.emitAgents();
        return null;
      };
    }
    const notifications = vi.fn();
    const unsubscribe = f.bridge.onAgentArchived(notifications);
    try {
      expect(await f.finish(outcome)).toEqual([]);
      expect(f.session.archivedWorkspaces).toEqual([f.workspaceId]);
      const archivedAt = f.bridge.cachedAgent(f.connectionId, "child")?.archivedAt;
      expect(archivedAt).toBeTruthy();
      expect(JSON.parse(f.store.connections.getObservation(f.connectionId, "child")!.payload_json)).toMatchObject({ archivedAt });
      expect(notifications).toHaveBeenCalledWith(f.connectionId, "child", archivedAt, expect.any(Number));
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { error: "Remote archive failed", archivedAt: null },
    { error: null, archivedAt: null },
    { error: null, archivedAt: "2026-11-30T00:00:00.000Z", workspaceId: "wrong-workspace" },
  ])("leaves agent cache untouched after an unconfirmed receipt %j", async (receipt) => {
    const f = await setup();
    f.add(f.agent());
    const archive = vi.spyOn(f.session, "archiveWorkspace").mockResolvedValue({ workspaceId: f.workspaceId, ...receipt });
    expect(await f.finish(outcome)).toEqual([expect.stringContaining("未确认")]);
    expect(archive.mock.calls).toEqual([[f.workspaceId]]);
    expect(f.bridge.cachedAgent(f.connectionId, f.rootId)?.archivedAt).toBeNull();
    expect(f.bridge.cachedAgent(f.connectionId, "child")?.archivedAt).toBeNull();
  });
});
