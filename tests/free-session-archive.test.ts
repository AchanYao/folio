import { afterEach, expect, it } from "vitest";
import { setImmediate } from "node:timers/promises";
import type { NormalizedAgent } from "../shared/dto/connection.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, sampleAgent } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

function agent(patch: Partial<NormalizedAgent> = {}) {
  return sampleAgent({ id: "free-1", title: "游离会话", cwd: "/work/repo", status: "idle", ...patch });
}

async function setup(initial: NormalizedAgent[] = [agent()]) {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.agents = initial;
  await desk.bridge.watch(connectionId);
  const request = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    desk.app.request(`http://localhost${path}`, authed(auth, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const archive = (agentId: string, id = connectionId) =>
    request("POST", `/api/connections/${id}/agents/${agentId}/archive`, {});
  async function bindRun(agentId: string, viaReuse: boolean) {
    const project = await request("POST", "/api/projects", { name: "归档任务", defaultConnectionId: connectionId, defaultCwd: "/work/repo" });
    const projectBody = await project.json() as { project: { id: string } };
    const projectId = projectBody.project.id;
    const templateResponse = await request("POST", "/api/templates", {
      name: "归档模板", catalogConnectionId: connectionId,
      stages: [{ name: "开发", kind: "agent", provider: "codex/gpt", promptTemplate: "开发" }],
    });
    const templateBody = await templateResponse.json() as { template: WorkflowTemplateDto };
    const template = templateBody.template;
    const taskResponse = await request("POST", "/api/tasks", { projectId, title: "占位任务", templateId: template.id });
    const taskBody = await taskResponse.json() as { task: { id: string } };
    const taskId = taskBody.task.id;
    bindTaskSnapshot(desk.store, taskId, template.id);
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const now = new Date().toISOString();
    desk.store.runs.insertStageRun({
      id: `run_${agentId}`, task_id: taskId, task_stage_id: stage.id, attempt: 1, kind: "agent", status: viaReuse ? "starting" : "running",
      connection_id: connectionId, paseo_agent_id: viaReuse ? null : agentId, paseo_agent_title: null,
      paseo_workspace_id: null, paseo_endpoint_generation: viaReuse ? null : 0, provider: "codex/gpt", candidate_index: 0,
      fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
      rejection_json: null, cwd: "/work/repo", wake_at: null, delivery_summary: null, delivered_by: null,
      last_message: null, error: null, started_at: now, finished_at: null, updated_at: now, auto_reject_parked: 0,
    });
    if (viaReuse) desk.store.runs.updateStageRun(`run_${agentId}`, { reuse_dispatch_json: JSON.stringify({ agentId }), updated_at: now });
    return { projectId, taskId, templateId: template.id };
  }
  return { ...desk, auth, request, archive, connectionId, bindRun };
}

it("archives an idle or finished-turn session once, syncs the connection snapshot, and never archives a workspace or creates a task", async () => {
  const f = await setup([
    agent({ id: "free-idle" }),
    agent({ id: "free-finished", attentionReason: "finished" }),
  ]);
  const response = await f.archive("free-idle");
  expect(response.status).toBe(200);
  const body = await response.json() as { ok: boolean; connectionId: string; agentId: string; archivedAt: string; alreadyArchived: boolean };
  expect(body).toMatchObject({ ok: true, connectionId: f.connectionId, agentId: "free-idle", alreadyArchived: false });
  expect(body.archivedAt).toBeTruthy();
  expect(f.session.archivedAgents).toEqual(["free-idle"]);
  expect(f.session.archivedWorkspaces).toEqual([]);
  expect(f.store.tasks.countTasks()).toBe(0);

  const listed = await (await f.request("GET", "/api/connections")).json() as { connections: Array<{ agents: Array<{ id: string; archivedAt: string | null }> }> };
  expect(listed.connections[0]!.agents.find((item) => item.id === "free-idle")?.archivedAt).toBe(body.archivedAt);
  const stored = f.store.connections.getObservation(f.connectionId, "free-idle");
  expect(stored).not.toBeNull();
  expect(JSON.parse(stored!.payload_json) as { archivedAt: string | null }).toMatchObject({ archivedAt: body.archivedAt });

  const finished = await f.archive("free-finished");
  expect(finished.status).toBe(200);
  expect(f.session.archivedAgents).toEqual(["free-idle", "free-finished"]);
  expect(f.store.tasks.countTasks()).toBe(0);
});

it("treats an already archived remote session as idempotent and removes it from the snapshot without a second call", async () => {
  const archivedAt = "2026-02-01T00:00:00.000Z";
  const f = await setup([agent({ id: "free-already", archivedAt })]);
  const response = await f.archive("free-already");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, connectionId: f.connectionId, agentId: "free-already", archivedAt, alreadyArchived: true });
  expect(f.session.archivedAgents).toEqual([]);
  expect(f.session.archivedWorkspaces).toEqual([]);
  const listed = await (await f.request("GET", "/api/connections")).json() as { connections: Array<{ agents: Array<{ id: string; archivedAt: string | null }> }> };
  expect(listed.connections[0]!.agents.find((item) => item.id === "free-already")?.archivedAt).toBe(archivedAt);
  const stored = f.store.connections.getObservation(f.connectionId, "free-already");
  expect(stored).not.toBeNull();
  expect(JSON.parse(stored!.payload_json) as { archivedAt: string | null }).toMatchObject({ archivedAt });
});

it("rejects offline, missing, busy, permission, owned, and bound sessions with readable codes", async () => {
  const f = await setup([agent({ id: "free-1" })]);

  const missing = await f.archive("free-unknown");
  expect(missing.status).toBe(404);
  expect((await missing.json()).error).toMatchObject({ code: "agent_missing", message: "远端没有这个会话。" });

  await f.bridge.unwatch(f.connectionId);
  const offline = await f.app.request(`http://localhost/api/connections/${f.connectionId}/agents/free-1/archive`, authed(f.auth, {
    method: "POST", headers: { "x-folio-language": "en" }, body: "{}",
  }));
  expect(offline.status).toBe(409);
  expect((await offline.json()).error).toMatchObject({ code: "paseo_unreachable", message: "The host is offline, so the unmanaged session cannot be archived." });
  await f.bridge.watch(f.connectionId);

  const cases: Array<[Partial<NormalizedAgent>, number, string]> = [
    [{ status: "running" }, 409, "session_not_archivable"],
    [{ status: "initializing" }, 409, "session_not_archivable"],
    [{ status: "error" }, 409, "session_not_archivable"],
    [{ status: "closed" }, 409, "session_not_archivable"],
    [{ status: "unknown" }, 409, "session_not_archivable"],
    [{ status: "idle", activeTurn: { turnId: "t1", startedAt: null } }, 409, "session_not_archivable"],
    [{ status: "idle", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "允许", description: null }] }, 409, "session_has_permissions"],
    [{ status: "idle", attentionReason: "permission" }, 409, "session_has_permissions"],
    [{ status: "idle", attentionReason: "error" }, 409, "session_not_archivable"],
    [{ labels: { "folio.task_id": "tsk_owned" } }, 409, "session_owned_by_folio"],
  ];
  for (const [patch, status, code] of cases) {
    f.session.agents = [agent({ id: "free-case", ...patch })];
    f.session.emitAgents();
    await setImmediate();
    const response = await f.archive("free-case");
    expect(response.status, JSON.stringify(patch)).toBe(status);
    expect((await response.json()).error.code, JSON.stringify(patch)).toBe(code);
  }
  expect(f.session.archivedAgents).toEqual([]);
  expect(f.session.archivedWorkspaces).toEqual([]);
});

it("writes the live snapshot back before returning 409 so a lagging subscription still refreshes to the real state", async () => {
  const f = await setup([agent({ id: "free-lag" })]);
  type ListedAgents = { connections: Array<{ agents: Array<{ id: string; title: string; status: string; execution: string; labels: Record<string, string> }> }> };
  const listedAgent = async () => {
    const body = await (await f.request("GET", "/api/connections")).json() as ListedAgents;
    return body.connections[0]!.agents.find((item) => item.id === "free-lag")!;
  };
  expect(await listedAgent()).toMatchObject({ status: "idle", execution: "idle" });

  f.session.agents = [agent({ id: "free-lag", status: "running", activeTurn: { turnId: "tx", startedAt: null } })];
  const running = await f.archive("free-lag");
  expect(running.status).toBe(409);
  expect((await running.json()).error.code).toBe("session_not_archivable");
  expect(await listedAgent()).toMatchObject({ status: "running", execution: "running" });

  f.session.agents = [agent({ id: "free-lag", status: "idle", attentionReason: "permission" })];
  const permission = await f.archive("free-lag");
  expect(permission.status).toBe(409);
  expect((await permission.json()).error.code).toBe("session_has_permissions");
  expect(await listedAgent()).toMatchObject({ status: "idle", execution: "permission" });

  f.session.agents = [agent({ id: "free-lag", status: "idle", attentionReason: "error" })];
  const failed = await f.archive("free-lag");
  expect(failed.status).toBe(409);
  expect((await failed.json()).error.code).toBe("session_not_archivable");
  expect(await listedAgent()).toMatchObject({ status: "idle", execution: "error" });

  f.session.agents = [agent({ id: "free-lag", title: "已归属会话", labels: { "folio.task_id": "tsk_owned" } })];
  const owned = await f.archive("free-lag");
  expect(owned.status).toBe(409);
  expect((await owned.json()).error.code).toBe("session_owned_by_folio");
  expect(await listedAgent()).toMatchObject({
    title: "已归属会话",
    labels: { "folio.task_id": "tsk_owned" },
  });
  expect(f.session.archivedAgents).toEqual([]);
  expect(f.session.archivedWorkspaces).toEqual([]);
});

it.each([false, true])("rejects a session already bound to an open stage run (reuse dispatch: %s)", async (viaReuse) => {
  const f = await setup([agent({ id: "free-bound" })]);
  await f.bindRun("free-bound", viaReuse);
  const response = await f.archive("free-bound");
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("session_already_bound");
  expect(f.session.archivedAgents).toEqual([]);
});

it("reports remote failures without fabricating success and keeps Paseo listing out of Agent routes", async () => {
  const f = await setup([agent({ id: "free-fail" })]);
  f.session.archiveAgentHook = () => { throw new Error("daemon rejected"); };
  const failed = await f.archive("free-fail");
  expect(failed.status).toBe(502);
  expect((await failed.json()).error).toMatchObject({ code: "paseo_unavailable", message: "Paseo 没有完成这次归档，请稍后在 Paseo 重试。" });

  f.session.archiveAgentHook = undefined;
  f.session.archiveAgent = async () => ({ archivedAt: "   " });
  const empty = await f.archive("free-fail");
  expect(empty.status).toBe(502);
  expect((await empty.json()).error.code).toBe("paseo_error");

  const routes = f.app.routes.filter((route) => route.path.includes("archive"));
  expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
    "POST /api/connections/:id/agents/:agentId/archive",
    "POST /api/connections/:id/workspaces/:workspaceId/archive",
    "POST /api/connections/:id/workspaces/:workspaceId/undo-archive",
  ]);
  expect(routes.some((route) => route.path.startsWith("/api/agent/"))).toBe(false);
});

it("requires a same-origin human session with CSRF for the archive route", async () => {
  const f = await setup([agent({ id: "free-auth" })]);
  const path = `http://localhost/api/connections/${f.connectionId}/agents/free-auth/archive`;
  expect((await f.app.request(path, { method: "POST", body: "{}" })).status).toBe(401);
  const noCsrf = await f.app.request(path, {
    method: "POST", headers: { cookie: f.auth.cookie, origin: "http://localhost", "content-type": "application/json" }, body: "{}",
  });
  expect(noCsrf.status).toBe(403);
  const crossOrigin = await f.app.request(path, {
    method: "POST", headers: { cookie: f.auth.cookie, origin: "http://evil.example", "x-desk-csrf": f.auth.csrf, "content-type": "application/json" }, body: "{}",
  });
  expect(crossOrigin.status).toBe(403);
  expect(f.session.archivedAgents).toEqual([]);
});

it("serializes attach and archive on the same session lock in both orders", async () => {
  // Attach runs first: archive must see the open binding and refuse.
  {
    const f = await setup([agent({ id: "free-race" })]);
    const { projectId, templateId } = await f.bindRun("free-placeholder", false);
    const taskResponse = await f.request("POST", "/api/tasks", { projectId, title: "并发任务", templateId });
    const taskBody = await taskResponse.json() as { task: { id: string } };
    const attachTaskId = taskBody.task.id;
    const gate = Promise.withResolvers<void>();
    f.session.refreshGate = gate.promise;
    const attach = f.request("POST", `/api/tasks/${attachTaskId}/attach-session`, { connectionId: f.connectionId, agentId: "free-race", templateId });
    await expect.poll(() => f.session.refreshCalls).toBeGreaterThanOrEqual(1);
    const archive = f.archive("free-race");
    gate.resolve();
    expect((await attach).status).toBe(201);
    f.session.refreshGate = null;
    expect((await archive).status).toBe(409);
    expect(f.session.archivedAgents).toEqual([]);
  }
  // Archive runs first: attach must not bind a session archived in Paseo.
  {
    const f = await setup([agent({ id: "free-race" })]);
    const { projectId, templateId } = await f.bindRun("free-placeholder", false);
    const taskResponse = await f.request("POST", "/api/tasks", { projectId, title: "并发任务 2", templateId });
    const taskBody = await taskResponse.json() as { task: { id: string } };
    const attachTaskId = taskBody.task.id;
    const gate = Promise.withResolvers<void>();
    f.session.refreshGate = gate.promise;
    const archive = f.archive("free-race");
    await expect.poll(() => f.session.refreshCalls).toBeGreaterThanOrEqual(1);
    const attach = f.request("POST", `/api/tasks/${attachTaskId}/attach-session`, { connectionId: f.connectionId, agentId: "free-race", templateId });
    gate.resolve();
    expect((await archive).status).toBe(200);
    f.session.refreshGate = null;
    expect((await attach).status).toBe(404);
    expect(f.store.tasks.getTask(attachTaskId)?.workflow_state).toBe("idle");
  }
});