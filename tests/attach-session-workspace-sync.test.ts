import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDto } from "@shared/dto/task.js";
import type { WorkflowTemplateDto } from "@shared/dto/workflow.js";
import { type OpenedFolio } from "../server/open.js";
import { WorkspaceLabelSync } from "../server/domain/workspace-label-sync.js";
import { WorkspaceTitleSync } from "../server/domain/workspace-title-sync.js";
import {
  authed,
  bindRunToken,
  boot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  login,
  sampleAgent,
  withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human" as const, name: "审批人" };

function worktreeAgent(overrides: Partial<ReturnType<typeof sampleAgent>> = {}) {
  return sampleAgent({
    id: "ext-wt",
    title: "外部开发会话",
    provider: "codex",
    model: "gpt",
    cwd: "/repo/.paseo/worktrees/ext",
    workspaceId: "ws_ext",
    isWorktree: true,
    mainRepoRoot: "/repo",
    status: "idle",
    ...overrides,
  });
}

async function setup(options: { maxConcurrency?: number } = {}) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.workspaceLabelsSupported = true;
  const desk = await boot({ session });
  desks.push(desk);
  // Close boot's debounced background syncs so each test drives deterministic sync instances.
  await desk.workspaceLabelSync.close();
  await desk.workspaceTitleSync.close();
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const auth = await login(desk.app, desk.passphrase);
  const req = (method: string, url: string, body?: unknown) =>
    desk.app.request(`http://localhost${url}`, authed(auth, {
      method,
      body: body === undefined ? undefined : JSON.stringify(withStoredVersion(desk.store, method, url, body)),
    }));
  const tokenRes = await req("POST", "/api/tokens", { name: "Admin", scope: "admin" });
  expect(tokenRes.status).toBe(201);
  const adminToken = (await tokenRes.json() as { secret: string }).secret;
  const agentReq = (method: string, url: string, body?: unknown) =>
    desk.app.request(`http://localhost/api/agent/v1${url}`, {
      method,
      headers: { authorization: `Bearer ${adminToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const projRes = await req("POST", "/api/projects", {
    name: "同步防护项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  });
  expect(projRes.status).toBe(201);
  const projectId = (await projRes.json()).project.id as string;
  if ((options.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options.maxConcurrency!);
  const template = async (stages: Array<Record<string, unknown>>) => {
    const res = await req("POST", "/api/templates", {
      name: `模板-${Math.random().toString(36).slice(2, 6)}`,
      catalogConnectionId: connectionId,
      stages,
    });
    expect(res.status).toBe(201);
    return (await res.json()).template as WorkflowTemplateDto;
  };
  return { ...desk, session, connectionId, projectId, req, agentReq, template };
}

/**
 * Drives Task A naturally into Stage 1 `waiting_slot` with a Folio-created
 * isolated workspace on Stage 0 while Task B holds the project's single slot.
 */
async function prepareWaitingSlotTask(
  f: Awaited<ReturnType<typeof setup>>,
  workspaceId: string,
  title = "Owned",
) {
  const tpl = await f.template([
    { name: "实现", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
    { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: false },
  ]);
  const taskA = (await (await f.req("POST", "/api/tasks", {
    projectId: f.projectId, templateId: tpl.id, title,
  })).json() as { task: TaskDto }).task;
  f.session.createdWorkspaceId = workspaceId;
  await f.engine.startWorkflow(taskA.id, human);
  await f.bridge.drain();
  const runA0 = f.store.tasks.getTask(taskA.id)!.current_run_id!;
  const runA0Token = bindRunToken(f.store, runA0);
  const deliverA0 = await f.app.request(`http://localhost/api/agent/v1/tasks/${taskA.id}/deliver`, {
    method: "POST",
    headers: { authorization: `Bearer ${runA0Token}`, "content-type": "application/json" },
    body: JSON.stringify({ summary: "首段交付" }),
  });
  expect(deliverA0.status).toBe(200);
  await f.bridge.drain();

  // Task B takes the single project slot so approving A's stage 0 parks A in waiting_slot on stage 1.
  const taskB = (await (await f.req("POST", "/api/tasks", {
    projectId: f.projectId, templateId: tpl.id, title: "Slot Holder",
  })).json() as { task: TaskDto }).task;
  f.session.createdWorkspaceId = `${workspaceId}_holder`;
  await f.engine.startWorkflow(taskB.id, human);
  await f.bridge.drain();

  const stagesA = f.store.workflow.listTaskStages(taskA.id);
  const approveA0 = await f.req("POST", `/api/tasks/${taskA.id}/stages/${stagesA[0]!.id}/approve`, {
    summary: "批准首段",
    expectedRunId: runA0,
  });
  expect(approveA0.status).toBe(200);
  await f.bridge.drain();
  expect(f.store.tasks.getTask(taskA.id)?.workflow_state).toBe("waiting_slot");
  expect(f.store.tasks.getTask(taskA.id)?.current_stage_id).toBe(stagesA[1]!.id);
  return { taskA, taskB, stagesA, tpl };
}

describe("attach_session workspace label & title sync guardrails (B6 & B7)", () => {
  for (const mode of ["deliver", "adopt"] as const) {
    for (const emitDirectory of [false, true] as const) {
      it(`B6 (${mode}, cache=${emitDirectory ? "present" : "missing"}): protects shared workspace from label/title writes and delete cleanup`, async () => {
        const f = await setup({ maxConcurrency: 1 });
        const wsId = `ws_b6_${mode}_${emitDirectory ? "hit" : "miss"}`;
        const { taskA, stagesA } = await prepareWaitingSlotTask(f, wsId, "Owned");

        // Initial sync mounts "Folio" label and "Owned" title on the exclusive Folio workspace.
        const labelSync = new WorkspaceLabelSync(f.store, f.bridge, { debounceMs: 0 });
        const titleSync = new WorkspaceTitleSync(f.store, f.bridge, { debounceMs: 0 });
        labelSync.start();
        titleSync.start();
        await labelSync.flush();
        await titleSync.flush();
        expect(f.session.workspaceLabels.get(wsId)).toContain("Folio");
        expect(f.session.workspaceTitles.get(wsId)).toBe("Owned");
        f.session.workspaceLabelCalls = [];
        f.session.workspaceTitleCalls = [];

        // Add unarchived idle external session in A's workspace; withhold emitAgents when testing cache miss.
        const extId = `ext-b6-${mode}-${emitDirectory ? "hit" : "miss"}`;
        f.session.agents.push(worktreeAgent({
          id: extId,
          workspaceId: wsId,
          cwd: "/repo/.paseo/worktrees/owned",
          status: "idle",
        }));
        if (emitDirectory) f.session.emitAgents();

        const attachRes = await f.agentReq("POST", `/tasks/${taskA.id}/attach-session`, {
          agentId: extId,
          stageId: stagesA[1]!.id,
          mode,
          ...(mode === "deliver" ? { summary: "外部交付" } : {}),
        });
        expect(attachRes.status).toBe(201);
        const attachBody = await attachRes.json() as { labelSync: { synced: boolean } };
        expect(attachBody.labelSync.synced).toBe(true);

        const extAgent = f.session.agents.find((a) => a.id === extId)!;
        extAgent.labels = { ...(extAgent.labels ?? {}), "folio.task_id": taskA.id };
        if (emitDirectory) {
          f.session.emitAgents();
        } else {
          expect(f.bridge.cachedAgents(f.connectionId).some((a) => a.id === extId)).toBe(false);
        }

        // Flush both syncs -> no label or title mutation on shared workspace.
        labelSync.reconcileTask(taskA.id);
        titleSync.reconcileTask(taskA.id);
        await labelSync.flush();
        await titleSync.flush();
        expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === wsId)).toEqual([]);
        expect(f.session.workspaceTitleCalls.filter((c) => c.workspaceId === wsId)).toEqual([]);

        // Rename task -> remote workspace title MUST stay "Owned".
        expect((await f.req("PATCH", `/api/tasks/${taskA.id}`, { title: "Changed" })).status).toBe(200);
        labelSync.reconcileTask(taskA.id);
        titleSync.reconcileTask(taskA.id);
        await labelSync.flush();
        await titleSync.flush();
        expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === wsId)).toEqual([]);
        expect(f.session.workspaceTitleCalls.filter((c) => c.workspaceId === wsId)).toEqual([]);
        expect(f.session.workspaceTitles.get(wsId)).toBe("Owned");

        // Delete task -> existing "Folio" label MUST NOT be removed on shared workspace.
        expect((await f.req("DELETE", `/api/tasks/${taskA.id}`)).status).toBe(200);
        await labelSync.flush();
        await titleSync.flush();
        expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === wsId)).toEqual([]);
        expect(f.session.workspaceLabels.get(wsId)).toContain("Folio");

        await labelSync.close();
        await titleSync.close();
      });
    }
  }

  it("B6 control: separate exclusive workspace on the same task still syncs labels, title, and delete cleanup", async () => {
    const f = await setup({ maxConcurrency: 1 });
    const tpl = await f.template([
      { name: "实现", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, cwd: "/repo", autoAdvance: false },
      { name: "独立外部收尾", kind: "agent", provider: "codex/gpt", cwd: "/repo-b", autoAdvance: false },
    ]);
    const taskA = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "Multi-WS Initial",
    })).json() as { task: TaskDto }).task;
    f.session.createdWorkspaceId = "ws_exclusive_ctrl";
    await f.engine.startWorkflow(taskA.id, human);
    await f.bridge.drain();
    const runA0 = f.store.tasks.getTask(taskA.id)!.current_run_id!;
    const runA0Token = bindRunToken(f.store, runA0);
    expect((await f.app.request(`http://localhost/api/agent/v1/tasks/${taskA.id}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${runA0Token}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "首段交付" }),
    })).status).toBe(200);
    await f.bridge.drain();

    const taskB = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "Holder",
    })).json() as { task: TaskDto }).task;
    f.session.createdWorkspaceId = "ws_holder_ctrl";
    await f.engine.startWorkflow(taskB.id, human);
    await f.bridge.drain();

    const stagesA = f.store.workflow.listTaskStages(taskA.id);
    expect((await f.req("POST", `/api/tasks/${taskA.id}/stages/${stagesA[0]!.id}/approve`, {
      summary: "批准", expectedRunId: runA0,
    })).status).toBe(200);
    await f.bridge.drain();

    // Attach external session on a DIFFERENT workspace (ws_other_ext), without emitting directory.
    f.session.agents.push(sampleAgent({ id: "ext-sep-ws", cwd: "/repo-b", workspaceId: "ws_other_ext", status: "idle" }));
    expect((await f.agentReq("POST", `/tasks/${taskA.id}/attach-session`, {
      agentId: "ext-sep-ws", stageId: stagesA[1]!.id, mode: "deliver", summary: "外部收尾",
    })).status).toBe(201);

    const labelSync = new WorkspaceLabelSync(f.store, f.bridge, { debounceMs: 0 });
    const titleSync = new WorkspaceTitleSync(f.store, f.bridge, { debounceMs: 0 });
    labelSync.start();
    titleSync.start();
    await labelSync.flush();
    await titleSync.flush();

    // Exclusive ws_exclusive_ctrl still gets Folio label and title; ws_other_ext is untouched.
    expect(f.session.workspaceLabels.get("ws_exclusive_ctrl")).toContain("Folio");
    expect(f.session.workspaceTitles.get("ws_exclusive_ctrl")).toBe("Multi-WS Initial");
    expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === "ws_other_ext")).toEqual([]);
    expect(f.session.workspaceTitleCalls.filter((c) => c.workspaceId === "ws_other_ext")).toEqual([]);

    // Rename syncs to ws_exclusive_ctrl, and DELETE cleans up ws_exclusive_ctrl's label.
    expect((await f.req("PATCH", `/api/tasks/${taskA.id}`, { title: "Multi-WS Renamed" })).status).toBe(200);
    titleSync.reconcileTask(taskA.id);
    await titleSync.flush();
    expect(f.session.workspaceTitles.get("ws_exclusive_ctrl")).toBe("Multi-WS Renamed");

    expect((await f.req("DELETE", `/api/tasks/${taskA.id}`)).status).toBe(200);
    await labelSync.flush();
    expect(f.session.workspaceLabels.get("ws_exclusive_ctrl")).not.toContain("Folio");

    await labelSync.close();
    await titleSync.close();
  });

  for (const mode of ["adopt", "deliver"] as const) {
    it(`B7 (${mode}): suppresses compensation label removal when first set(true) settles after deleting a task with an attached external session`, async () => {
      const f = await setup({ maxConcurrency: 1 });
      const wsId = `ws_b7_${mode}`;
      const { taskA, stagesA } = await prepareWaitingSlotTask(f, wsId, "InFlight");

      // Clear any residual state so our controlled labelSync performs the first set(true).
      f.store.db.prepare("DELETE FROM paseo_workspace_label_state WHERE task_id = ?").run(taskA.id);
      f.session.workspaceLabels.delete(wsId);
      f.session.workspaceLabelCalls = [];

      const setGate = Promise.withResolvers<void>();
      f.session.workspaceLabelSetGate = setGate.promise;
      const labelSync = new WorkspaceLabelSync(f.store, f.bridge, { debounceMs: 0 });
      labelSync.reconcileTask(taskA.id);
      const flushPromise = labelSync.flush();

      // Wait until the first set(true) RPC is in-flight on wsId.
      await vi.waitFor(() => {
        expect(f.session.workspaceLabelCalls.some((c) => c.workspaceId === wsId && c.op === "set" && c.assigned === true)).toBe(true);
      });

      // While set(true) is in-flight, attach external session in wsId (with full directory updates) and then delete Task A.
      const extId = `ext-b7-${mode}`;
      f.session.agents.push(worktreeAgent({
        id: extId,
        workspaceId: wsId,
        cwd: "/repo/.paseo/worktrees/owned",
        status: "idle",
      }));
      f.session.emitAgents();

      const attachRes = await f.agentReq("POST", `/tasks/${taskA.id}/attach-session`, {
        agentId: extId,
        stageId: stagesA[1]!.id,
        mode,
        ...(mode === "deliver" ? { summary: "外部交付" } : {}),
      });
      expect(attachRes.status).toBe(201);
      const extAgent = f.session.agents.find((a) => a.id === extId)!;
      extAgent.labels = { ...(extAgent.labels ?? {}), "folio.task_id": taskA.id };
      f.session.emitAgents();

      expect((await f.req("DELETE", `/api/tasks/${taskA.id}`)).status).toBe(200);

      // Release in-flight set(true) receipt and let labelSync finish.
      f.session.workspaceLabelSetGate = null;
      setGate.resolve();
      await flushPromise;

      // Compensation path MUST NOT issue set(false) on shared wsId.
      expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === wsId && c.op === "set" && c.assigned === false)).toEqual([]);
      expect(f.session.workspaceLabels.get(wsId)).toContain("Folio");
      await labelSync.close();
    });
  }

  it("B7 control: exclusive workspace without external session still executes compensation set(false) when deleted mid-mount", async () => {
    const f = await setup({ maxConcurrency: 1 });
    const wsId = "ws_b7_exclusive_ctrl";
    const { taskA } = await prepareWaitingSlotTask(f, wsId, "InFlight Exclusive");

    f.store.db.prepare("DELETE FROM paseo_workspace_label_state WHERE task_id = ?").run(taskA.id);
    f.session.workspaceLabels.delete(wsId);
    f.session.workspaceLabelCalls = [];

    const setGate = Promise.withResolvers<void>();
    f.session.workspaceLabelSetGate = setGate.promise;
    const labelSync = new WorkspaceLabelSync(f.store, f.bridge, { debounceMs: 0 });
    labelSync.reconcileTask(taskA.id);
    const flushPromise = labelSync.flush();

    await vi.waitFor(() => {
      expect(f.session.workspaceLabelCalls.some((c) => c.workspaceId === wsId && c.op === "set" && c.assigned === true)).toBe(true);
    });

    // No external session attached -> deleting Task A mid-mount MUST compensate with set(false).
    expect((await f.req("DELETE", `/api/tasks/${taskA.id}`)).status).toBe(200);

    f.session.workspaceLabelSetGate = null;
    setGate.resolve();
    await flushPromise;

    expect(f.session.workspaceLabelCalls.filter((c) => c.workspaceId === wsId && c.op === "set" && c.assigned === false)).toHaveLength(1);
    expect(f.session.workspaceLabels.get(wsId) ?? []).not.toContain("Folio");
    await labelSync.close();
  });
});
