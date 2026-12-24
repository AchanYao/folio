import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { STAGE_WAIT_EVENT_TYPES } from "@shared/dto/workflow.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const dirs: string[] = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

type StageDef = {
  name: string;
  position: number;
  kind: "agent" | "human_only" | "delay";
  autoAdvance: boolean;
  promptTemplate: string;
  modelCandidates?: Array<{ provider: string; modeId: null; thinkingOptionId: null }>;
  allowAgentDispatch?: boolean;
};

type TaskView = {
  id: string;
  status: string;
  workflowState: string;
  currentStageId: string | null;
  currentRunId: string | null;
  stages: Array<{ id: string; name: string; status: string }>;
  stageWait: {
    id: string;
    blocked: boolean;
    conditions: Array<{
      targetTaskId: string;
      targetStageId: string | null;
      eventType: string;
      satisfied: boolean;
      blocked: boolean;
      blockedReason?: string | null;
      outcome?: string;
    }>;
  } | null;
};

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-wait-term-"));
  dirs.push(dir);
  return dir;
}

function agentStage(name: string, position: number, extra: Partial<StageDef> = {}): StageDef {
  return {
    name,
    position,
    kind: "agent",
    autoAdvance: true,
    promptTemplate: "Complete this stage.",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

async function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function agentReq(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function setupProjectAndTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, options?: { reuseStageAgent?: boolean; stages?: StageDef[]; connectionId?: string }) {
  const connectionId = options?.connectionId ?? await createLiveConnection(desk, auth);
  const project = await (await json(desk, auth, "POST", "/api/projects", {
    name: options?.reuseStageAgent ? "WaitTermReuse" : "WaitTerm",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency: 10,
  })).json() as { project: { id: string } };
  const template = await (await json(desk, auth, "POST", "/api/templates", {
    name: options?.reuseStageAgent ? "Reuse" : "Single",
    catalogConnectionId: connectionId,
    reuseStageAgent: options?.reuseStageAgent ?? false,
    stages: options?.stages ?? [agentStage("Work", 0)],
  })).json() as { template: { id: string } };
  return { connectionId, projectId: project.project.id, templateId: template.template.id };
}

async function createLiveConnection(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", {
    name: "Local",
    url: "ws://127.0.0.1:6767/ws",
    password: ["pw", "local", "test", "123"].join("-"),
  });
  expect(created.status).toBe(201);
  const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  return connectionId;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId?: string, extra: Record<string, unknown> = {}) {
  const res = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    ...(templateId ? { templateId } : {}),
    ...extra,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: { id: string } }).task.id;
}

async function taskOf(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<TaskView> {
  const body = await (await json(desk, auth, "GET", `/api/tasks/${taskId}`)).json() as {
    task: Omit<TaskView, "stages" | "stageWait">;
    stages: TaskView["stages"];
    stageWait: TaskView["stageWait"];
  };
  return { ...body.task, stages: body.stages, stageWait: body.stageWait };
}

function tokenFor(session: FakeSession, taskId: string): string {
  const created = [...session.creates].reverse().find((item) => item.options.env?.FOLIO_TASK_ID === taskId);
  if (!created?.options.env?.FOLIO_TOKEN) throw new Error(`missing token for ${taskId}`);
  return created.options.env.FOLIO_TOKEN;
}

async function startTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
}

describe("stage wait task.terminal, mutual exclusion, and symmetric blocked alerts", () => {
  it("exports task.terminal in STAGE_WAIT_EVENT_TYPES and documents it in wait_for_task_events MCP schema", async () => {
    expect(STAGE_WAIT_EVENT_TYPES).toEqual([
      "stage.delivered",
      "stage.entered",
      "stage.rejected",
      "task.done",
      "task.closed",
      "task.terminal",
    ]);
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { name: "admin" })).json()) as { secret: string }).secret;
    const mcpRes = await agentReq(desk, admin, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(mcpRes.status).toBe(200);
    const body = await mcpRes.json() as { result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> } };
    const waitTool = body.result.tools.find((item) => item.name === "wait_for_task_events");
    expect(waitTool).toBeTruthy();
    expect(waitTool!.inputSchema.type).toBe("object");
    expect(waitTool!.inputSchema).not.toHaveProperty("oneOf");
    expect(waitTool!.inputSchema).not.toHaveProperty("anyOf");
    const serialized = JSON.stringify(waitTool);
    expect(/[\u3400-\u9fff]/.test(serialized)).toBe(false);
    expect(waitTool!.description).toMatch(/task\.terminal/);
    expect(waitTool!.description).toMatch(/ALL|AND/i);
    const props = waitTool!.inputSchema.properties as {
      conditions: { items: { properties: { eventType: { enum?: string[]; description: string }; targetStageId: { description: string } } } };
    };
    expect(props.conditions.items.properties.eventType.enum).toEqual([...STAGE_WAIT_EVENT_TYPES]);
    expect(props.conditions.items.properties.targetStageId.description).toMatch(/task\.terminal/);
  });

  it("wakes exactly once on done or closed for task.terminal with (done)/(closed) summary and no secret/body leak", async () => {
    const secret = ["sk", "fake", "terminal", "secret", "9999"].join("-");
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const { connectionId, projectId, templateId } = await setupProjectAndTemplate(desk, auth);
    const { templateId: reuseTemplateId } = await setupProjectAndTemplate(desk, auth, { reuseStageAgent: true, connectionId });

    // Fresh session wakes on done
    const targetDone = await makeTask(desk, auth, projectId, "DoneTarget", templateId, { description: `PRIVATE_DESC ${secret}` });
    const waiterDone = await makeTask(desk, auth, projectId, "WaitDone", templateId);
    await startTask(desk, auth, targetDone);
    await startTask(desk, auth, waiterDone);
    const waiterDoneCreates = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === waiterDone).length;
    const regDone = await agentReq(desk, tokenFor(session, waiterDone), "POST", `/api/agent/v1/tasks/${waiterDone}/stage-wait`, {
      reason: "Await target end",
      conditions: [{ targetTaskId: targetDone, eventType: "task.terminal" }],
    });
    expect(regDone.status).toBe(200);
    expect(await regDone.json()).toMatchObject({ waited: true, status: "waiting" });

    // Completing target emits both task.status_changed(->done) and workflow.completed
    expect((await agentReq(desk, tokenFor(session, targetDone), "POST", `/api/agent/v1/tasks/${targetDone}/deliver`, { summary: "finished" })).status).toBe(200);
    await desk.bridge.drain();
    const waiterDoneCreatesAfter = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === waiterDone).length;
    expect(waiterDoneCreatesAfter).toBe(waiterDoneCreates + 1);
    const promptDone = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === waiterDone).at(-1)?.options.prompt ?? "";
    expect(promptDone).toMatch(/- task\.terminal \(done\) task \S+ stage - seq \d+ at /);
    expect(promptDone).not.toContain("PRIVATE_DESC");
    expect(promptDone).not.toContain(secret);
    const waitSatEventsDone = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: waiterDone, types: ["stage.wait_satisfied"] });
    expect(waitSatEventsDone.events).toHaveLength(1);
    // task.terminal must not appear as a task_events type
    const terminalEvents = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["task.terminal"] });
    expect(terminalEvents.events).toHaveLength(0);

    // Reuse session wakes on closed
    const targetClosed = await makeTask(desk, auth, projectId, "ClosedTarget", templateId);
    const waiterClosed = await makeTask(desk, auth, projectId, "WaitClosed", reuseTemplateId);
    await startTask(desk, auth, targetClosed);
    await startTask(desk, auth, waiterClosed);
    const waiterClosedCreates = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === waiterClosed).length;
    expect((await agentReq(desk, tokenFor(session, waiterClosed), "POST", `/api/agent/v1/tasks/${waiterClosed}/stage-wait`, {
      conditions: [{ targetTaskId: targetClosed, eventType: "task.terminal" }],
    })).status).toBe(200);

    const targetClosedView = await taskOf(desk, auth, targetClosed);
    expect((await json(desk, auth, "POST", `/api/tasks/${targetClosed}/close`, {
      reason: `SECRET_CLOSE_REASON ${secret}`,
      expectedRunId: targetClosedView.currentRunId,
    })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === waiterClosed).length).toBe(waiterClosedCreates);
    const reusedPrompt = session.sends.at(-1)?.text ?? "";
    expect(reusedPrompt).toMatch(/- task\.terminal \(closed\) task \S+ stage - seq \d+ at /);
    expect(reusedPrompt).not.toContain("SECRET_CLOSE_REASON");
    expect(reusedPrompt).not.toContain(secret);
    const waitSatEventsClosed = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: waiterClosed, types: ["stage.wait_satisfied"] });
    expect(waitSatEventsClosed.events).toHaveLength(1);
  });

  it("returns already_satisfied with outcome when registering task.terminal on done or closed targets, and preserves ALL semantics", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const { projectId, templateId } = await setupProjectAndTemplate(desk, auth);

    const doneTarget = await makeTask(desk, auth, projectId, "AlreadyDone");
    expect((await json(desk, auth, "PATCH", `/api/tasks/${doneTarget}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${doneTarget}/accept`, {})).status).toBe(200);
    const closedTarget = await makeTask(desk, auth, projectId, "AlreadyClosed");
    await json(desk, auth, "POST", `/api/tasks/${closedTarget}/close`, { reason: "won't do", expectedRunId: null });

    const waiter = await makeTask(desk, auth, projectId, "Waiter", templateId);
    await startTask(desk, auth, waiter);
    const waiterToken = tokenFor(session, waiter);

    const res1 = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [
        { targetTaskId: doneTarget, eventType: "task.terminal" },
        { targetTaskId: closedTarget, eventType: "task.terminal" },
      ],
    });
    expect(res1.status).toBe(200);
    const body1 = await res1.json() as { waited: boolean; status: string; triggers: Array<{ targetTaskId: string; eventType: string; outcome?: string }> };
    expect(body1.waited).toBe(false);
    expect(body1.status).toBe("already_satisfied");
    expect(body1.triggers).toHaveLength(2);
    expect(body1.triggers.find((t) => t.targetTaskId === doneTarget)?.outcome).toBe("done");
    expect(body1.triggers.find((t) => t.targetTaskId === closedTarget)?.outcome).toBe("closed");

    // Token must still be valid and stage still running
    const stillRunning = await taskOf(desk, auth, waiter);
    expect(stillRunning.workflowState).toBe("running");

    // Multi-condition ALL: targetA done, targetB still open -> stays waiting until targetB closes
    const openA = await makeTask(desk, auth, projectId, "OpenA", templateId);
    const openB = await makeTask(desk, auth, projectId, "OpenB", templateId);
    await startTask(desk, auth, openA);
    await startTask(desk, auth, openB);
    expect((await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [
        { targetTaskId: openA, eventType: "task.terminal" },
        { targetTaskId: openB, eventType: "task.terminal" },
      ],
    })).status).toBe(200);

    await agentReq(desk, tokenFor(session, openA), "POST", `/api/agent/v1/tasks/${openA}/deliver`, { summary: "A done" });
    await desk.bridge.drain();
    expect((await taskOf(desk, auth, waiter)).workflowState).toBe("waiting_dependencies");

    const openBView = await taskOf(desk, auth, openB);
    await json(desk, auth, "POST", `/api/tasks/${openB}/close`, { reason: "B closed", expectedRunId: openBView.currentRunId });
    await desk.bridge.drain();
    expect((await taskOf(desk, auth, waiter)).workflowState).toBe("running");
  });

  it("rejects conflicting done+closed, task.terminal with targetStageId, and impossible terminal states without parking", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const { projectId, templateId } = await setupProjectAndTemplate(desk, auth, {
      stages: [agentStage("S1", 0), agentStage("S2", 1)],
    });

    const target = await makeTask(desk, auth, projectId, "OpenTarget", templateId);
    const waiter = await makeTask(desk, auth, projectId, "Waiter", templateId);
    await startTask(desk, auth, target);
    await startTask(desk, auth, waiter);
    const waiterToken = tokenFor(session, waiter);
    const targetStages = (await taskOf(desk, auth, target)).stages;

    // task.done + task.closed on same target -> 400 bad_field
    const conflict = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [
        { targetTaskId: target, eventType: "task.done" },
        { targetTaskId: target, eventType: "task.closed" },
      ],
    });
    expect(conflict.status).toBe(400);
    const conflictBody = await conflict.json() as { error: { code: string; message: string } };
    expect(conflictBody.error.code).toBe("bad_field");
    expect(conflictBody.error.message).toMatch(/task\.terminal/);

    // task.terminal with targetStageId -> 400 bad_field
    const withStage = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [{ targetTaskId: target, targetStageId: targetStages[0]!.id, eventType: "task.terminal" }],
    });
    expect(withStage.status).toBe(400);
    expect((await withStage.json()).error.code).toBe("bad_field");

    // Target done: task.closed -> 409 wait_condition_impossible; stage.rejected -> allowed!
    const doneTarget = await makeTask(desk, auth, projectId, "DoneTarget", templateId);
    await startTask(desk, auth, doneTarget);
    await agentReq(desk, tokenFor(session, doneTarget), "POST", `/api/agent/v1/tasks/${doneTarget}/deliver`, { summary: "s1" });
    await desk.bridge.drain();
    await agentReq(desk, tokenFor(session, doneTarget), "POST", `/api/agent/v1/tasks/${doneTarget}/deliver`, { summary: "s2" });
    await desk.bridge.drain();
    expect((await taskOf(desk, auth, doneTarget)).workflowState).toBe("completed");

    const waitClosedOnDone = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [{ targetTaskId: doneTarget, eventType: "task.closed" }],
    });
    expect(waitClosedOnDone.status).toBe(409);
    expect((await waitClosedOnDone.json()).error.code).toBe("wait_condition_impossible");

    // Target closed after S1 delivered: stage.delivered(S1) -> already_satisfied; stage.delivered(S2), task.done, stage.rejected -> 409
    const closedTarget = await makeTask(desk, auth, projectId, "ClosedTarget", templateId);
    await startTask(desk, auth, closedTarget);
    const closedStages = (await taskOf(desk, auth, closedTarget)).stages;
    await agentReq(desk, tokenFor(session, closedTarget), "POST", `/api/agent/v1/tasks/${closedTarget}/deliver`, { summary: "s1 delivered" });
    await desk.bridge.drain();
    const closedMid = await taskOf(desk, auth, closedTarget);
    await json(desk, auth, "POST", `/api/tasks/${closedTarget}/close`, { reason: "stop", expectedRunId: closedMid.currentRunId });

    const alreadyDeliveredOnClosed = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [{ targetTaskId: closedTarget, targetStageId: closedStages[0]!.id, eventType: "stage.delivered" }],
    });
    expect(alreadyDeliveredOnClosed.status).toBe(200);
    expect((await alreadyDeliveredOnClosed.json()).status).toBe("already_satisfied");

    for (const cond of [
      { targetTaskId: closedTarget, eventType: "task.done" },
      { targetTaskId: closedTarget, targetStageId: closedStages[1]!.id, eventType: "stage.delivered" },
      { targetTaskId: closedTarget, targetStageId: closedStages[1]!.id, eventType: "stage.entered" },
      { targetTaskId: closedTarget, eventType: "stage.rejected" },
    ]) {
      const res = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, { conditions: [cond] });
      expect(res.status, JSON.stringify(cond)).toBe(409);
      expect((await res.json()).error.code).toBe("wait_condition_impossible");
    }

    // stage.rejected on done target IS still allowed (reopening workflow)
    const rejOnDone = await agentReq(desk, waiterToken, "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
      conditions: [{ targetTaskId: doneTarget, eventType: "stage.rejected" }],
    });
    expect(rejOnDone.status).toBe(200);
    expect((await rejOnDone.json()).waited).toBe(true);
  });

  it("reconciles target_done stage_wait_blocked across workflow completion, dispatch complete, human/admin accept, patch, and reopening", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { name: "admin" })).json()) as { secret: string }).secret;
    const { connectionId, projectId, templateId } = await setupProjectAndTemplate(desk, auth);
    const { templateId: dispatchTpl } = await setupProjectAndTemplate(desk, auth, {
      connectionId,
      stages: [agentStage("Dispatch", 0, { allowAgentDispatch: true })],
    });

    const cases: Array<{ name: string; finish: (targetId: string) => Promise<void>; reopen?: (targetId: string) => Promise<void> }> = [
      {
        name: "workflow_complete",
        finish: async (id) => {
          await startTask(desk, auth, id);
          expect((await agentReq(desk, tokenFor(session, id), "POST", `/api/agent/v1/tasks/${id}/deliver`, { summary: "done" })).status).toBe(200);
          await desk.bridge.drain();
        },
        reopen: async (id) => {
          const view = await taskOf(desk, auth, id);
          expect((await json(desk, auth, "POST", `/api/tasks/${id}/stages/${view.stages[0]!.id}/reject`, {
            reason: "reopen",
            expectedRunId: null,
          })).status).toBe(200);
        },
      },
      {
        name: "attach_session_deliver",
        finish: async (id) => {
          session.agents.push(sampleAgent({
            id: `ext-wait-deliver-${id}`,
            cwd: "/work/app",
            workspaceId: null,
            status: "idle",
          }));
          expect((await agentReq(desk, admin, "POST", `/api/agent/v1/tasks/${id}/attach-session`, {
            agentId: `ext-wait-deliver-${id}`,
            mode: "deliver",
            summary: "attached done",
          })).status).toBe(201);
          await desk.bridge.drain();
        },
        reopen: async (id) => {
          const view = await taskOf(desk, auth, id);
          expect((await json(desk, auth, "POST", `/api/tasks/${id}/stages/${view.stages[0]!.id}/reject`, {
            reason: "reopen",
            expectedRunId: null,
          })).status).toBe(200);
        },
      },
      {
        name: "dispatch_complete",
        finish: async (id) => {
          await startTask(desk, auth, id);
          expect((await agentReq(desk, tokenFor(session, id), "POST", `/api/agent/v1/tasks/${id}/dispatch`, {
            action: "complete",
            summary: "answered",
            reason: "simple",
          })).status).toBe(200);
          await desk.bridge.drain();
        },
      },
      {
        name: "human_unstaged_accept",
        finish: async (id) => {
          await json(desk, auth, "PATCH", `/api/tasks/${id}`, { status: "awaiting_review" });
          expect((await json(desk, auth, "POST", `/api/tasks/${id}/accept`, {})).status).toBe(200);
        },
        reopen: async (id) => {
          expect((await json(desk, auth, "PATCH", `/api/tasks/${id}`, { status: "in_progress" })).status).toBe(200);
        },
      },
      {
        name: "admin_unstaged_accept",
        finish: async (id) => {
          await json(desk, auth, "PATCH", `/api/tasks/${id}`, { status: "awaiting_review" });
          expect((await agentReq(desk, admin, "POST", `/api/agent/v1/tasks/${id}/accept`, {})).status).toBe(200);
        },
        reopen: async (id) => {
          expect((await json(desk, auth, "PATCH", `/api/tasks/${id}`, { status: "in_progress" })).status).toBe(200);
        },
      },
    ];

    for (const item of cases) {
      const targetTpl = item.name === "workflow_complete" || item.name === "attach_session_deliver"
        ? templateId
        : item.name === "dispatch_complete"
          ? dispatchTpl
          : undefined;
      const target = await makeTask(desk, auth, projectId, `Target-${item.name}`, targetTpl);
      const waiter = await makeTask(desk, auth, projectId, `Waiter-${item.name}`, templateId);
      await startTask(desk, auth, waiter);
      expect((await agentReq(desk, tokenFor(session, waiter), "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
        conditions: [{ targetTaskId: target, eventType: "task.closed" }],
      })).status).toBe(200);

      await item.finish(target);

      const waiterView = await taskOf(desk, auth, waiter);
      expect(waiterView.workflowState, item.name).toBe("waiting_dependencies");
      expect(waiterView.stageWait?.blocked, item.name).toBe(true);
      expect(waiterView.stageWait?.conditions[0]?.blockedReason, item.name).toBe("target_done");

      const inboxZh = await (await desk.app.request("http://localhost/api/inbox", {
        headers: { cookie: auth.cookie, "x-folio-language": "zh-CN" },
      })).json() as { items: Array<{ taskId: string; reason: string; detail: string }> };
      const rowZh = inboxZh.items.find((entry) => entry.taskId === waiter);
      expect(rowZh?.reason, item.name).toBe("stage_wait_blocked");
      expect(rowZh?.detail, item.name).toContain("已完成");
      expect(rowZh?.detail, item.name).toContain("不会再发生");

      const inboxEn = await (await desk.app.request("http://localhost/api/inbox", {
        headers: { cookie: auth.cookie, "x-folio-language": "en" },
      })).json() as { items: Array<{ taskId: string; reason: string; detail: string }> };
      const rowEn = inboxEn.items.find((entry) => entry.taskId === waiter);
      expect(rowEn?.detail, item.name).toContain("already completed");
      expect(rowEn?.detail, item.name).toContain("task.closed");

      const ledger = desk.store.outboundWebhooks.getInboxState(waiter);
      expect(ledger?.reason, item.name).toBe("stage_wait_blocked");
      const entered = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: waiter, types: ["inbox.entered"] });
      expect(entered.events.filter((ev) => ev.payload.reason === "stage_wait_blocked"), item.name).toHaveLength(1);
      // Re-reconciling must stay idempotent (still exactly 1 inbox.entered event).
      desk.store.reconcileInbox([target], { includeDependents: true });
      const enteredAfterDedup = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: waiter, types: ["inbox.entered"] });
      expect(enteredAfterDedup.events.filter((ev) => ev.payload.reason === "stage_wait_blocked"), `${item.name} dedup`).toHaveLength(1);

      if (item.reopen) {
        await item.reopen(target);
        const afterReopen = await taskOf(desk, auth, waiter);
        expect(afterReopen.stageWait?.blocked, `${item.name} reopen`).toBe(false);
        expect(afterReopen.stageWait?.conditions[0]?.blockedReason, `${item.name} reopen`).toBeNull();
        expect(desk.store.outboundWebhooks.getInboxState(waiter), `${item.name} reopen ledger`).toBeNull();
        const inboxAfter = await (await json(desk, auth, "GET", "/api/inbox")).json() as { items: Array<{ taskId: string }> };
        expect(inboxAfter.items.some((entry) => entry.taskId === waiter), `${item.name} reopen inbox`).toBe(false);
      }
    }

    // Normal wake-up controls: attach-session(mode=deliver) auto-completion wakes task.done and task.terminal waiters.
    for (const eventType of ["task.done", "task.terminal"] as const) {
      const target = await makeTask(desk, auth, projectId, `Target-wake-${eventType}`, templateId);
      const waiter = await makeTask(desk, auth, projectId, `Waiter-wake-${eventType}`, templateId);
      await startTask(desk, auth, waiter);
      expect((await agentReq(desk, tokenFor(session, waiter), "POST", `/api/agent/v1/tasks/${waiter}/stage-wait`, {
        conditions: [{ targetTaskId: target, eventType }],
      })).status).toBe(200);
      session.agents.push(sampleAgent({
        id: `ext-wake-${eventType}`,
        cwd: "/work/app",
        workspaceId: null,
        status: "idle",
      }));
      expect((await agentReq(desk, admin, "POST", `/api/agent/v1/tasks/${target}/attach-session`, {
        agentId: `ext-wake-${eventType}`,
        mode: "deliver",
        summary: "wake target",
      })).status).toBe(201);
      await desk.bridge.drain();
      await vi.waitFor(async () => {
        await desk.bridge.drain();
        const woken = await taskOf(desk, auth, waiter);
        expect(woken.workflowState, `wake ${eventType}`).toBe("running");
        expect(woken.stageWait, `wake ${eventType}`).toBeNull();
      });
      expect(desk.store.outboundWebhooks.getInboxState(waiter), `wake ${eventType} ledger`).toBeNull();
    }
  });

  it("surfaces legacy persisted done+task.closed active waits in inbox after restart without waking them", async () => {
    const dataDir = makeDir();
    const now = "2026-12-23T08:00:00.000Z";
    const pass = ["legacy", "pass", "123456"].join("-");
    const first = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0", DESK_PASSPHRASE: pass });
    first.store.tasks.insertTask(buildTaskRow({
      id: "tsk_legacy_done",
      project_id: DEFAULT_PROJECT_ID,
      title: "LegacyDone",
      status: "done",
      workflow_state: "completed",
      owner_name: "",
      reviewer_name: "",
      created_at: now,
      updated_at: now,
    }));
    first.store.tasks.insertTask(buildTaskRow({
      id: "tsk_legacy_waiter",
      project_id: DEFAULT_PROJECT_ID,
      title: "LegacyWaiter",
      status: "in_progress",
      workflow_state: "waiting_dependencies",
      current_stage_id: "tstg_legacy",
      owner_name: "",
      reviewer_name: "",
      created_at: now,
      updated_at: now,
    }));
    first.store.db.prepare(
      `INSERT INTO task_stages(
        id, task_id, source_stage_id, position, name, kind, prompt_template, auto_advance,
        provider, mode_id, thinking_option_id, model_candidates_json, timeout_seconds, timeout_escalation,
        connection_id, cwd, status, created_at, updated_at
      ) VALUES ('tstg_legacy', 'tsk_legacy_waiter', NULL, 0, 'Wait', 'agent', 'Work', 1,
        'omp/test', NULL, NULL, '[]', NULL, 'inbox', NULL, NULL, 'active', ?, ?)`,
    ).run(now, now);
    first.store.db.prepare(
      `INSERT INTO stage_runs(
        id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at
      ) VALUES ('run_legacy', 'tsk_legacy_waiter', 'tstg_legacy', 1, 'agent', 'canceled', ?, ?)`,
    ).run(now, now);
    first.store.db.prepare(
      `INSERT INTO stage_waits(id, task_id, task_stage_id, stage_run_id, status, reason, created_after_seq, created_at, updated_at)
       VALUES ('wait_legacy', 'tsk_legacy_waiter', 'tstg_legacy', 'run_legacy', 'active', 'Legacy wait', 0, ?, ?)`,
    ).run(now, now);
    first.store.db.prepare(
      `INSERT INTO stage_wait_conditions(id, wait_id, target_task_id, target_title, target_stage_id, event_type)
       VALUES ('wcond_legacy', 'wait_legacy', 'tsk_legacy_done', 'LegacyDone', NULL, 'task.closed')`,
    ).run();
    await first.close();

    const restarted = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0", DESK_PASSPHRASE: pass });
    try {
      await restarted.engine.reconcileAfterConnect();
      const sessionId = "ses_legacy_test";
      const csrf = "csrf_legacy_test";
      restarted.store.auth.insertSession({
        id: sessionId,
        csrf,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
      const auth = { cookie: `folio_session=${sessionId}`, csrf };
      const view = await taskOf(restarted, auth, "tsk_legacy_waiter");
      expect(view.workflowState).toBe("waiting_dependencies");
      expect(view.stageWait?.blocked).toBe(true);
      expect(view.stageWait?.conditions[0]?.blockedReason).toBe("target_done");
      const inbox = await (await json(restarted, auth, "GET", "/api/inbox")).json() as { items: Array<{ taskId: string; reason: string; detail: string }> };
      const item = inbox.items.find((entry) => entry.taskId === "tsk_legacy_waiter");
      expect(item?.reason).toBe("stage_wait_blocked");
      expect(item?.detail).toContain("已完成");
    } finally {
      await restarted.close();
    }
  });

  it("distinguishes target_closed, target_deleted, stage_missing, and mixed blocked details with deduped cycle_key", async () => {
    const dataDir = makeDir();
    const now = "2026-12-23T09:00:00.000Z";
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    try {
      desk.store.tasks.insertTask(buildTaskRow({
        id: "tsk_mix_done",
        project_id: DEFAULT_PROJECT_ID,
        title: "MixDone",
        status: "done",
        workflow_state: "completed",
        owner_name: "",
        reviewer_name: "",
        created_at: now,
        updated_at: now,
      }));
      desk.store.tasks.insertTask(buildTaskRow({
        id: "tsk_mix_closed",
        project_id: DEFAULT_PROJECT_ID,
        title: "MixClosed",
        status: "closed",
        workflow_state: "closed",
        owner_name: "",
        reviewer_name: "",
        created_at: now,
        updated_at: now,
      }));
      desk.store.tasks.insertTask(buildTaskRow({
        id: "tsk_mix_stage_target",
        project_id: DEFAULT_PROJECT_ID,
        title: "MixStage",
        status: "in_progress",
        owner_name: "",
        reviewer_name: "",
        created_at: now,
        updated_at: now,
      }));
      desk.store.tasks.insertTask(buildTaskRow({
        id: "tsk_mix_waiter",
        project_id: DEFAULT_PROJECT_ID,
        title: "MixWaiter",
        status: "in_progress",
        workflow_state: "waiting_dependencies",
        current_stage_id: "tstg_mix",
        owner_name: "",
        reviewer_name: "",
        created_at: now,
        updated_at: now,
      }));
      desk.store.db.prepare(
        `INSERT INTO task_stages(
          id, task_id, source_stage_id, position, name, kind, prompt_template, auto_advance,
          provider, mode_id, thinking_option_id, model_candidates_json, timeout_seconds, timeout_escalation,
          connection_id, cwd, status, created_at, updated_at
        ) VALUES ('tstg_mix', 'tsk_mix_waiter', NULL, 0, 'Wait', 'agent', 'Work', 1,
          'omp/test', NULL, NULL, '[]', NULL, 'inbox', NULL, NULL, 'active', ?, ?)`,
      ).run(now, now);
      desk.store.db.prepare(
        `INSERT INTO stage_runs(
          id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at
        ) VALUES ('run_mix', 'tsk_mix_waiter', 'tstg_mix', 1, 'agent', 'canceled', ?, ?)`,
      ).run(now, now);
      desk.store.db.prepare(
        `INSERT INTO stage_waits(id, task_id, task_stage_id, stage_run_id, status, reason, created_after_seq, created_at, updated_at)
         VALUES ('wait_mix', 'tsk_mix_waiter', 'tstg_mix', 'run_mix', 'active', 'Mix', 0, ?, ?)`,
      ).run(now, now);
      const insertCond = desk.store.db.prepare(
        `INSERT INTO stage_wait_conditions(id, wait_id, target_task_id, target_title, target_stage_id, event_type)
         VALUES (?, 'wait_mix', ?, ?, ?, ?)`,
      );
      insertCond.run("wc_1", "tsk_mix_done", "MixDone", null, "task.closed");
      insertCond.run("wc_2", "tsk_mix_closed", "MixClosed", null, "task.done");
      insertCond.run("wc_3", "tsk_mix_closed", "MixClosed", null, "stage.rejected");
      insertCond.run("wc_4", "tsk_mix_stage_target", "MixStage", "tstg_gone", "stage.delivered");

      await desk.engine.reconcileAfterConnect();
      const state = desk.store.outboundWebhooks.getInboxState("tsk_mix_waiter");
      expect(state?.reason).toBe("stage_wait_blocked");
      expect(state?.cycle_key).toBe("stage_wait_blocked|wait_mix|tsk_mix_closed,tsk_mix_done,tsk_mix_stage_target");

      const sessionId = "ses_mix";
      const csrf = "csrf_mix";
      desk.store.auth.insertSession({
        id: sessionId,
        csrf,
        created_at: now,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      });
      const zh = await (await desk.app.request("http://localhost/api/inbox", {
        headers: { cookie: `folio_session=${sessionId}`, "x-folio-language": "zh-CN" },
      })).json() as { items: Array<{ taskId: string; detail: string }> };
      const zhDetail = zh.items.find((i) => i.taskId === "tsk_mix_waiter")?.detail ?? "";
      expect(zhDetail).toContain("「MixDone」 已完成");
      expect(zhDetail).toContain("「MixClosed」 已关闭");
      expect(zhDetail).toContain("「MixStage」 的目标阶段已移除或不存在");
      const en = await (await desk.app.request("http://localhost/api/inbox", {
        headers: { cookie: `folio_session=${sessionId}`, "x-folio-language": "en" },
      })).json() as { items: Array<{ taskId: string; detail: string }> };
      const enDetail = en.items.find((i) => i.taskId === "tsk_mix_waiter")?.detail ?? "";
      expect(enDetail).toContain("“MixDone” already completed");
      expect(enDetail).toContain("“MixClosed” was closed");
      expect(enDetail).toContain("the target stage for “MixStage” was removed or is gone");
    } finally {
      await desk.close();
    }
  });
});
