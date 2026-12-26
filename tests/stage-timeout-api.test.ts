import { afterEach, describe, expect, it } from "vitest";
import { STAGE_TIMEOUT_MAX_SECONDS, STAGE_TIMEOUT_MIN_SECONDS } from "../shared/stage-timeout.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: Auth };

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type StageIn = Record<string, unknown> & {
  name: string;
  kind: "agent" | "human_only" | "delay";
  position: number;
};

type TemplateBody = {
  template: {
    id: string;
    stages: Array<{ id: string; name: string; timeoutSeconds: number | null; timeoutEscalation: string | null }>;
  };
};

type TaskDetail = {
  task: { id: string; currentStageId: string | null; currentRunId: string | null };
  stages: Array<{ id: string; name: string; kind: string; timeoutSeconds: number | null; timeoutEscalation: string | null }>;
  runs: Array<{ id: string; timeoutEscalatedAt: string | null; timeoutSnoozedUntil: string | null; timeoutEscalationCount: number }>;
};

type RpcBody = {
  result?: { isError?: boolean; tools?: ToolSchema[]; content?: Array<{ text?: string }> };
  error?: { code?: number; message?: string };
};

type ToolSchema = {
  name: string;
  inputSchema?: {
    properties?: Record<string, { items?: { properties?: Record<string, unknown> } }>;
    required?: string[];
  };
};

function agentStage(name: string, position: number): StageIn {
  return {
    name,
    kind: "agent",
    position,
    modelCandidates: [
      { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
      { provider: "omp/viate/gpt-5.5", modeId: null, thinkingOptionId: null },
    ],
    autoAdvance: true,
  };
}

function humanStage(name: string, position: number): StageIn {
  return { name, kind: "human_only", position, autoAdvance: true };
}

describe("stage timeout API", () => {
  it("persists timeout policy through human templates, snapshots it, and keeps task PATCH from overriding it", async () => {
    const desk = await bootDesk();
    const created = await createTemplate(desk, [
      { ...agentStage("开发", 0), timeoutSeconds: 7200, timeoutEscalation: "inbox_and_notify" },
      { ...agentStage("审查", 1), timeoutSeconds: 600 },
      agentStage("交付", 2),
    ]);
    expect(created.status).toBe(201);
    const template = (await bodyOf<TemplateBody>(created)).template;
    expect(template.stages.map(timeoutOf)).toEqual([
      { timeoutSeconds: 7200, timeoutEscalation: "inbox_and_notify" },
      { timeoutSeconds: 600, timeoutEscalation: "inbox" },
      { timeoutSeconds: null, timeoutEscalation: null },
    ]);
    expect(desk.store.templates.listWorkflowStages(template.id).map((row) => [row.timeout_seconds, row.timeout_escalation])).toEqual([
      [7200, "inbox_and_notify"],
      [600, "inbox"],
      [null, null],
    ]);

    const project = await createProject(desk, "超时快照");
    const task = await createTask(desk, project, "快照任务", template.id);
    expect((await taskDetail(desk, task.id)).stages).toEqual([]);
    const updated = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [
        { id: template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: 3600, timeoutEscalation: "inbox_and_notify" },
        { id: template.stages[1]!.id, ...agentStage("审查", 1), timeoutSeconds: 600 },
        { id: template.stages[2]!.id, ...agentStage("交付", 2) },
      ],
    });
    expect(updated.status).toBe(200);
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const detail = await taskDetail(desk, task.id);
    expect(detail.stages.map(timeoutOf)).toEqual([
      { timeoutSeconds: 3600, timeoutEscalation: "inbox_and_notify" },
      { timeoutSeconds: 600, timeoutEscalation: "inbox" },
      { timeoutSeconds: null, timeoutEscalation: null },
    ]);

    const patchedStage = await humanJson(desk, "PATCH", `/api/tasks/${task.id}/stages/${detail.stages[0]!.id}`, {
      allowAgentEditTask: true,
      timeoutSeconds: 60,
      timeoutEscalation: "inbox",
    });
    expect(patchedStage.status).toBe(200);
    expect(await patchedStage.json()).toMatchObject({
      stage: { timeoutSeconds: 3600, timeoutEscalation: "inbox_and_notify", allowAgentEditTask: true },
    });
    expect(desk.store.workflow.getTaskStage(detail.stages[0]!.id)).toMatchObject({
      timeout_seconds: 3600,
      timeout_escalation: "inbox_and_notify",
    });

    const cleared = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [
        { id: template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: null, timeoutEscalation: null },
        { id: template.stages[1]!.id, ...agentStage("审查", 1) },
        { id: template.stages[2]!.id, ...agentStage("交付", 2) },
      ],
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      template: { stages: [{ timeoutSeconds: null, timeoutEscalation: null }, { timeoutSeconds: null, timeoutEscalation: null }, { timeoutSeconds: null, timeoutEscalation: null }] },
    });
    expect(desk.store.workflow.getTaskStage(detail.stages[0]!.id)).toMatchObject({ timeout_seconds: 3600, timeout_escalation: "inbox_and_notify" });
  });

  it("rejects illegal timeout configurations on human create and update with bad_field", async () => {
    const desk = await bootDesk();
    const before = desk.store.templates.listWorkflowTemplates().length;
    const invalid: Array<[string, StageIn]> = [
      ["human_only with a threshold", { ...humanStage("人工", 0), timeoutSeconds: 7200 }],
      ["delay with a threshold", { name: "等待", kind: "delay", position: 0, delaySeconds: 60, timeoutSeconds: 7200 }],
      ["below the minimum", { ...agentStage("开发", 0), timeoutSeconds: STAGE_TIMEOUT_MIN_SECONDS - 1 }],
      ["above the maximum", { ...agentStage("开发", 0), timeoutSeconds: STAGE_TIMEOUT_MAX_SECONDS + 1 }],
      ["fractional seconds", { ...agentStage("开发", 0), timeoutSeconds: 60.5 }],
      ["string seconds", { ...agentStage("开发", 0), timeoutSeconds: "7200" }],
      ["mode without a threshold", { ...agentStage("开发", 0), timeoutSeconds: null, timeoutEscalation: "inbox" }],
      ["unknown mode", { ...agentStage("开发", 0), timeoutSeconds: 7200, timeoutEscalation: "email" }],
      ["non-string mode", { ...agentStage("开发", 0), timeoutSeconds: 7200, timeoutEscalation: true }],
    ];
    for (const [label, stage] of invalid) {
      const response = await createTemplate(desk, [stage]);
      expect(response.status, label).toBe(400);
      expect(await errorCode(response), label).toBe("bad_field");
    }
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(before);

    const created = await createTemplate(desk, [{ ...agentStage("开发", 0), timeoutSeconds: 7200 }]);
    expect(created.status).toBe(201);
    const template = (await bodyOf<TemplateBody>(created)).template;
    const original = desk.store.templates.listWorkflowStages(template.id);
    for (const stage of [
      { id: template.stages[0]!.id, ...humanStage("开发", 0), timeoutSeconds: 7200 },
      { id: template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: 10 },
      { id: template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: null, timeoutEscalation: "inbox" },
    ]) {
      const response = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, { stages: [stage] });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("bad_field");
    }
    expect(desk.store.templates.listWorkflowStages(template.id)).toEqual(original);
  });

  it.each(["REST", "MCP"] as const)("validates and persists timeout policy through Admin %s", async (surface) => {
    const desk = await bootDesk();
    const admin = await issueToken(desk, "超时管理员");
    const save = async (stages: StageIn[], id?: string) => {
      if (surface === "REST") {
        const response = await agentJson(desk, admin, id ? "PATCH" : "POST", `/api/agent/v1/templates${id ? `/${id}` : ""}`, {
          name: "超时模板",
          catalogConnectionId: catalogConnectionFor(desk.store),
          stages,
        });
        return { status: response.status, data: await response.json() as TemplateBody };
      }
      const { body } = await rpc(desk, admin, 1, "tools/call", {
        name: id ? "update_template" : "create_template",
        arguments: {
          name: "超时模板",
          catalogConnectionId: catalogConnectionFor(desk.store),
          stages,
          ...(id ? { templateId: id } : {}),
        },
      });
      return { status: toolStatus(body), data: toolJson<TemplateBody>(body) };
    };

    const created = await save([{ ...agentStage("开发", 0), timeoutSeconds: 7200, timeoutEscalation: "inbox_and_notify" }]);
    expect(created.status).toBe(surface === "REST" ? 201 : 200);
    expect(created.data.template.stages[0]).toMatchObject({ timeoutSeconds: 7200, timeoutEscalation: "inbox_and_notify" });
    const id = created.data.template.id;
    const updated = await save([{ id: created.data.template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: 900 }], id);
    expect(updated.status).toBe(200);
    expect(updated.data.template.stages[0]).toMatchObject({ timeoutSeconds: 900, timeoutEscalation: "inbox" });

    const illegal = await save([{ ...humanStage("人工", 0), timeoutSeconds: 7200 }], id);
    expect(illegal.status).toBe(400);
    const tooSmall = await save([{ id: created.data.template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: 30 }], id);
    expect(tooSmall.status).toBe(400);
    const orphanMode = await save([{ id: created.data.template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: null, timeoutEscalation: "inbox" }], id);
    expect(orphanMode.status).toBe(400);
    expect(desk.store.templates.listWorkflowStages(id)[0]).toMatchObject({ timeout_seconds: 900, timeout_escalation: "inbox" });

    const listed = await rpc(desk, admin, 2, "tools/list", {});
    const updateTemplate = (listed.body.result?.tools ?? []).find((tool) => tool.name === "update_template");
    const properties = updateTemplate?.inputSchema?.properties?.stages?.items?.properties ?? {};
    expect(properties.timeoutSeconds).toMatchObject({ type: ["number", "null"] });
    expect(properties.timeoutEscalation).toMatchObject({ type: ["string", "null"] });
  });

  it("shows timeout policy changes in template migration previews and applies them on confirm", async () => {
    const desk = await bootDesk();
    const created = await createTemplate(desk, [{ ...agentStage("开发", 0), timeoutSeconds: 7200, timeoutEscalation: "inbox" }]);
    const template = (await bodyOf<TemplateBody>(created)).template;
    const project = await createProject(desk, "超时迁移");
    const task = await createTask(desk, project, "迁移任务", template.id);
    desk.session.failCreate = new Error("fixture launch failure");
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(task.id)?.workflow_state).toBe("failed");
    expect(desk.store.workflow.listTaskStages(task.id)[0]).toMatchObject({ timeout_seconds: 7200, timeout_escalation: "inbox" });

    const edited = await humanJson(desk, "PATCH", `/api/templates/${template.id}`, {
      stages: [{ id: template.stages[0]!.id, ...agentStage("开发", 0), timeoutSeconds: 10800, timeoutEscalation: "inbox_and_notify" }],
    });
    expect(edited.status).toBe(200);

    const previewResponse = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration/preview`);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json() as {
      canMigrate: boolean; hasChanges: boolean; planToken: string | null;
      stageDiff: Array<{ configurationChanged: boolean; otherConfigurationChanged: boolean }>;
    };
    expect(preview.canMigrate).toBe(true);
    expect(preview.hasChanges).toBe(true);
    expect(preview.stageDiff[0]).toMatchObject({ configurationChanged: true, otherConfigurationChanged: true });
    expect(desk.store.workflow.listTaskStages(task.id)[0]).toMatchObject({ timeout_seconds: 7200 });

    const migrated = await humanJson(desk, "POST", `/api/tasks/${task.id}/template-migration`, { planToken: preview.planToken });
    expect(migrated.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task.id)[0]).toMatchObject({ timeout_seconds: 10800, timeout_escalation: "inbox_and_notify" });
    const detail = await taskDetail(desk, task.id);
    expect(detail.stages[0]).toMatchObject({ timeoutSeconds: 10800, timeoutEscalation: "inbox_and_notify" });
  });

  it("snoozes an escalated run only for a human session and keeps the task snapshot shape", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootDesk(session);
    const project = await createProject(desk, "超时等待");
    const created = await createTemplate(desk, [{ ...agentStage("开发", 0), timeoutSeconds: 7200 }]);
    const template = (await bodyOf<TemplateBody>(created)).template;
    const task = await createTask(desk, project, "超时任务", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const started = await taskDetail(desk, task.id);
    const stageId = started.task.currentStageId!;
    const runId = started.task.currentRunId!;
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    const route = `/api/tasks/${task.id}/stages/${stageId}/timeout/snooze`;

    const cookieOnly = await desk.app.request(`http://localhost${route}`, {
      method: "POST",
      headers: { cookie: desk.auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ expectedRunId: runId }),
    });
    expect(cookieOnly.status).toBe(403);
    expect(await errorCode(cookieOnly)).toBe("csrf");
    const crossOrigin = await desk.app.request(`http://localhost${route}`, {
      method: "POST",
      headers: { cookie: desk.auth.cookie, "x-desk-csrf": desk.auth.csrf, origin: "http://evil.test", "content-type": "application/json" },
      body: JSON.stringify({ expectedRunId: runId }),
    });
    expect(crossOrigin.status).toBe(403);
    expect(await errorCode(crossOrigin)).toBe("origin");
    expect((await humanJson(desk, "POST", route, {})).status).toBe(400);
    for (const extendSeconds of [STAGE_TIMEOUT_MIN_SECONDS - 1, STAGE_TIMEOUT_MAX_SECONDS + 1, 60.5, "60", true]) {
      const response = await humanJson(desk, "POST", route, { expectedRunId: runId, extendSeconds });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("bad_field");
    }

    const stageToken = bindRunToken(desk.store, runId);
    expect((await agentJson(desk, stageToken, "POST", route, { expectedRunId: runId })).status).toBe(401);
    expect((await agentJson(desk, stageToken, "POST", `/api/agent/v1/tasks/${task.id}/stages/${stageId}/timeout/snooze`, { expectedRunId: runId })).status).toBe(404);
    const admin = await issueToken(desk, "超时管家");
    expect((await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/stages/${stageId}/timeout/snooze`, { expectedRunId: runId })).status).toBe(404);
    const toolsList = await rpc(desk, admin, 1, "tools/list", {});
    expect((toolsList.body.result?.tools ?? []).map((tool) => tool.name)).not.toContain("snooze_timeout");

    markEscalated(desk, runId);
    const before = Date.now();
    const snoozed = await humanJson(desk, "POST", route, { expectedRunId: runId });
    expect(snoozed.status).toBe(200);
    expect(await snoozed.json()).toMatchObject({ task: { id: task.id, currentStageId: stageId } });
    const afterSnooze = desk.store.runs.getStageRun(runId)!;
    expect(afterSnooze.timeout_escalated_at).toBeNull();
    expect(Date.parse(afterSnooze.timeout_snoozed_until ?? "") - before).toBeGreaterThanOrEqual(7200_000 - 5_000);
    expect(desk.store.collaboration.listActivity(task.id).some((item) => item.kind === "stage_timeout_snoozed")).toBe(true);
    expect((await taskDetail(desk, task.id)).runs.find((run) => run.id === runId)).toMatchObject({
      timeoutEscalatedAt: null,
      timeoutSnoozedUntil: afterSnooze.timeout_snoozed_until,
      timeoutEscalationCount: 1,
    });

    markEscalated(desk, runId);
    const explicit = await humanJson(desk, "POST", route, { expectedRunId: runId, extendSeconds: 60 });
    expect(explicit.status).toBe(200);
    expect(Date.parse(desk.store.runs.getStageRun(runId)!.timeout_snoozed_until ?? "") - Date.now()).toBeLessThanOrEqual(61_000);

    markEscalated(desk, runId);
    const stale = await humanJson(desk, "POST", route, { expectedRunId: "run_expired" });
    expect(stale.status).toBe(409);
    expect(desk.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeTruthy();

    desk.store.db.prepare("UPDATE stage_runs SET paseo_unreachable_at = ?, paseo_unreachable_reason = ?, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), "与 Paseo 通信中断：测试", new Date().toISOString(), runId);
    const disconnected = await humanJson(desk, "POST", route, { expectedRunId: runId });
    expect(disconnected.status).toBe(409);
    const rejectDuringOutage = await humanJson(desk, "POST", `/api/tasks/${task.id}/stages/${stageId}/reject`, {
      reason: "超时后重派", expectedRunId: runId, candidateIndex: 1,
    });
    expect(rejectDuringOutage.status).toBe(409);
    expect(await errorCode(rejectDuringOutage)).toBe("paseo_unreachable");
    expect(desk.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeTruthy();
  });

  it("validates candidateIndex bounds and only lets a human re-dispatch the current agent stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootDesk(session);
    const project = await createProject(desk, "候选重派");
    const created = await createTemplate(desk, [agentStage("开发", 0), agentStage("审查", 1)]);
    const template = (await bodyOf<TemplateBody>(created)).template;
    const task = await createTask(desk, project, "换模型重派", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const devStage = desk.store.workflow.listTaskStages(task.id)[0]!;
    const firstRun = desk.store.tasks.getTask(task.id)!.current_run_id!;
    expect(desk.store.runs.getStageRun(firstRun)?.candidate_index).toBe(0);
    const rejectPath = `/api/tasks/${task.id}/stages/${devStage.id}/reject`;

    for (const candidateIndex of [-1, 1.5, "1", null]) {
      const response = await humanJson(desk, "POST", rejectPath, { reason: "非法候选", expectedRunId: firstRun, candidateIndex });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe("bad_field");
    }
    expect((await humanJson(desk, "POST", rejectPath, { reason: "越界候选", expectedRunId: firstRun, candidateIndex: 2 })).status).toBe(400);
    expect(desk.store.tasks.getTask(task.id)?.current_run_id).toBe(firstRun);
    expect(session.creates).toHaveLength(1);

    const rejected = await humanJson(desk, "POST", rejectPath, { reason: "换成第二个候选", expectedRunId: firstRun, candidateIndex: 1 });
    expect(rejected.status).toBe(200);
    const secondRun = desk.store.tasks.getTask(task.id)!.current_run_id!;
    expect(secondRun).not.toBe(firstRun);
    expect(desk.store.runs.getStageRun(secondRun)?.candidate_index).toBe(1);
    expect(session.creates.at(-1)?.options.provider).toBe("omp/viate/gpt-5.5");
    expect(desk.store.collaboration.listComments(task.id).some((item) => item.body === "换成第二个候选")).toBe(true);

    const humanCreated = await createTemplate(desk, [humanStage("验收", 0)]);
    const humanTemplate = (await bodyOf<TemplateBody>(humanCreated)).template;
    const humanTask = await createTask(desk, project, "人工阶段", humanTemplate.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${humanTask.id}/start`, {})).status).toBe(200);
    const humanStageId = desk.store.workflow.listTaskStages(humanTask.id)[0]!.id;
    const humanReject = await humanJson(desk, "POST", `/api/tasks/${humanTask.id}/stages/${humanStageId}/reject`, {
      reason: "人工阶段换模型", expectedRunId: null, candidateIndex: 0,
    });
    expect(humanReject.status).toBe(400);
    expect(await errorCode(humanReject)).toBe("bad_field");

    const waitingTask = await createTask(desk, project, "更早阶段不换模型", template.id);
    expect((await humanJson(desk, "POST", `/api/tasks/${waitingTask.id}/start`, {})).status).toBe(200);
    const firstDevRun = desk.store.tasks.getTask(waitingTask.id)!.current_run_id!;
    await desk.engine.deliverStage(waitingTask.id, firstDevRun, { kind: "agent", name: "开发 #1", stageRunId: firstDevRun }, { summary: "交给审查" });
    const reviewStage = desk.store.workflow.listTaskStages(waitingTask.id)[1]!;
    const reviewRun = desk.store.tasks.getTask(waitingTask.id)!.current_run_id!;
    const earlier = await humanJson(desk, "POST", `/api/tasks/${waitingTask.id}/stages/${reviewStage.id}/reject`, {
      reason: "打回更早阶段", targetStageId: desk.store.workflow.listTaskStages(waitingTask.id)[0]!.id, expectedRunId: reviewRun, candidateIndex: 1,
    });
    expect(earlier.status).toBe(400);
    expect(await errorCode(earlier)).toBe("bad_field");
  });
});

async function bodyOf<T>(response: Response): Promise<T> {
  // Test boundary: these response shapes are the API contracts asserted by each caller.
  return await response.json() as T;
}

function timeoutOf(stage: { timeoutSeconds: number | null; timeoutEscalation: string | null }) {
  return { timeoutSeconds: stage.timeoutSeconds, timeoutEscalation: stage.timeoutEscalation };
}

function markEscalated(desk: Desk, runId: string, at = new Date().toISOString()): void {
  desk.store.db.prepare(
    "UPDATE stage_runs SET timeout_escalated_at = ?, timeout_snoozed_until = NULL, timeout_escalation_count = timeout_escalation_count + 1, updated_at = ? WHERE id = ?",
  ).run(at, at, runId);
}

async function bootDesk(session = new FakeSession()): Promise<Desk> {
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  return { ...desk, auth };
}

async function createProject(desk: Desk, name: string): Promise<string> {
  const defaultConnectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(defaultConnectionId);
  const response = await humanJson(desk, "POST", "/api/projects", { name, defaultConnectionId, defaultCwd: "/repo" });
  expect(response.status).toBe(201);
  return (await bodyOf<{ project: { id: string } }>(response)).project.id;
}

function createTemplate(desk: Desk, stages: StageIn[]): Promise<Response> {
  return humanJson(desk, "POST", "/api/templates", {
    name: `超时模板-${Math.random().toString(36).slice(2, 8)}`,
    ...(stages.some((stage) => stage.kind === "agent") ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    reuseStageAgent: false,
    stages,
  });
}

async function createTask(desk: Desk, projectId: string, title: string, templateId: string): Promise<{ id: string }> {
  const response = await humanJson(desk, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  return (await bodyOf<{ task: { id: string } }>(response)).task;
}

async function taskDetail(desk: Desk, taskId: string): Promise<TaskDetail> {
  const response = await humanJson(desk, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return await bodyOf<TaskDetail>(response);
}

async function issueToken(desk: Desk, name: string): Promise<string> {
  const response = await humanJson(desk, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return (await bodyOf<{ secret: string }>(response)).secret;
}

function humanJson(desk: Desk, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(desk.auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })));
}

function agentJson(desk: Desk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

async function rpc(desk: Desk, token: string, id: number, method: string, params: unknown): Promise<{ status: number; body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return { status: response.status, body: await bodyOf<RpcBody>(response) };
}

function toolJson<T = Record<string, unknown>>(body: RpcBody): T {
  // Test boundary: the MCP text payload is the server contract asserted by each caller.
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as T;
}

function toolStatus(body: RpcBody): number {
  if (body.error?.code && body.error.code >= 400 && body.error.code < 600) return body.error.code;
  if (!body.result?.isError) return 200;
  return (toolJson<{ status?: number }>(body).status) ?? 500;
}

async function errorCode(response: Response): Promise<string> {
  const body = await bodyOf<{ error?: { code?: string } }>(response);
  return body.error?.code ?? "";
}