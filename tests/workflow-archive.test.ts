import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageRunDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { TaskDto } from "../shared/dto/task.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { IncompleteArchiveDirectory } from "../server/domain/ports/paseo.js";
import { activeRunningTaskCount, authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, sampleAgent, withStoredMcpVersion, withStoredVersion } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human", name: "Owner" } as const;
const agentStage = (overrides: Record<string, unknown> = {}) => ({ name: "执行", kind: "agent", provider: "codex/gpt", ...overrides });
const humanStage = { name: "确认", kind: "human_only" };

function gate() {
  const event = new EventEmitter();
  return { promise: once(event, "release"), release: () => event.emit("release") };
}

async function setup() {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (method: string, path: string, body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, path, body);
    return desk.app.request(`http://localhost${path}`, authed(auth, { method, body: payload === undefined ? undefined : JSON.stringify(payload) }));
  };
  const projectId = (await (await request("POST", "/api/projects", { name: "测试", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json()).project.id as string;
  async function template(stages: unknown[], archiveAgentOnStageDeliver?: boolean, archiveWorkspaceOnWorkflowComplete?: boolean) {
    const result = await request("POST", "/api/templates", { name: "归档测试", catalogConnectionId: connectionId, stages, archiveAgentOnStageDeliver, archiveWorkspaceOnWorkflowComplete, reuseStageAgent: false });
    expect(result.status).toBeLessThan(300);
    return (await result.json()).template as WorkflowTemplateDto;
  }
  async function task(templateId: string | null) {
    const result = await request("POST", "/api/tasks", { projectId, title: "任务", templateId });
    expect(result.status).toBeLessThan(300);
    const created = (await result.json()).task as TaskDto;
    if (templateId) bindTaskSnapshot(desk.store, created.id, templateId);
    return created;
  }
  const run = (taskId: string) => desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
  const deliver = (taskId: string) => desk.engine.deliverStage(taskId, run(taskId).id, { kind: "agent", name: "Agent", stageRunId: run(taskId).id }, { summary: "完成" });
  return { ...desk, request, template, task, run, deliver, connectionId };
}

describe("workflow Paseo archive policy", () => {
  it.each([[false, false], [true, false], [false, true], [true, true]])("on direct close applies Workspace=%s independently of Agent=%s", async (workspace, agent) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage(), agentStage()], agent, workspace);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const result = await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: run.id });
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual(workspace ? [run.paseo_workspace_id] : []);
    expect(result.remoteNotice).toMatchObject({ remoteStopped: false, workspaceArchiveOnClose: workspace });
    expect(f.session.archivedAgents).toEqual([]);
    expect(f.session.creates).toHaveLength(1);
    expect(f.store.runs.listStageRuns(id)).toMatchObject([{ id: run.id, status: "canceled" }]);
    const kinds = f.store.collaboration.listActivity(id).map((row) => row.kind);
    expect(kinds).not.toContain("paseo_archive_skipped");
    expect(kinds.includes("paseo_workspace_archived")).toBe(workspace);
  });

  it.each(["human", "delay", "second Agent"])("on direct close from %s archives distinct eligible Workspaces only once", async (next) => {
    const f = await setup();
    const nextStage = next === "human" ? humanStage : next === "delay" ? { name: "Delay", kind: "delay", delaySeconds: 30 } : agentStage();
    const { id: templateId } = await f.template([agentStage(), agentStage({ isolateWorkspace: true }), nextStage], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    f.session.createdWorkspaceId = "isolated-second";
    await f.deliver(id);
    await f.bridge.drain();
    await f.deliver(id);
    const current = f.run(id);
    const result = await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: current.id });
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual(["workspace_1", "isolated-second"]);
    expect(result.task).toMatchObject({ status: "closed", workflow_state: "closed" });
    expect(f.store.runs.listStageRuns(id).map((run) => run.status)).toEqual(["delivered", "delivered", "canceled"]);
    expect(f.session.archivedAgents).toEqual([]);
    expect(f.store.collaboration.listActivity(id).filter((row) => row.kind === "paseo_workspace_archived")).toHaveLength(2);
  });

  it.each(["failure", "no confirmation", "timeout"])("on direct close returns before a Workspace %s and records no false success", async (receipt) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const pending = gate();
    const archive = vi.spyOn(f.session, "archiveWorkspace").mockImplementation(async (workspaceId) => {
      await pending.promise;
      if (receipt === "timeout") throw new Error("Paseo request timed out: folio_run_private");
      return { workspaceId, archivedAt: null, error: receipt === "failure" ? "remote secret folio_run_private" : null };
    });
    try {
      const { task } = await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: run.id });
      expect(task).toMatchObject({ status: "closed", workflow_state: "closed" });
      await setImmediate();
      expect(f.store.collaboration.listActivity(id).map((row) => row.kind)).not.toContain("paseo_workspace_archived");
    } finally {
      pending.release();
      await f.bridge.drain();
    }
    expect(archive.mock.calls).toEqual([[run.paseo_workspace_id]]);
    const activity = f.store.collaboration.listActivity(id);
    expect(activity.filter((row) => row.kind === "paseo_workspace_archived")).toEqual([]);
    expect(activity.filter((row) => row.kind === "paseo_archive_skipped").map((row) => row.body)).toEqual([
      expect.stringMatching(/未确认.*可在 Paseo 手动归档/),
    ]);
    expect(JSON.stringify(activity)).not.toContain("folio_run_private");
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "closed", workflow_state: "closed" });
  });

  it("does not backfill a previously closed Workspace at startup or reconnect", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], false, false);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    await f.engine.closeTask(id, human, { reason: "Historical closure", expectedRunId: run.id });
    // Model a legacy closure: the policy was on but there was no archive-on-close request.
    f.store.tasks.updateTask(id, { archive_workspace_on_workflow_complete: 1, updated_at: f.store.tasks.getTask(id)!.updated_at });
    await f.bridge.unwatch(f.connectionId, false);
    await f.engine.start();
    await f.bridge.watch(f.connectionId);
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual([]);
    expect(f.store.collaboration.listActivity(id).filter((row) => row.kind.startsWith("paseo_archive") || row.kind === "paseo_workspace_archived")).toEqual([]);
    expect(await (await f.request("GET", `/api/tasks/${id}`)).json()).toMatchObject({
      task: { status: "closed", workflowState: "closed", closeReason: "Historical closure", archiveWorkspaceOnWorkflowComplete: true },
      closePreview: { remoteNotice: { workspaceArchiveOnClose: false } },
    });
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("independently applies Agent=%s / Workspace=%s and reuses the owner", async (agent, workspace) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true }), agentStage({ autoAdvance: false })], agent, workspace);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    await f.deliver(id);
    await f.bridge.drain();
    const second = f.run(id);
    expect(second.paseo_agent_id).not.toBe(first.paseo_agent_id);
    expect(f.session.creates[1]?.options.workspaceId).toBe(first.paseo_workspace_id);
    expect(f.session.archivedAgents).toEqual(agent ? [first.paseo_agent_id] : []);
    expect(f.session.archivedWorkspaces).toEqual([]);
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
    expect(f.session.archivedAgents).toEqual(agent ? [first.paseo_agent_id, second.paseo_agent_id] : []);
    expect(f.session.archivedWorkspaces).toEqual([]);
    await f.engine.acceptTask(id, human, second.id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(f.session.archivedAgents).toEqual(agent ? [first.paseo_agent_id, second.paseo_agent_id] : []);
    expect(f.session.archivedWorkspaces).toEqual(workspace ? [first.paseo_workspace_id] : []);
  });

  const unsafe = ["local shared", "remote unlabelled", "remote foreign", "remote background", "remote unknown Workspace", "origin unknown", "retargeted", "directory failed", "directory incomplete", "offline"] as const;
  it.each((["completion", "direct close"] as const).flatMap((trigger) => unsafe.map((reason) => [trigger, reason] as const)))("%s skips unsafe Workspace: %s", async (trigger, reason) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage(), humanStage], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    await f.deliver(id);
    if (reason === "local shared") {
      const other = await f.task(templateId);
      await f.engine.startWorkflow(other.id, human);
      f.session.agents = f.session.agents.filter((item) => item.id !== f.run(other.id).paseo_agent_id);
    } else if (reason.startsWith("remote")) {
      f.session.agents.push(sampleAgent({ id: "outside", workspaceId: reason === "remote unknown Workspace" ? null : first.paseo_workspace_id, background: reason === "remote background",
        labels: reason === "remote foreign" ? { "folio.task_id": "other" } : {} }));
    } else if (reason === "origin unknown") {
      f.store.db.prepare("UPDATE stage_runs SET workspace_created_by_folio = 0, workspace_creation_nonce = NULL WHERE id = ?").run(first.id);
    } else if (reason === "retargeted") {
      f.store.db.prepare("UPDATE connections SET endpoint_generation = endpoint_generation + 1 WHERE id = ?").run(f.connectionId);
    } else if (reason === "directory failed") {
      f.session.failList = new Error("do not log this remote text folio_run_private");
    } else if (reason === "directory incomplete") {
      f.session.failList = new IncompleteArchiveDirectory();
    } else {
      await f.bridge.unwatch(f.connectionId, false);
    }
    const last = f.run(id);
    if (trigger === "completion") await f.engine.approveStage(id, last.task_stage_id, human, { expectedRunId: last.id, summary: "确认" });
    else await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: last.id });
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe(trigger === "completion" ? "completed" : "closed");
    expect(f.session.archivedWorkspaces).toEqual([]);
    const skipped = f.store.collaboration.listActivity(id).filter((item) => item.kind === "paseo_archive_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.body).toContain(first.paseo_workspace_id);
    expect(skipped[0]?.body).not.toContain("folio_run_private");
  });

  it("archives distinct bound Workspaces even when one call fails; the terminal Agent is archived first", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage(), agentStage({ isolateWorkspace: true }), agentStage()], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    f.session.createdWorkspaceId = "second-workspace";
    await f.deliver(id);
    await f.bridge.drain();
    await f.deliver(id);
    await f.bridge.drain();
    const finalAgent = f.run(id).paseo_agent_id;
    const order: string[] = [];
    const list = f.session.listAgents.bind(f.session);
    f.session.listAgents = async (options?: { includeBackground: true }) => {
      order.push(`list:${options?.includeBackground}`);
      return list();
    };
    f.session.archiveAgentHook = (agentId) => { order.push(`agent:${agentId}`); };
    f.session.archiveWorkspaceHook = (workspaceId) => {
      order.push(`workspace:${workspaceId}`);
      return workspaceId === "workspace_1" ? "remote failed: folio_run_private" : null;
    };
    await f.bridge.drain();
    order.length = 0;
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual(["workspace_1", "second-workspace"]);
    expect(order).toEqual([`agent:${finalAgent}`, "list:true", "workspace:workspace_1", "list:true", "workspace:second-workspace"]);
    expect(f.store.collaboration.listActivity(id).filter((row) => row.kind === "paseo_workspace_archived")).toHaveLength(1);
    expect(f.store.collaboration.listActivity(id).find((row) => row.kind === "paseo_archive_skipped")?.body).not.toContain("folio_run_private");
  });

  it("does not report the daemon's missing Workspace response as an archive failure", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const workspaceId = f.run(id).paseo_workspace_id;
    f.session.archiveWorkspaceHook = (target) => `Workspace not found: ${target}`;
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual([workspaceId]);
    const activity = f.store.collaboration.listActivity(id);
    expect(activity.filter((row) => row.kind === "paseo_workspace_archived")).toEqual([]);
    expect(activity.filter((row) => row.kind === "paseo_archive_skipped").map((row) => row.body))
      .toEqual([expect.stringMatching(/找不到此 Workspace.*可在 Paseo 手动归档/)]);
  });

  it("records an idempotent Workspace confirmation without attributing its origin", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true, autoAdvance: false })], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const workspaceId = run.paseo_workspace_id!;
    await f.deliver(id);
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("waiting_human");

    f.session.archiveWorkspace = async (target) => {
      f.session.archivedWorkspaces.push(target);
      return { workspaceId: target, archivedAt: "2026-11-30T00:00:00.000Z", error: null };
    };
    await f.engine.acceptTask(id, human, run.id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(f.session.archivedWorkspaces).toEqual([workspaceId]);
    expect(f.store.collaboration.listActivity(id).filter((item) => item.kind === "paseo_workspace_archived").map((item) => item.body))
      .toEqual([`Paseo 已确认 Workspace ${workspaceId} 已归档。`]);

    const message = `Workspace ${workspaceId} not found`;
    f.session.failCreate = new Error(message);
    const response = await f.request("POST", `/api/tasks/${id}/stages/${run.task_stage_id}/reject`, { reason: "需要复核", expectedRunId: null });
    expect(response.status).toBe(200);
    expect(f.run(id)).toMatchObject({ status: "error", error: message, workspace_restore_suggested: 1,
      paseo_session_failure: "invalid_workspace", paseo_unreachable_at: null });
    expect(f.store.auth.activeRunTokens(f.run(id).id)).toHaveLength(0);
    expect(activeRunningTaskCount(f.store, f.store.tasks.getTask(id)!.project_id)).toBe(0);
  });

  it.each(["owner", "follower"] as const)("reports recovery for archived %s reuse and sends back in the same Workspace", async (target) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true }), agentStage()], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const owner = f.run(id);
    await f.deliver(id);
    await f.bridge.drain();
    const follower = f.run(id);
    const workspaceId = owner.paseo_workspace_id;
    expect(workspaceId).toBeTruthy();
    expect(follower.paseo_workspace_id).toBe(workspaceId);
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("completed");
    expect(f.session.archivedWorkspaces).toEqual([workspaceId]);

    const create = f.session.createAgent.bind(f.session);
    const attempts: Array<string | undefined> = [];
    let restored = false;
    f.session.createAgent = async (options) => {
      attempts.push(options.workspaceId);
      expect(f.store.tasks.getTask(id)?.status).toBe("in_progress");
      if (options.workspaceId === workspaceId && !restored) {
        throw new Error(target === "owner" ? `Workspace ${workspaceId} not found` : `Workspace ${workspaceId} has no available directory`);
      }
      return create(options);
    };
    const targetStageId = (target === "owner" ? owner : follower).task_stage_id;
    const response = await f.request("POST", `/api/tasks/${id}/stages/${follower.task_stage_id}/reject`, { reason: "需要复核", expectedRunId: null, targetStageId });
    expect(response.status).toBe(200);
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("failed");
    expect(f.run(id)).toMatchObject({ status: "error", task_stage_id: targetStageId,
      error: `Workspace ${workspaceId} ${target === "owner" ? "not found" : "has no available directory"}`, workspace_restore_suggested: 1 });
    expect(attempts).toEqual([workspaceId]);
    const sendBack = (reason: string) => f.request("POST", `/api/tasks/${id}/stages/${targetStageId}/reject`, { reason, expectedRunId: f.run(id).id });
    expect((await sendBack("复核恢复前仍不可启动")).status).toBe(200);
    expect(f.run(id)).toMatchObject({ status: "error", task_stage_id: targetStageId, workspace_restore_suggested: 1 });
    restored = true;
    expect((await sendBack("已在 Paseo 恢复 Workspace，重新复核")).status).toBe(200);
    expect(f.run(id)).toMatchObject({ status: "running", task_stage_id: targetStageId, paseo_workspace_id: workspaceId });
    expect(attempts).toEqual([workspaceId, workspaceId, workspaceId]);
    expect(f.store.tasks.getTask(id)?.auto_reject_count).toBe(3);

    if (target === "owner") {
      await f.deliver(id);
      await f.bridge.drain();
    }
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("completed");
    expect(f.session.archivedWorkspaces).toEqual([workspaceId, workspaceId]);
  });

  it.each(["completion", "direct close"])("for %s shuts down without waiting for a Workspace write and records one unconfirmed result", async (trigger) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true })], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const firstSent = gate();
    const firstReceipt = gate();
    f.session.archiveWorkspaceHook = async () => {
      firstSent.release();
      await firstReceipt.promise;
      return null;
    };
    let closed = false;
    try {
      if (trigger === "completion") await f.deliver(id);
      else await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: f.run(id).id });
      await firstSent.promise;
      const close = f.close().then(() => { closed = true; });
      await setImmediate();
      firstReceipt.release();
      const closedBeforeReceipt = closed;
      await close;
      expect(closedBeforeReceipt).toBe(true);
      const reopened = new FolioStore(path.join(f.dataDir, "desk.sqlite"));
      try {
        expect(reopened.collaboration.listActivity(id).filter((item) => item.kind === "paseo_archive_skipped").map((item) => item.body))
          .toEqual([expect.stringMatching(/停机.*未确认.*可在 Paseo 手动归档/)]);
        expect(reopened.collaboration.listActivity(id).some((item) => item.kind === "paseo_workspace_archived")).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      firstReceipt.release();
      if (closed) {
        desks.splice(desks.findIndex((item) => item.root === f.root), 1);
        await cleanup(f.root);
      }
    }
  });

  it.each(["success", "failure", "SDK deadline"] as const)("requires a successful terminal Agent archive before checking the Workspace (%s)", async (outcome) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ autoAdvance: false })], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const sent = gate();
    const receipt = gate();
    const order: string[] = [];
    f.session.archiveAgentHook = async () => {
      sent.release();
      await receipt.promise;
      order.push("agent settled");
      if (outcome !== "success") throw new Error(outcome === "SDK deadline" ? "DAEMON_REQUEST_TIMEOUT" : "folio_run_private");
    };
    const list = f.session.listAgents.bind(f.session);
    f.session.listAgents = async () => { order.push("list"); return list(); };
    f.session.archiveWorkspaceHook = () => { order.push("workspace"); return null; };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await f.engine.acceptTask(id, human, run.id);
      expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
      expect(f.store.runs.getStageRun(run.id)?.status).toBe("delivered");
      await sent.promise;
      await vi.advanceTimersByTimeAsync(outcome === "SDK deadline" ? 60_000 : 10_001);
      expect(order).toEqual([]);
    } finally {
      receipt.release();
      await f.bridge.drain();
      vi.useRealTimers();
    }
    expect(order).toEqual(outcome === "success" ? ["agent settled", "list", "workspace"] : ["agent settled"]);
    expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual(outcome === "success" ? [run.paseo_workspace_id] : []);
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    const activity = f.store.collaboration.listActivity(id);
    expect(activity.some((item) => item.kind === "paseo_agent_archived")).toBe(outcome === "success");
    const skipped = activity.filter((item) => item.kind === "paseo_archive_skipped");
    expect(skipped).toHaveLength(outcome === "success" ? 0 : 2);
    expect(skipped.every((item) => item.body.includes("可在 Paseo 手动归档"))).toBe(true);
    expect(activity.every((item) => !item.body.includes("folio_run_private"))).toBe(true);
  });

  it.each([false, true])("does not retry a terminal Agent or archive its Workspace on separate acceptance (accept before result: %s)", async (acceptBeforeResult) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ autoAdvance: false })], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const sent = gate();
    const receipt = gate();
    f.session.archiveAgentHook = async () => {
      sent.release();
      await receipt.promise;
      throw new Error("archive rejected");
    };
    try {
      await f.deliver(id);
      await sent.promise;
      if (acceptBeforeResult) await f.engine.acceptTask(id, human, run.id);
    } finally {
      receipt.release();
      await f.bridge.drain();
    }
    if (!acceptBeforeResult) await f.engine.acceptTask(id, human, run.id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([]);
    expect(f.store.collaboration.listActivity(id).filter((item) => item.kind === "paseo_archive_skipped")).toHaveLength(2);
  });

  it.each(["failure", "success"] as const)("does not let a superseded completion archive a reused Workspace (new terminal Agent: %s)", async (outcome) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true })], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    const oldListStarted = gate();
    const releaseOldList = gate();
    const listAgents = f.session.listAgents.bind(f.session);
    let archiveReads = 0;
    f.session.listAgents = async (options?: { includeBackground: true }) => {
      if (options?.includeBackground && ++archiveReads === 1) {
        oldListStarted.release();
        await releaseOldList.promise;
      }
      return listAgents();
    };
    let secondAgentId: string | null;
    try {
      await f.deliver(id);
      await oldListStarted.promise;
      expect(f.session.archivedAgents).toEqual([first.paseo_agent_id]);
      expect(f.session.archivedWorkspaces).toEqual([]);

      const rejected = await f.request("POST", `/api/tasks/${id}/stages/${first.task_stage_id}/reject`, { reason: "重新执行", expectedRunId: null });
      expect(rejected.status).toBe(200);
      const second = f.run(id);
      secondAgentId = second.paseo_agent_id;
      expect(second.id).not.toBe(first.id);
      expect(secondAgentId).not.toBe(first.paseo_agent_id);
      expect(f.session.creates[1]?.options.workspaceId).toBe(first.paseo_workspace_id);
      if (outcome === "failure") f.session.archiveAgentHook = () => { throw new Error("Paseo did not confirm the second Agent"); };

      await f.deliver(id);
      await vi.waitFor(() => {
        if (outcome === "success") expect(f.session.archivedWorkspaces).toEqual([first.paseo_workspace_id]);
        else expect(f.store.collaboration.listActivity(id).some((item) => item.kind === "paseo_archive_skipped" && item.body.includes("末段 Agent 归档未确认"))).toBe(true);
      });
      expect(f.session.archivedWorkspaces).toEqual(outcome === "success" ? [first.paseo_workspace_id] : []);
    } finally {
      releaseOldList.release();
      await f.bridge.drain();
    }
    expect(f.session.archivedAgents).toEqual([first.paseo_agent_id, secondAgentId]);
    expect(f.session.archivedWorkspaces).toEqual(outcome === "success" ? [first.paseo_workspace_id] : []);
    expect(archiveReads).toBe(outcome === "success" ? 2 : 1);
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it("keeps the next Agent running after a single failed Agent-only archive attempt", async () => {
    const f = await setup();
    const template = await f.template([agentStage({ isolateWorkspace: true }), agentStage()], true, false);
    const { id } = await f.task(template.id);
    await f.engine.startWorkflow(id, human);
    const owner = f.run(id);
    f.session.archiveAgentHook = () => { throw new Error("archive failed molly folio_run_private"); };
    await f.deliver(id);
    await f.bridge.drain();

    expect(f.run(id)).toMatchObject({ status: "running", paseo_workspace_id: owner.paseo_workspace_id });
    expect(f.session.archivedAgents).toEqual([owner.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([]);
    const activity = f.store.collaboration.listActivity(id).filter((item) => item.kind.startsWith("paseo_"));
    expect(activity.filter((item) => item.kind === "paseo_agent_archived")).toEqual([]);
    expect(activity.filter((item) => item.kind === "paseo_archive_skipped").map((item) => item.body))
      .toEqual([expect.stringMatching(/未确认.*可在 Paseo 手动归档/)]);
    expect(activity.every((item) => !item.body.includes("folio_run_private"))).toBe(true);
  });

  it.each([false, true])("adds conditional recovery to an arbitrary reuse failure only when enabled (%s)", async (enabled) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true }), agentStage()], false, enabled);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const owner = f.run(id);
    const create = f.session.createAgent.bind(f.session);
    const tries: Array<string | undefined> = [];
    f.session.createAgent = async (options) => {
      tries.push(options.workspaceId);
      if (options.workspaceId) throw new Error("Paseo 启动拒绝 folio_run_private");
      return create(options);
    };
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("failed");
    const failed = f.run(id);
    expect(failed).toMatchObject({ status: "error", error: "Paseo 启动拒绝 [REDACTED]", workspace_restore_suggested: enabled ? 1 : 0 });
    const detail = await f.request("GET", `/api/tasks/${id}`);
    expect(detail.status).toBe(200);
    const { runs } = await detail.json() as { runs: StageRunDto[] };
    expect(runs.find((run) => run.id === failed.id)).toMatchObject({ error: "Paseo 启动拒绝 [REDACTED]" });
    expect(runs.find((run) => run.id === failed.id)?.workspaceRestoreSuggested).toBe(enabled ? true : undefined);
    expect(tries).toEqual([owner.paseo_workspace_id]);
  });

  it.each(["no timestamp", "remote failure"] as const)("sends one Workspace request and records only a skip after %s", async (outcome) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true })], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const archive = vi.spyOn(f.session, "archiveWorkspace").mockImplementation(async (workspaceId) => ({
      workspaceId, archivedAt: null, error: outcome === "remote failure" ? "Remote archive failed folio_run_private" : null,
    }));
    await f.deliver(id);
    await f.bridge.drain();
    expect(archive.mock.calls).toEqual([[run.paseo_workspace_id]]);
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    const activity = f.store.collaboration.listActivity(id);
    expect(activity.filter((item) => item.kind === "paseo_workspace_archived")).toEqual([]);
    expect(activity.filter((item) => item.kind === "paseo_archive_skipped").map((item) => item.body))
      .toEqual([expect.stringMatching(/未确认.*可在 Paseo 手动归档/)]);
    expect(activity.every((item) => !item.body.includes("folio_run_private"))).toBe(true);
  });

  it("archives an open terminal Agent once when a human accepts it directly", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ autoAdvance: false })], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    expect(run.status).toBe("running");
    await f.engine.acceptTask(id, human, run.id);
    await f.bridge.drain();
    expect(f.store.runs.getStageRun(run.id)?.status).toBe("delivered");
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([run.paseo_workspace_id]);
  });

  it("only archives the Workspace when the final delay actually expires", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage(), { name: "定时等待", kind: "delay", delaySeconds: 30 }], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const agent = f.run(id);
    await f.deliver(id);
    await f.bridge.drain();
    const timer = f.run(id);
    expect(timer.status).toBe("waiting_timer");
    expect(f.session.archivedAgents).toEqual([agent.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([]);
    await f.engine.processDueTimers(new Date(timer.wake_at!));
    await f.bridge.drain();
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(f.store.runs.getStageRun(timer.id)?.status).toBe("delivered");
    expect(f.session.archivedAgents).toEqual([agent.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([agent.paseo_workspace_id]);
  });

  it.each(["turn_error", "rejected", "awaiting_delivery"] as const)("does not archive an Agent after %s without delivery", async (outcome) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    if (outcome === "rejected") {
      await f.engine.rejectStage(id, run.task_stage_id, human, { reason: "重做", expectedRunId: run.id });
    } else if (outcome === "turn_error") {
      f.session.releaseWait({ status: "error", error: "执行失败", lastMessage: null });
    } else {
      const parked = f.session.agents.find((agent) => agent.id === run.paseo_agent_id);
      if (!parked) throw new Error("missing Agent");
      parked.status = "idle";
      f.session.releaseWait({ status: "idle", error: null, lastMessage: "停下，尚未交付" });
    }
    await expect.poll(() => f.store.runs.getStageRun(run.id)?.status).toBe(outcome === "rejected" ? "rejected" : "awaiting_delivery");
    if (outcome === "turn_error") expect(f.store.runs.getStageRun(run.id)?.error).toBe("执行失败");
    await f.bridge.drain();
    expect(f.session.archivedAgents).toEqual([]);
    expect(f.session.archivedWorkspaces).toEqual([]);
    if (outcome !== "awaiting_delivery") return;
    await f.engine.rejectStage(id, run.task_stage_id, human, { reason: "产出需返工", expectedRunId: run.id });
    expect(f.store.runs.getStageRun(run.id)?.status).toBe("rejected");
    await f.bridge.drain();
    expect(f.session.archivedAgents).toEqual([]);
    expect(f.session.archivedWorkspaces).toEqual([]);
  });

  it("observes the actual Node HTTP response finish before archiving the caller", async () => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], true, false);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const token = bindRunToken(f.store, run.id);
    let finishedAtArchive = false;
    const bodyGate = new EventEmitter();
    const bodyReleased = once(bodyGate, "release");
    const server = createServer(getRequestListener(async (request, bindings) => {
      f.session.archiveAgentHook = () => { finishedAtArchive = bindings.outgoing.writableFinished; };
      const response = await f.app.fetch(request, bindings);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const body = new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(bytes.subarray(0, 1));
        await bodyReleased;
        controller.enqueue(bytes.subarray(1));
        controller.close();
      } });
      return new Response(body, { status: response.status, headers: response.headers });
    })).listen(0, "127.0.0.1");
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/agent/v1/tasks/${id}/deliver`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ summary: "完成" }),
      });
      expect(response.status).toBe(200);
      await setImmediate();
      expect(f.session.archivedAgents).toEqual([]);
      bodyGate.emit("release");
      expect(await response.text()).toContain("completed");
      await f.bridge.drain();
      expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
      expect(finishedAtArchive).toBe(true);
    } finally {
      bodyGate.emit("release");
      server.close();
      server.closeAllConnections();
    }
  });

  it.each(["REST", "MCP"])("waits for the %s self-delivery response and does not await the archive RPC", async (transport) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage()], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const token = bindRunToken(f.store, run.id, "Agent");
    const outgoing = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
    let releaseArchive = () => {};
    const gate = new Promise<void>((resolve) => { releaseArchive = resolve; });
    f.session.archiveAgentHook = async () => {
      await gate;
      throw new Error("folio_run_private");
    };
    try {
      const response = await f.app.fetch(new Request(`http://localhost/api/agent/v1/${transport === "REST" ? `tasks/${id}/deliver` : "mcp"}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(transport === "REST" ? { summary: "完成" } : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deliver_stage", arguments: { summary: "完成" } } }),
      }), { outgoing });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("completed");
      expect(f.store.auth.activeRunTokens(run.id)).toEqual([]);
      await setImmediate();
      expect(f.session.archivedAgents).toEqual([]);
      expect(f.session.archivedWorkspaces).toEqual([]);
    } finally {
      outgoing.writableFinished = true;
      outgoing.emit("finish");
      releaseArchive();
      await f.bridge.drain();
    }
    expect(f.session.archivedAgents).toEqual([run.paseo_agent_id]);
    expect(f.session.archivedWorkspaces).toEqual([]);
    expect(f.store.tasks.getTask(id)?.workflow_state).toBe("completed");
    expect(f.store.collaboration.listActivity(id).find((row) => row.kind === "paseo_archive_skipped")?.body).not.toContain("folio_run_private");
  });

  it.each(["completion", "direct close"])("does not let %s overtake an open Agent delivery response with Workspace-only enabled", async (trigger) => {
    const f = await setup();
    const { id: templateId } = await f.template([agentStage({ autoAdvance: false })], false, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const run = f.run(id);
    const token = bindRunToken(f.store, run.id, "Agent");
    const outgoing = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
    try {
      const response = await f.app.fetch(new Request(`http://localhost/api/agent/v1/tasks/${id}/deliver`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ summary: "完成" }),
      }), { outgoing });
      expect(response.status).toBe(200);
      if (trigger === "completion") await f.engine.acceptTask(id, human, run.id);
      else await f.engine.closeTask(id, human, { reason: "No longer needed", expectedRunId: run.id });
      await setImmediate();
      expect(f.session.archivedWorkspaces).toEqual([]);
    } finally {
      outgoing.writableFinished = true;
      outgoing.emit("finish");
      await f.bridge.drain();
    }
    expect(f.session.archivedAgents).toEqual([]);
    expect(f.session.archivedWorkspaces).toEqual([run.paseo_workspace_id]);
  });

  it("discovers an omitted owner Workspace ID before archiving its Agent and reuses it", async () => {
    const f = await setup();
    f.session.createdWorkspaceId = null;
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true }), agentStage()], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    expect(first.paseo_workspace_id).toBeNull();
    f.session.revealWorkspaceId = "observed-owner";
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.session.creates[1]?.options.workspaceId).toBe("observed-owner");
    expect(f.session.archivedAgents).toEqual([first.paseo_agent_id]);
    expect(f.store.runs.getStageRun(first.id)).toMatchObject({ workspace_created_by_folio: 1 });
    expect(f.run(id)).toMatchObject({ workspace_created_by_folio: 0 });
    await f.deliver(id);
    await f.bridge.drain();
    expect(f.session.archivedWorkspaces).toEqual(["observed-owner"]);
  });

  it("discards a delivery archive inspect after direct close while close can independently bind and archive the Workspace", async () => {
    const f = await setup();
    f.session.createdWorkspaceId = null;
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true, autoAdvance: true }), humanStage], true, true);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    expect(first.paseo_workspace_id).toBeNull();

    const requested = gate();
    const receipt = gate();
    const refresh = f.session.refreshAgent.bind(f.session);
    vi.spyOn(f.session, "refreshAgent").mockImplementation(async (agentId) => {
      expect(agentId).toBe(first.paseo_agent_id);
      requested.release();
      await receipt.promise;
      return refresh(agentId);
    });
    f.session.revealWorkspaceId = "late-archive-workspace";
    const delivery = f.deliver(id);
    try {
      await requested.promise;
      const current = f.run(id);
      expect(current.status).toBe("waiting_human");
      expect(f.session.archivedAgents).toEqual([]);
      const response = await f.request("POST", `/api/tasks/${id}/close`, { reason: "No longer needed", expectedRunId: current.id });
      expect(response.status).toBe(200);
      const history = f.store.runs.listStageRuns(id);
      const activity = f.store.collaboration.listActivity(id);
      expect(history.find((run) => run.id === first.id)).toMatchObject({ status: "delivered", paseo_workspace_id: null });
      expect(history.find((run) => run.id === current.id)?.status).toBe("canceled");

      receipt.release();
      await delivery;
      await f.bridge.drain();
      expect(f.session.archivedWorkspaces).toEqual(["late-archive-workspace"]);
      expect(f.store.runs.listStageRuns(id)).toMatchObject(history.map((run) => run.id === first.id
        ? { id: run.id, status: "delivered", paseo_workspace_id: "late-archive-workspace", workspace_created_by_folio: 1 }
        : { id: run.id, status: "canceled", paseo_workspace_id: null }));
      expect(f.store.collaboration.listActivity(id)).toEqual(expect.arrayContaining([...activity, expect.objectContaining({ kind: "paseo_workspace_archived" })]));
      expect(f.session.archivedAgents).toEqual([]);
      expect(f.session.creates).toHaveLength(1);
      expect(f.store.tasks.getTask(id)).toMatchObject({ status: "closed", workflow_state: "closed", current_run_id: null });
    } finally {
      receipt.release();
      await delivery;
      await f.bridge.drain();
    }
  });

  it("discards a workspace reuse inspect that returns after direct close", async () => {
    const f = await setup();
    f.session.createdWorkspaceId = null;
    const { id: templateId } = await f.template([agentStage({ isolateWorkspace: true, autoAdvance: true }), agentStage()], false, false);
    const { id } = await f.task(templateId);
    await f.engine.startWorkflow(id, human);
    const first = f.run(id);
    expect(first.paseo_workspace_id).toBeNull();

    const requested = gate();
    const receipt = gate();
    const refresh = f.session.refreshAgent.bind(f.session);
    vi.spyOn(f.session, "refreshAgent").mockImplementation(async (agentId) => {
      expect(agentId).toBe(first.paseo_agent_id);
      requested.release();
      await receipt.promise;
      return refresh(agentId);
    });
    f.session.revealWorkspaceId = "late-owner-workspace";
    const delivery = f.deliver(id);
    try {
      await requested.promise;
      const second = f.run(id);
      expect(second).toMatchObject({ status: "starting", paseo_agent_id: null });
      expect(second.id).not.toBe(first.id);
      const response = await f.request("POST", `/api/tasks/${id}/close`, { reason: "No longer needed", expectedRunId: second.id });
      expect(response.status).toBe(200);
      const history = f.store.runs.listStageRuns(id);
      expect(history).toHaveLength(2);
      expect(history.find((run) => run.id === first.id)).toMatchObject({ status: "delivered", paseo_workspace_id: null });
      expect(history.find((run) => run.id === second.id)?.status).toBe("canceled");

      receipt.release();
      await delivery;
      expect(f.store.runs.listStageRuns(id)).toEqual(history);
      expect(f.store.tasks.getTask(id)).toMatchObject({ status: "closed", workflow_state: "closed", current_run_id: null });
      expect(f.session.creates).toHaveLength(1);
    } finally {
      receipt.release();
      await delivery;
    }
  });
});

describe("workflow template archive settings", () => {
  it("migrates a pre-policy SQLite database twice without enabling existing resources", async () => {
    const f = await setup();
    const template = await f.template([agentStage()], true, true);
    const task = await f.task(template.id);
    await f.engine.startWorkflow(task.id, human);
    const run = f.run(task.id);
    await f.deliver(task.id);
    await f.bridge.drain();
    for (const table of ["workflow_templates", "tasks"]) {
      for (const column of ["archive_agent_on_stage_deliver", "archive_workspace_on_workflow_complete", "reuse_stage_agent"]) {
        f.store.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
    f.store.db.exec("ALTER TABLE stage_runs DROP COLUMN workspace_created_by_folio; ALTER TABLE stage_runs DROP COLUMN workspace_creation_nonce");
    for (let i = 0; i < 2; i += 1) {
      const reopened = new FolioStore(path.join(f.dataDir, "desk.sqlite"));
      try {
        const off = { archive_agent_on_stage_deliver: 0, archive_workspace_on_workflow_complete: 0, reuse_stage_agent: 0 };
        expect(reopened.templates.getWorkflowTemplate(template.id)).toMatchObject(off);
        expect(reopened.tasks.getTask(task.id)).toMatchObject(off);
        expect(reopened.runs.getStageRun(run.id)).toMatchObject({ workspace_created_by_folio: 0, workspace_creation_nonce: null, paseo_workspace_id: run.paseo_workspace_id });
      } finally {
        reopened.close();
      }
    }
  });

  it.each(["human REST", "Admin REST", "Admin MCP"])("validates, persists and snapshots independent flags via %s", async (surface) => {
    const f = await setup();
    const flags = (a: boolean, w: boolean, reuse = false) => ({ archiveAgentOnStageDeliver: a, archiveWorkspaceOnWorkflowComplete: w, reuseStageAgent: reuse });
    const { secret: token } = await (await f.request("POST", "/api/tokens", { name: "管家" })).json();
    async function templateRequest(id: string | undefined, body: Record<string, unknown>) {
      const method = id ? "PATCH" : "POST";
      const suffix = id ? `/${id}` : "";
      if (surface === "human REST") return (await f.request(method, `/api/templates${suffix}`, body)).json();
      const mcp = surface === "Admin MCP";
      const response = await f.app.request(`http://localhost/api/agent/v1/${mcp ? "mcp" : `templates${suffix}`}`, {
        method: mcp ? "POST" : method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(mcp
          ? { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: id ? "update_template" : "create_template", arguments: withStoredMcpVersion(f.store, id ? "update_template" : "create_template", { ...body, id, ...(id ? { migrateTasks: false } : {}) }) } }
          : withStoredVersion(f.store, method, `/api/agent/v1/templates${suffix}`, body)),
      });
      const data = await response.json();
      return mcp ? JSON.parse(data.result.content[0].text) : data;
    }
    const created = (await templateRequest(undefined, { name: "配置", stages: [humanStage] })).template;
    expect(created).toMatchObject(flags(false, false, true));
    expect((await templateRequest(created.id, { archiveAgentOnStageDeliver: true, reuseStageAgent: true })).template).toMatchObject(flags(true, false, true));
    const before = await f.task(created.id);
    expect((await templateRequest(created.id, { archiveWorkspaceOnWorkflowComplete: true })).template).toMatchObject(flags(true, true, true));
    expect((await templateRequest(created.id, { archiveAgentOnStageDeliver: false, reuseStageAgent: false })).template).toMatchObject(flags(false, true));
    const after = await f.task(created.id);
    for (const invalid of [null, "true", 1, ""]) {
      for (const field of Object.keys(flags(false, false))) {
        const bad = await templateRequest(created.id, { [field]: invalid });
        expect(bad.error?.code ?? bad.code).toBe("bad_field");
      }
    }
    expect((await f.request("DELETE", `/api/templates/${created.id}`)).status).toBe(200);
    expect((await (await f.request("GET", `/api/tasks/${before.id}`)).json()).task).toMatchObject(flags(true, false, true));
    expect((await (await f.request("GET", `/api/tasks/${after.id}`)).json()).task).toMatchObject(flags(false, true));
    expect(await f.task(null)).toMatchObject(flags(false, false));
  });
});
