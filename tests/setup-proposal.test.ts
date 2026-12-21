import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "@shared/share-link.js";
import { FolioStore } from "../server/store/index.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("setup proposal", () => {
  it("keeps creation behind a human confirmation and retries only the failed items", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const hostA = await watchHost(desk, auth);
    const hostB = insertHost(desk.store, "第二台");
    const generation = desk.store.connections.getConnection(hostA)?.endpoint_generation ?? 0;
    desk.store.db.prepare(`INSERT INTO connection_model_catalogs(connection_id, endpoint_generation, providers_json, fetched_at, source_seq, issued_seq)
      VALUES (?, ?, ?, ?, 1, 1)`).run(hostA, generation, JSON.stringify([{
      id: "prov", label: "Prov", enabled: true, status: "ok", modes: [], models: [{ id: "model-a", label: "Model A" }],
    }]), "2026-12-14T00:00:00.000Z");
    const templateId = await createTemplate(desk, auth, hostA);
    const taskId = await createTask(desk, auth, hostA, templateId);
    const before = desk.store.tasks.listProjects().length;
    expect((await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const created = session.creates[0]?.options;
    const runToken = created?.env?.FOLIO_TOKEN ?? "";
    expect(runToken).toMatch(/^folio_run_/);
    const preapproved = ((created?.toolPolicy as { preapproved?: Array<{ tool?: string }> } | undefined)?.preapproved ?? []).map((item) => item.tool);
    expect(preapproved).toEqual(expect.arrayContaining(["get_setup_context", "submit_setup_proposal"]));

    const listed = await rpc(desk, runToken, "tools/list", {});
    const tools = toolList(listed);
    const submitSchema = tools.find((tool) => tool.name === "submit_setup_proposal");
    expect(JSON.stringify(submitSchema)).not.toMatch(/"oneOf"|"anyOf"/);
    expect(tools.map((tool) => tool.name)).toContain("get_setup_context");
    const context = await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}/setup-proposal/context`);
    expect(context.status).toBe(200);
    const contextBody = await context.json() as { connections: Array<{ url?: string; status: string; modelCatalog: { providers: Array<{ models: Array<{ id: string }> }> } | null }> };
    expect(JSON.stringify(contextBody)).not.toContain("ws://127.0.0.1:9/ws");
    expect(JSON.stringify(contextBody)).not.toContain("ws://127.0.0.1:6767/ws");
    expect(contextBody.connections.find((item) => item.modelCatalog)?.modelCatalog?.providers[0]?.models[0]?.id).toBe("model-a");

    const stageContext = await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`);
    expect(stageContext.status).toBe(200);
    expect(await stageContext.json()).toMatchObject({ rules: { canSubmitSetupProposal: true } });

    const secret = `folio_run_${"sampletoken"}`;
    const submitted = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, proposalBody(hostA, hostB, secret));
    expect(submitted.status).toBe(201);
    const draft = (await submitted.json() as { setupProposal: Proposal }).setupProposal;
    expect(JSON.stringify(draft)).not.toContain(secret);
    expect(desk.store.tasks.listProjects()).toHaveLength(before);
    expect(desk.store.templates.listWorkflowTemplates().some((item) => item.name === "建议流程")).toBe(false);

    const running = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
      proposalId: draft.id, revision: draft.revision, selectedTemplateKeys: ["flow"], selectedProjectKeys: ["app"], expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(running.status).toBe(409);
    expect((await running.json() as { error: { code: string } }).error.code).toBe("stage_running");

    const task = desk.store.tasks.getTask(taskId)!;
    await desk.engine.deliverStage(taskId, task.current_run_id!, { kind: "agent", name: "整理方案 #1", stageRunId: task.current_run_id! }, { summary: "方案好了" });
    const waiting = await detail(desk, auth, taskId);
    expect(waiting.acceptanceAction).toBeNull();
    expect(waiting.setupProposal?.status).toBe("pending_confirmation");
    expect(waiting.setupProposal?.projects.find((item) => item.key === "taken")?.existingProject?.name).toBe("原项目");
    const humanRunBefore = desk.store.tasks.getTask(taskId)?.current_run_id;
    const approve = await send(desk, auth, "POST", `/api/tasks/${taskId}/stages/${waiting.task.currentStageId}/approve`, {
      summary: "跳过创建", expectedRunId: humanRunBefore,
    });
    expect(approve.status).toBe(409);
    expect((await approve.json() as { error: { code: string } }).error.code).toBe("setup_proposal_open");
    const accepted = await send(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: humanRunBefore });
    expect(accepted.status).toBe(409);
    expect((await accepted.json() as { error: { code: string } }).error.code).toBe("setup_proposal_open");

    desk.store.connections.deleteConnection(hostB);
    const applied = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
      proposalId: draft.id,
      revision: draft.revision,
      selectedTemplateKeys: ["flow", "other"],
      selectedProjectKeys: ["app", "remote", "taken"],
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(applied.status).toBe(200);
    const partial = (await applied.json() as { proposal: Proposal; advanced: boolean }).proposal;
    expect(partial.status).toBe("partial_failed");
    expect(partial.templates.find((item) => item.key === "flow")?.result?.status).toBe("created");
    expect(partial.templates.find((item) => item.key === "other")?.result?.status).toBe("failed");
    expect(partial.projects.find((item) => item.key === "app")?.result?.status).toBe("created");
    expect(partial.projects.find((item) => item.key === "app")?.result?.binding?.status).toBe("skipped_unselected_template");
    expect(partial.projects.find((item) => item.key === "remote")?.result?.status).toBe("failed");
    expect(partial.projects.find((item) => item.key === "taken")?.result?.status).toBe("already_exists");
    expect(desk.store.tasks.getProject(partial.projects.find((item) => item.key === "taken")?.result?.projectId ?? "")?.name).toBe("原项目");
    expect(desk.store.tasks.getProject(partial.projects.find((item) => item.key === "app")?.result?.projectId ?? "")?.default_template_id).toBeNull();
    expect((await detail(desk, auth, taskId)).task.workflowState).not.toBe("completed");

    const again = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/retry`, {
      proposalId: draft.id, revision: draft.revision, expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(again.status).toBe(200);
    const still = (await again.json() as { proposal: Proposal }).proposal;
    expect(still.templates.filter((item) => item.result?.status === "created")).toHaveLength(1);
    expect(desk.store.templates.listWorkflowTemplates().filter((item) => item.name === "建议流程")).toHaveLength(1);

    insertHost(desk.store, "第二台", hostB);
    const retried = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/retry`, {
      proposalId: draft.id, revision: draft.revision, expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(retried.status).toBe(200);
    const done = await retried.json() as { proposal: Proposal; advanced: boolean };
    expect(done.proposal.status).toBe("applied");
    expect(done.advanced).toBe(true);
    expect(done.proposal.templates.filter((item) => item.result?.status === "created")).toHaveLength(2);
    expect(done.proposal.projects.find((item) => item.key === "remote")?.result?.status).toBe("created");
    expect(desk.store.templates.listWorkflowTemplates().filter((item) => item.name === "建议流程" || item.name === "另一流程")).toHaveLength(2);
    expect((await detail(desk, auth, taskId)).task.status).toBe("done");

    const share = await send(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h", includeComments: true, includeWorkflow: true });
    expect(share.status).toBe(201);
    const token = (await share.json() as { token: string }).token;
    const shared = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(shared.status).toBe(200);
    expect(JSON.stringify(await shared.json())).not.toContain("setupProposal");
  });

  it("refuses agent execution and ordinary stages, and keeps admin project creation", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth);
    const plainId = await createTemplate(desk, auth, host, false);
    const plainTask = await createTask(desk, auth, host, plainId);
    expect((await send(desk, auth, "POST", `/api/tasks/${plainTask}/start`, {})).status).toBe(200);
    const plainToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect((await agentJson(desk, plainToken, "POST", `/api/agent/v1/tasks/${plainTask}/setup-proposal`, proposalBody(host, host, "x"))).status).toBe(403);
    expect((await agentJson(desk, plainToken, "GET", `/api/agent/v1/tasks/${plainTask}/setup-proposal/context`)).status).toBe(403);
    const plainTools = toolList(await rpc(desk, plainToken, "tools/list", {})).map((tool) => tool.name);
    expect(plainTools).not.toContain("submit_setup_proposal");
    expect((await agentJson(desk, plainToken, "POST", "/api/agent/v1/projects", { name: "不该建成" })).status).toBe(403);
    expect((await agentJson(desk, plainToken, "POST", "/api/agent/v1/templates", { name: "不该建成", stages: [{ name: "人工", kind: "human_only", position: 0 }] })).status).toBe(403);

    const admin = await adminToken(desk, auth);
    const createdProject = await agentJson(desk, admin, "POST", "/api/agent/v1/projects", { name: "管理项目" });
    expect(createdProject.status).toBe(201);
    const enabled = await createTemplate(desk, auth, host, true);
    const taskId = await createTask(desk, auth, host, enabled, "/work/enabled");
    expect((await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const submitted = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, proposalBody(host, host, "folio_run_admintoken"));
    expect(submitted.status).toBe(201);
    const draft = (await submitted.json() as { setupProposal: { id: string; revision: number } }).setupProposal;
    expect((await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/apply`, {
      proposalId: draft.id, revision: draft.revision, selectedTemplateKeys: ["flow"], selectedProjectKeys: ["app"], expectedRunId: null,
    })).status).toBe(404);
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/setup-proposal/apply`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ proposalId: draft.id, revision: draft.revision, selectedTemplateKeys: ["flow"], selectedProjectKeys: ["app"], expectedRunId: null }),
    })).status).toBe(401);

    const runToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const task = desk.store.tasks.getTask(taskId)!;
    const stageId = task.current_stage_id!;
    const patched = await rpc(desk, runToken, "tools/call", {
      name: "patch_task_workflow",
      arguments: {
        ops: [{ op: "insert_stage", at: 1, stage: { name: "再来", kind: "agent", allowAgentSubmitSetupProposal: true } }],
        reason: "试着打开提交权限",
        expectedStageId: stageId,
        expectedRunId: task.current_run_id,
      },
    });
    expect(JSON.stringify(patched)).toContain("future_permission_spread");

    const replaced = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, proposalBody(host, host, "folio_run_secondtoken"));
    expect(replaced.status).toBe(201);
    const next = (await replaced.json() as { setupProposal: { revision: number } }).setupProposal;
    expect(next.revision).toBe(draft.revision + 1);
    await desk.engine.deliverStage(taskId, task.current_run_id!, { kind: "agent", name: "整理方案 #1", stageRunId: task.current_run_id! }, { summary: "第二版" });
    const stale = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
      proposalId: draft.id, revision: draft.revision, selectedTemplateKeys: ["flow"], selectedProjectKeys: ["app"], expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(stale.status).toBe(409);
    const humanRun = desk.store.tasks.getTask(taskId)?.current_run_id;
    const raced = await Promise.all([
      send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
        proposalId: (await detail(desk, auth, taskId)).setupProposal?.id,
        revision: next.revision,
        selectedTemplateKeys: ["flow"],
        selectedProjectKeys: ["app"],
        expectedRunId: humanRun,
      }),
      send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
        proposalId: (await detail(desk, auth, taskId)).setupProposal?.id,
        revision: next.revision,
        selectedTemplateKeys: ["flow"],
        selectedProjectKeys: ["app"],
        expectedRunId: humanRun,
      }),
    ]);
    const statuses = raced.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(desk.store.templates.listWorkflowTemplates().filter((item) => item.name === "建议流程")).toHaveLength(1);
    expect(desk.store.tasks.listProjects().filter((item) => item.name === "新项目")).toHaveLength(1);
  });

  it("turns an interrupted apply into a retryable partial result", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth);
    const templateId = await createTemplate(desk, auth, host, false);
    const taskId = await createTask(desk, auth, host, templateId);
    expect((await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect((await agentJson(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, proposalBody(host, host, "folio_run_restarttoken"))).status).toBe(403);
    const admin = await adminToken(desk, auth);
    const submitted = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, proposalBody(host, host, "folio_run_restarttoken"));
    expect(submitted.status).toBe(201);
    const draft = (await submitted.json() as { setupProposal: { id: string } }).setupProposal;
    const row = desk.store.setupProposals.getSetupProposal(draft.id)!;
    desk.store.db.prepare("UPDATE task_setup_proposals SET status = 'applying', selection_json = ?, results_json = ? WHERE id = ?").run(
      JSON.stringify({ templateKeys: ["flow"], projectKeys: ["app"] }),
      JSON.stringify({
        templates: [{ key: "flow", status: "pending" }, { key: "other", status: "unselected" }],
        projects: [{ key: "app", status: "created", projectId: "prj_kept", binding: { status: "pending" } }, { key: "remote", status: "unselected" }, { key: "taken", status: "unselected" }],
      }),
      row.id,
    );
    const restarted = new FolioStore(path.join(desk.root, "desk", "desk.sqlite"));
    const recovered = restarted.setupProposals.getSetupProposal(row.id)!;
    restarted.close();
    expect(recovered.status).toBe("partial_failed");
    const results = JSON.parse(recovered.results_json ?? "{}") as { templates: Array<{ key: string; status: string; errorMessage?: string }>; projects: Array<{ key: string; binding?: { status: string; errorMessage?: string } }> };
    expect(results.templates.find((item) => item.key === "flow")).toMatchObject({ status: "failed", errorMessage: "服务重启中断了创建过程，可点击重试继续" });
    expect(results.projects.find((item) => item.key === "app")?.binding?.status).toBe("failed");
    const beforeRetry = desk.store.tasks.listProjects().filter((item) => item.name === "新项目");
    const retried = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/retry`, {
      proposalId: row.id, revision: 1, expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(retried.status).toBe(200);
    const after = await retried.json() as { proposal: Proposal };
    expect(after.proposal.projects.find((item) => item.key === "app")?.result?.status).toBe("created");
    expect(desk.store.tasks.listProjects().filter((item) => item.name === "新项目")).toHaveLength(beforeRetry.length);
    expect(desk.store.templates.listWorkflowTemplates().filter((item) => item.name === "建议流程")).toHaveLength(1);
    const columns = desk.store.db.prepare("PRAGMA table_info(workflow_stages)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "allow_agent_submit_setup_proposal")).toBe(true);
  });
});

type Proposal = {
  id: string;
  revision: number;
  status: string;
  templates: Array<{ key: string; result: { status: string; templateId?: string | null; binding?: { status: string } | null } | null }>;
  projects: Array<{ key: string; existingProject: { name: string } | null; result: { status: string; projectId?: string | null; binding?: { status: string } | null } | null }>;
};

function proposalBody(hostA: string, hostB: string, secret: string) {
  return {
    summary: "把常用目录收进来",
    templates: [
      {
        key: "flow",
        name: "建议流程",
        description: `说明 ${secret}`,
        rationale: "常用",
        catalogConnectionId: hostA,
        stages: [{ name: "开发", kind: "agent", position: 0, promptTemplate: `按这个做 ${secret}`, modelCandidates: [{ provider: "omp/test-model", modeId: null, thinkingOptionId: null }] }],
      },
      {
        key: "other",
        name: "另一流程",
        description: "",
        catalogConnectionId: hostB,
        stages: [{ name: "人工", kind: "human_only", position: 0, promptTemplate: "" }],
      },
      {
        key: "skipped",
        name: "未选流程",
        description: "",
        stages: [{ name: "确认", kind: "human_only", position: 0, promptTemplate: "" }],
      },
    ],
    projects: [
      { key: "app", connectionId: hostA, name: "新项目", defaultCwd: "/work/new", summary: "", templateKey: "skipped" },
      { key: "remote", connectionId: hostB, name: "远端项目", defaultCwd: "/work/remote", summary: "" },
      { key: "taken", connectionId: hostA, name: "想覆盖的名字", defaultCwd: "/work/app/", summary: "" },
    ],
  };
}

async function createTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, host: string, submit = true): Promise<string> {
  const response = await send(desk, auth, "POST", "/api/templates", {
    name: submit ? "初始化" : "普通",
    catalogConnectionId: host,
    stages: [
      {
        name: "整理方案",
        kind: "agent",
        position: 0,
        promptTemplate: "提交方案",
        modelCandidates: [{ provider: "omp/test-model", modeId: null, thinkingOptionId: null }],
        allowAgentSubmitSetupProposal: submit,
        allowAgentEditFutureStages: submit,
      },
      { name: "确认", kind: "human_only", position: 1, promptTemplate: "确认方案" },
    ],
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function watchHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function createTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, host: string, templateId: string, cwd = "/work/app"): Promise<string> {
  const project = await send(desk, auth, "POST", "/api/projects", {
    name: "原项目",
    defaultConnectionId: host,
    defaultCwd: cwd,
    importPaseo: true,
  });
  expect(project.status).toBe(201);
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  const response = await send(desk, auth, "POST", "/api/tasks", {
    projectId,
    title: "初始化",
    description: "确认方案",
    acceptanceCriteria: "能创建",
    templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

function insertHost(store: FolioStore, name: string, id = `con_${Math.random().toString(36).slice(2, 10)}`): string {
  const now = new Date().toISOString();
  store.connections.insertConnection({
    id,
    name,
    url: "ws://127.0.0.1:9/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 0,
    inject_folio_mcp: 1, system_prompt: "",
    server_id: null,
    endpoint_generation: 0,
    created_at: now,
    updated_at: now,
  });
  return id;
}

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

async function detail(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await send(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    acceptanceAction: unknown;
    task: { status: string; workflowState: string; currentStageId: string | null };
    setupProposal: Proposal | null;
  }>;
}

function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

function rpc(desk: OpenedFolio, token: string, method: string, params: unknown): Promise<unknown> {
  return agentJson(desk, token, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method, params }).then(async (response) => {
    expect(response.status).toBe(200);
    return response.json();
  });
}

function toolList(body: unknown): Array<{ name: string; inputSchema?: unknown }> {
  const result = body as { result?: { tools?: Array<{ name: string }> } };
  return result.result?.tools ?? [];
}
