import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, login, sampleAgent, withStoredVersion } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup() {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (method: string, path: string, body?: unknown) => desk.app.request(`http://localhost${path}`, authed(auth, {
    method,
    body: body === undefined ? undefined : JSON.stringify(withStoredVersion(desk.store, method, path, body)),
  }));
  const projectId = (await (await request("POST", "/api/projects", {
    name: "CrystallizeTest",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json()).project.id as string;
  const tplRes = await request("POST", "/api/templates", {
    name: "Standard",
    catalogConnectionId: connectionId,
    stages: [
      { name: "Impl", kind: "agent", provider: "codex/gpt", promptTemplate: "Implement" },
      { name: "Review", kind: "human_only" },
    ],
  });
  const template = (await tplRes.json()).template as WorkflowTemplateDto;
  const createTask = async (title = "Draft task") => {
    const res = await request("POST", "/api/tasks", { projectId, title, templateId: template.id });
    expect(res.status).toBeLessThan(300);
    return (await res.json()).task as TaskDto;
  };
  return { ...desk, auth, request, connectionId, projectId, template, createTask };
}

describe("closure external session label clear", () => {
  it("clears folio.task_id, refreshes cachedAgents, and allows immediate re-attach on close", async () => {
    const f = await setup();
    const first = await f.createTask("First crystallize");
    const ext = sampleAgent({ id: "free-undo-1", title: "Free chat", cwd: "/repo", workspaceId: "ws_free_1", status: "idle" });
    f.session.agents = [ext];

    const attach1 = await f.request("POST", `/api/tasks/${first.id}/attach-session`, {
      connectionId: f.connectionId,
      agentId: ext.id,
      workspaceId: "ws_free_1",
      templateId: f.template.id,
      mode: "adopt",
      worktreeEnabled: false,
    });
    expect(attach1.status).toBe(201);
    const attachedBody = (await attach1.json()) as { task: TaskDto; run: StageRunDto };
    // Simulate real Paseo daemon having merged folio.task_id onto the remote agent
    ext.labels = { "folio.task_id": first.id, custom: "keep" };

    const closeRes = await f.request("POST", `/api/tasks/${first.id}/close`, {
      reason: "Undo within 30s",
      expectedRunId: attachedBody.run.id,
    });
    expect(closeRes.status).toBe(200);
    expect(f.session.updatedAgentLabels).toContainEqual({
      agentId: ext.id,
      labels: { "folio.task_id": "" },
    });
    // Cached bridge agent has cleared label immediately
    const cached = f.bridge.cachedAgent(f.connectionId, ext.id);
    expect(cached?.labels?.["folio.task_id"]).toBe("");
    expect(cached?.labels?.custom).toBe("keep");

    // Simulate daemon state matching updateAgentLabels
    ext.labels = { "folio.task_id": "", custom: "keep" };

    // Re-crystallize the same session immediately
    const second = await f.createTask("Second crystallize");
    const attach2 = await f.request("POST", `/api/tasks/${second.id}/attach-session`, {
      connectionId: f.connectionId,
      agentId: ext.id,
      workspaceId: "ws_free_1",
      templateId: f.template.id,
      mode: "adopt",
      worktreeEnabled: false,
    });
    expect(attach2.status).toBe(201);
  });

  it("skips label clear cleanly when host is offline without blocking or rolling back close", async () => {
    const f = await setup();
    const first = await f.createTask("Offline close");
    const ext = sampleAgent({ id: "free-offline-1", title: "Free", cwd: "/repo", workspaceId: "ws_off", status: "idle" });
    f.session.agents = [ext];

    const attach1 = await f.request("POST", `/api/tasks/${first.id}/attach-session`, {
      connectionId: f.connectionId,
      agentId: ext.id,
      templateId: f.template.id,
      mode: "adopt",
      worktreeEnabled: false,
    });
    expect(attach1.status).toBe(201);
    const { run } = (await attach1.json()) as { run: StageRunDto };
    f.session.updatedAgentLabels.length = 0;

    // Disconnect host before closing
    await f.bridge.unwatch(f.connectionId);
    const startedAt = Date.now();
    const closeRes = await f.request("POST", `/api/tasks/${first.id}/close`, {
      reason: "Undo while offline",
      expectedRunId: run.id,
    });
    expect(closeRes.status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(f.session.updatedAgentLabels).toEqual([]);
    expect(f.store.tasks.getTask(first.id)?.status).toBe("closed");
  });

  it("refuses to clear label when remote folio.task_id belongs to a different task or endpoint generation changed", async () => {
    const f = await setup();
    const first = await f.createTask("Mismatch label");
    const ext = sampleAgent({ id: "free-other-label", title: "Free", cwd: "/repo", workspaceId: "ws_other", status: "idle" });
    f.session.agents = [ext];

    const attach1 = await f.request("POST", `/api/tasks/${first.id}/attach-session`, {
      connectionId: f.connectionId,
      agentId: ext.id,
      templateId: f.template.id,
      mode: "adopt",
      worktreeEnabled: false,
    });
    expect(attach1.status).toBe(201);
    const { run } = (await attach1.json()) as { run: StageRunDto };
    f.session.updatedAgentLabels.length = 0;
    ext.labels = { "folio.task_id": "tsk_someone_else" };

    const closeRes = await f.request("POST", `/api/tasks/${first.id}/close`, {
      reason: "Close mismatch",
      expectedRunId: run.id,
    });
    expect(closeRes.status).toBe(200);
    expect(f.session.updatedAgentLabels).toEqual([]);

    // Now test endpoint generation mismatch
    const second = await f.createTask("Gen mismatch");
    const ext2 = sampleAgent({ id: "free-gen-2", title: "Free 2", cwd: "/repo", workspaceId: "ws_g2", status: "idle" });
    f.session.agents = [ext2];
    const attach2 = await f.request("POST", `/api/tasks/${second.id}/attach-session`, {
      connectionId: f.connectionId,
      agentId: ext2.id,
      templateId: f.template.id,
      mode: "adopt",
      worktreeEnabled: false,
    });
    expect(attach2.status).toBe(201);
    const { run: run2 } = (await attach2.json()) as { run: StageRunDto };
    f.session.updatedAgentLabels.length = 0;
    ext2.labels = { "folio.task_id": second.id };
    // Bump connection endpoint_generation directly via store update to simulate retarget
    const conn = f.store.connections.getConnection(f.connectionId)!;
    f.store.connections.updateConnection(f.connectionId, {
      endpoint_generation: conn.endpoint_generation + 1,
      updated_at: new Date().toISOString(),
    });
    const close2 = await f.request("POST", `/api/tasks/${second.id}/close`, {
      reason: "Close after retarget",
      expectedRunId: run2.id,
    });
    expect(close2.status).toBe(200);
    expect(f.session.updatedAgentLabels).toEqual([]);
  });
});
