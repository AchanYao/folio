import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";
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

describe("setup task", () => {
  it("creates one idle task in the default project and reuses it until it is closed", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const before = desk.store.templates.listWorkflowTemplates().length;
    const created = await send(desk, auth, "POST", "/api/setup-task", {}, { "x-folio-language": "zh-CN" });
    expect(created.status).toBe(201);
    const first = await created.json() as SetupBody;
    expect(first.created).toBe(true);
    expect(first.started).toBe(false);
    expect(first.task.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(first.task.description).toContain("允许读取历史会话：是");
    expect(first.task.description).toContain("不提议也不创建项目");
    expect(first.task.description).toContain("读取会话正文：否");
    const stages = desk.store.workflow.listTaskStages(first.task.id);
    expect(stages.map((stage) => stage.name)).toEqual(["分析历史并拟定流程模板", "确认流程模板方案"]);
    expect(stages[0]).toMatchObject({ kind: "agent", auto_advance: 1, allow_agent_submit_setup_proposal: 1, allow_agent_edit_task: 0, isolate_workspace: 0 });
    expect(stages[1]).toMatchObject({ kind: "human_only", auto_advance: 0, default_reject_position: 0 });
    expect(stages[0]?.prompt_template).toContain("不要调用 submit_setup_proposal 或 deliver_stage");
    expect(stages[0]?.prompt_template).toContain("只提交 templates");
    expect(desk.store.tasks.getTask(first.task.id)).toMatchObject({ worktree_enabled: 0, template_id: null, reuse_stage_agent: 1 });
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(before);

    const english = await send(desk, auth, "POST", "/api/setup-task", {}, { "x-folio-language": "en" });
    expect(english.status).toBe(200);
    const reused = await english.json() as SetupBody;
    expect(reused.created).toBe(false);
    expect(reused.task.id).toBe(first.task.id);
    expect(reused.task.description).toContain("允许读取历史会话");

    const parallel = await Promise.all([
      send(desk, auth, "POST", "/api/setup-task", {}),
      send(desk, auth, "POST", "/api/setup-task", {}),
    ]);
    const ids = await Promise.all(parallel.map(async (response) => ((await response.json()) as SetupBody).task.id));
    expect(new Set(ids)).toEqual(new Set([first.task.id]));
    expect(desk.store.tasks.listTasks({ projectId: DEFAULT_PROJECT_ID }).filter((task) => task.status !== "done" && task.status !== "closed")).toHaveLength(1);

    desk.store.tasks.updateTask(first.task.id, { status: "closed", workflow_state: "closed", updated_at: new Date().toISOString() });
    const again = await send(desk, auth, "POST", "/api/setup-task", {}, { "x-folio-language": "en" });
    expect(again.status).toBe(201);
    const second = await again.json() as SetupBody;
    expect(second.task.id).not.toBe(first.task.id);
    expect(second.task.description).toContain("Allow reading history: yes");
    expect(second.task.description).toContain("does not propose or create projects");
    expect(second.task.description).toContain("Read session bodies: no");
    expect(desk.store.workflow.listTaskStages(second.task.id)[0]?.name).toBe("Analyze history and draft workflow templates");
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(before);
  });

  it("fills a missing stage environment on start and does not finish the task when the turn ends without delivery", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await send(desk, auth, "POST", "/api/setup-task", {});
    const body = await created.json() as SetupBody;
    expect(body.missingConfig).toEqual(["connection", "cwd", "model"]);
    const host = await watchHost(desk, auth);
    session.catalog = {
      providers: [{ id: "omp", label: "Omp", enabled: true, status: "ok", modes: [], models: [{ id: "test-model", label: "Test" }] }],
      workspaces: [],
      projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
    };
    expect((await send(desk, auth, "POST", `/api/tasks/${body.task.id}/start`, {})).status).toBe(200);
    const stage = desk.store.workflow.listTaskStages(body.task.id)[0];
    expect(stage?.connection_id).toBe(host);
    expect(stage?.cwd).toBe("/work/app");
    expect(stage?.model_candidates_json).toContain("omp/test-model");
    await expect.poll(() => desk.store.tasks.getTask(body.task.id)?.workflow_state).toBe("awaiting_delivery");
    expect(desk.store.tasks.getTask(body.task.id)?.status).not.toBe("done");
    const inbox = await send(desk, auth, "GET", "/api/inbox");
    expect(await inbox.json()).toMatchObject({ items: [expect.objectContaining({ taskId: body.task.id, reason: "awaiting_delivery" })] });
  });

  it("rejects projects on a preset setup task and confirms a template-only proposal to completion", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);
    const beforeProjects = desk.store.tasks.listProjects().length;
    const beforeTemplates = desk.store.templates.listWorkflowTemplates().length;
    const created = await agent(desk, admin, "POST", "/api/agent/v1/setup-task", {
      language: "zh-CN",
      connectionId: host,
      cwd: "/work/app",
      modelCandidates: [{ provider: "omp/test-model" }],
      autoStart: true,
    });
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as SetupBody).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(token).toMatch(/^folio_run_/);
    const withProject = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      summary: "试图导入项目",
      templates: [{
        key: "flow", name: "建议流程", description: "", rationale: "常用",
        catalogConnectionId: host,
        stages: [{ name: "开发", kind: "agent", position: 0, promptTemplate: "按习惯做", modelCandidates: [{ provider: "omp/test-model" }] }],
      }],
      projects: [{ key: "app", connectionId: host, name: "新项目", defaultCwd: "/work/app", summary: "", templateKey: "flow" }],
    });
    expect(withProject.status).toBe(400);
    expect((await withProject.json() as { error: { code: string } }).error.code).toBe("bad_field");
    expect(desk.store.setupProposals.latestSetupProposal(taskId)).toBeNull();

    const submitted = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      summary: "只沉淀流程模板",
      templates: [{
        key: "flow", name: "建议流程", description: "", rationale: "常用",
        catalogConnectionId: host,
        stages: [{ name: "开发", kind: "agent", position: 0, promptTemplate: "按习惯做", modelCandidates: [{ provider: "omp/test-model" }] }],
      }],
    });
    expect(submitted.status).toBe(201);
    expect(desk.store.tasks.listProjects()).toHaveLength(beforeProjects);
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(beforeTemplates);
    const draft = (await submitted.json() as { setupProposal: { id: string; revision: number; projects: unknown[] } }).setupProposal;
    expect(draft.projects).toEqual([]);
    const task = desk.store.tasks.getTask(taskId)!;
    expect((await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: task.current_run_id, summary: "方案好了",
    })).status).toBe(200);
    const waiting = desk.store.tasks.getTask(taskId)!;
    expect(waiting.workflow_state).toBe("waiting_human");
    const rejected = await send(desk, auth, "POST", `/api/tasks/${taskId}/stages/${waiting.current_stage_id}/reject`, {
      reason: "流程太泛", expectedRunId: waiting.current_run_id, targetStageId: desk.store.workflow.listTaskStages(taskId)[0]?.id,
    });
    expect(rejected.status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    const revised = await agent(desk, session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? token, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      summary: "收窄流程",
      templates: [{
        key: "flow", name: "建议流程", description: "", rationale: "按打回收窄",
        catalogConnectionId: host,
        stages: [{ name: "开发", kind: "agent", position: 0, promptTemplate: "只做这个目录", modelCandidates: [{ provider: "omp/test-model" }] }],
      }],
      projects: [],
    });
    expect(revised.status).toBe(201);
    const revision = (await revised.json() as { setupProposal: { id: string; revision: number } }).setupProposal;
    expect(revision.revision).toBeGreaterThan(draft.revision);
    const running = desk.store.tasks.getTask(taskId)!;
    expect((await agent(desk, session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: running.current_run_id, summary: "改好了",
    })).status).toBe(200);
    const human = desk.store.tasks.getTask(taskId)!;
    const applied = await send(desk, auth, "POST", `/api/tasks/${taskId}/setup-proposal/apply`, {
      proposalId: revision.id, revision: revision.revision, selectedTemplateKeys: ["flow"], selectedProjectKeys: [], expectedRunId: human.current_run_id,
    });
    expect(applied.status).toBe(200);
    expect(desk.store.tasks.listProjects()).toHaveLength(beforeProjects);
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(beforeTemplates + 1);
    expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");
  });
});

type SetupBody = {
  created: boolean;
  started: boolean;
  missingConfig: string[];
  task: { id: string; projectId: string; description: string };
};

async function watchHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}
