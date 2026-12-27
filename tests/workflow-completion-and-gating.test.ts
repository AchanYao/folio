import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { onFolioEvent } from "../server/events/bus.js";
import { type OpenedFolio, openFolio } from "../server/open.js";
import { activeRunningTaskCount, fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";
import { ingestExternalEvent } from "../server/domain/events.js";

describe("workflow completion and gating", () => {
  describe("finished workflow writes and a pending permission slot", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

      it("keeps one completion gate and refuses compat writes over a finished workflow", async () => {
        const session = new FakeSession();
        session.holdWaits = true;
        const desk = await boot(session);
        const auth = await login(desk.app, desk.passphrase);
        const connectionId = await connect(desk, auth);
        const project = await makeProject(desk, auth, "终审", connectionId, 0);
        const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
        const blockedId = await makeTask(desk, auth, project, "有阻塞", templateId);
        expect((await json(desk, auth, "POST", `/api/tasks/${blockedId}/start`, {})).status).toBe(200);
        const dispatch = await json(desk, auth, "POST", `/api/tasks/${blockedId}/dispatch`, {
          connectionId,
          agentId: "agent_missing",
          idempotencyKey: "workflow-dispatch-1",
        });
        expect(dispatch.status).toBe(409);
        expect((await dispatch.json()).error.message).toContain("不支持手工旧派发");

        const doneId = await makeTask(desk, auth, project, "验收两次", templateId);
        expect((await json(desk, auth, "POST", `/api/tasks/${doneId}/start`, {})).status).toBe(200);
        const events: string[] = [];
        const stop = onFolioEvent((event) => {
          if (event.taskId === doneId && event.type === "workflow.completed") events.push(event.type);
        });
        try {
          const seenRun = desk.store.tasks.getTask(doneId)?.current_run_id;
          expect((await json(desk, auth, "POST", `/api/tasks/${doneId}/accept`, { expectedRunId: seenRun })).status).toBe(200);
          const again = await json(desk, auth, "POST", `/api/tasks/${doneId}/accept`, { expectedRunId: seenRun });
          expect(again.status).toBe(409);
          expect((await again.json()).error.code).toBe("already_done");
          expect(events).toEqual(["workflow.completed"]);
          expect(desk.store.collaboration.listActivity(doneId).filter((row) => row.kind === "accepted")).toHaveLength(1);

          const patched = await json(desk, auth, "PATCH", `/api/tasks/${doneId}`, { status: "in_progress" });
          expect(patched.status).toBe(409);
          expect((await load(desk, auth, doneId)).task.status).toBe("done");
          const token = await json(desk, auth, "POST", "/api/tokens", { name: "看板" });
          const secret = ((await token.json()) as { secret: string }).secret;
          const adminPatch = await desk.app.request(`http://localhost/api/agent/v1/tasks/${doneId}`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify({ status: "backlog" }),
          });
          expect(adminPatch.status).toBe(409);
          expect((await load(desk, auth, doneId)).task.workflowState).toBe("completed");

        } finally {
          stop();
        }
    });
    it("keeps the concurrency slot while a Paseo permission is pending", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "槽位", connectionId, 1);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const first = await makeTask(desk, auth, project, "甲", templateId);
      const second = await makeTask(desk, auth, project, "乙", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
      expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
      const agent = session.agents[0];
      if (!agent) throw new Error("missing agent");
      agent.pendingPermissions = [{ id: "perm_1", name: "shell", kind: "exec", title: "跑命令", description: null }];
      agent.status = "running";
      agent.updatedAt = "2026-11-23T00:00:01.000Z";
      session.emitAgents();
      await until(async () => (await load(desk, auth, first)).task.workflowState === "blocked");
      expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
      expect(activeRunningTaskCount(desk.store, project)).toBe(1);
      agent.pendingPermissions = [];
      agent.status = "running";
      agent.updatedAt = "2026-11-23T00:00:02.000Z";
      session.emitAgents();
      await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
      expect(activeRunningTaskCount(desk.store, project)).toBe(1);
      expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
      const run = (await load(desk, auth, first)).runs[0]!;
      await desk.engine.deliverStage(first, run.id, { kind: "agent", name: "开发 #1", stageRunId: run.id }, { summary: "做完" });
      await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
      expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    });

    async function boot(session: FakeSession, now?: () => Date): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
      expect(created.status).toBe(201);
      const body = (await created.json()) as { connection: { id: string } };
      expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
      return body.connection.id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        defaultConnectionId: connectionId,
        defaultCwd: "/work/app"
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        description: "说明",
        acceptanceCriteria: "人能验收",
        templateId,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
      const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        task: { status: string; workflowState: string };
        stages: Array<{ id: string; status: string }>;
        runs: Array<{ id: string; status: string; kind?: string; candidateIndex: number }>;
      }>;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
    }

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  });

  describe("body races, inbound blocks, and concurrent delivery", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("keeps a completed workflow done when a title PATCH was already reading its body", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "终审竞态", null, 0);
      const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
      const taskId = await makeTask(desk, auth, project, "旧标题", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const gate = heldBody(JSON.stringify({ title: "只改标题" }));
      const pending = desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth, streamInit("PATCH", gate.stream)));
      await gate.pulled;
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id })).status).toBe(200);
      gate.release();
      const patched = await pending;
      expect(patched.status).toBe(200);
      const row = desk.store.tasks.getTask(taskId);
      expect(row?.status).toBe("done");
      expect(row?.workflow_state).toBe("completed");
      expect(row?.title).toBe("只改标题");
    });
    it("does not let client progress overwrite an accept that landed while the body was reading", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const minted = await json(desk, auth, "POST", "/api/tokens", { name: "旧工人" });
      expect(minted.status).toBe(201);
      const secret = ((await minted.json()) as { secret: string }).secret;
      const project = await makeProject(desk, auth, "旧身份", null, 0);
      const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
      const taskId = await makeTask(desk, auth, project, "会被验收", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const progressGate = heldBody(JSON.stringify({ note: "还在写进度" }));
      const pendingProgress = desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/progress`, {
        ...streamInit("POST", progressGate.stream),
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      });
      await progressGate.pulled;
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id })).status).toBe(200);
      progressGate.release();
      expect((await pendingProgress).status).toBe(409);
      expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");
    });
    it.each([false, true])("parks at a stage boundary on an inbound block (legacy Done status: %s)", async (legacyDone) => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "依赖", null, 0);
      const upstream = await makeTask(desk, auth, project, "上游还在 backlog", null);
      const templateId = await makeTemplate(desk, auth, [
        stage("第一段", "human_only", 0, []),
        stage("第二段", "human_only", 1, []),
      ]);
      const taskId = await makeTask(desk, auth, project, "下游", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const before = desk.store.tasks.getTask(taskId);
      const first = before?.current_stage_id ?? "";
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
        targetTaskId: taskId,
        relation: "blocks",
      })).status).toBe(201);
      // Older rows can still report Done while an unfinished stage is active.
      if (legacyDone) desk.store.tasks.updateTask(taskId, { status: "done", updated_at: before!.updated_at });
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first}/approve`, {
        summary: "第一段过了",
        expectedRunId: before?.current_run_id,
      })).status).toBe(200);
      const parked = desk.store.tasks.getTask(taskId);
      const second = desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 1);
      expect(parked).toMatchObject({ workflow_state: "waiting_dependencies", status: legacyDone ? "backlog" : "in_progress", current_run_id: null });
      expect(parked?.current_stage_id).toBe(second?.id);
      expect(desk.store.runs.listStageRuns(taskId).some((run) => run.task_stage_id === second?.id && run.status === "waiting_human")).toBe(false);
      expect(desk.store.tasks.getTask(upstream)?.status).toBe("backlog");
      expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
      await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "waiting_human");
      const unlocked = desk.store.tasks.getTask(taskId);
      expect(unlocked?.current_stage_id).toBe(second?.id);
      expect(desk.store.runs.getStageRun(unlocked?.current_run_id ?? "")?.status).toBe("waiting_human");
    });
    it.each([false, true])("moves a queued slot claim to waiting_dependencies when an inbound block appears (legacy Done status: %s)", async (legacyDone) => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "槽位依赖", connectionId, 1);
      const holderTemplate = await makeTemplate(desk, auth, [stage("占槽", "agent", 0, ["omp/viate/grok-4.7"])]);
      const queuedTemplate = await makeTemplate(desk, auth, [
        stage("人工", "human_only", 0, []),
        stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const holder = await makeTask(desk, auth, project, "占槽", holderTemplate);
      const queued = await makeTask(desk, auth, project, "排队", queuedTemplate);
      const upstream = await makeTask(desk, auth, project, "迟到的上游", null);
      expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
      const before = desk.store.tasks.getTask(queued)!;
      const human = before.current_stage_id ?? "";
      if (legacyDone) desk.store.tasks.updateTask(queued, { status: "done", updated_at: before.updated_at });
      expect((await json(desk, auth, "POST", `/api/tasks/${queued}/stages/${human}/approve`, {
        summary: "进人审后的代理阶段",
        expectedRunId: desk.store.tasks.getTask(queued)?.current_run_id,
      })).status).toBe(200);
      expect(desk.store.tasks.getTask(queued)).toMatchObject({ workflow_state: "waiting_slot", status: legacyDone ? "backlog" : "in_progress" });
      expect(desk.store.runs.listStageRuns(queued).some((run) => run.status === "starting")).toBe(true);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
        targetTaskId: queued,
        relation: "blocks",
      })).status).toBe(201);
      const running = desk.store.runs.listStageRuns(holder)[0];
      await desk.engine.deliverStage(holder, running?.id ?? "", { kind: "agent", name: "占槽 #1", stageRunId: running?.id }, { summary: "让出槽" });
      await desk.bridge.drain();
      expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_dependencies");
      expect(desk.store.runs.listStageRuns(queued).some((run) => run.status === "starting" || run.status === "running")).toBe(false);
    });
    it("rejects direct start of an idle legacy Done task without changing the terminal record", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "Legacy completion", null, 1);
      const template = await makeTemplate(desk, auth, [stage("验收", "human_only", 0, [])]);
      const id = await makeTask(desk, auth, project, "旧完成边界", template);
      desk.store.tasks.updateTask(id, { status: "done", updated_at: desk.store.tasks.getTask(id)!.updated_at });
      const before = desk.store.tasks.getTask(id);
      expect(before).toMatchObject({ status: "done", workflow_state: "idle", current_run_id: null });

      const response = await json(desk, auth, "POST", `/api/tasks/${id}/start`, {});

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "already_done" } });
      expect(desk.store.tasks.getTask(id)).toEqual(before);
      expect(desk.store.runs.listStageRuns(id)).toEqual([]);
    });
    it("queues a legacy Done task after its dependency clears, then starts it once in FIFO order", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "FIFO", await connect(desk, auth, null), 1);
      const template = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const holder = await makeTask(desk, auth, project, "占槽", template);
      const upstream = await makeTask(desk, auth, project, "等待的上游", null);
      const legacy = await makeTask(desk, auth, project, "旧完成边界", template);
      const next = await makeTask(desk, auth, project, "稍后排入", template);
      // Make FIFO independent of the test clock's timestamp resolution.
      desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", legacy);
      const actor = { kind: "human", name: "Owner" } as const;
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
        targetTaskId: legacy, relation: "blocks",
      })).status).toBe(201);
      for (const id of [holder, legacy, next]) await desk.engine.startWorkflow(id, actor);
      expect(desk.store.tasks.getTask(legacy)).toMatchObject({ status: "backlog", workflow_state: "waiting_dependencies", current_run_id: null });
      expect(desk.store.runs.listStageRuns(legacy)).toEqual([]);
      // Older rows can be marked Done even though a workflow is already waiting.
      desk.store.tasks.updateTask(legacy, { status: "done", updated_at: desk.store.tasks.getTask(legacy)!.updated_at });
      expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
      await until(() => desk.store.tasks.getTask(legacy)?.workflow_state === "waiting_slot");
      expect(desk.store.tasks.getTask(legacy)).toMatchObject({ status: "backlog", workflow_state: "waiting_slot", current_run_id: null });
      expect(desk.store.runs.listStageRuns(legacy)).toEqual([]);
      expect(desk.store.tasks.getTask(next)).toMatchObject({ status: "backlog", workflow_state: "waiting_slot" });
      expect(session.creates).toHaveLength(1);

      const release = async (id: string) => {
        const runId = desk.store.tasks.getTask(id)!.current_run_id!;
        await desk.engine.deliverStage(id, runId, { kind: "agent", name: "开发", stageRunId: runId }, { summary: "让出槽" });
        await desk.bridge.drain();
      };
      await release(holder);
      expect(desk.store.tasks.getTask(next)).toMatchObject({ status: "in_progress", workflow_state: "running" });
      expect(desk.store.tasks.getTask(legacy)?.workflow_state).toBe("waiting_slot");
      await release(next);
      expect(desk.store.tasks.getTask(legacy)).toMatchObject({ status: "in_progress", workflow_state: "running" });
      await release(legacy);
      expect(desk.store.runs.listStageRuns(legacy)).toMatchObject([{ attempt: 1, status: "delivered" }]);
      expect(session.creates).toHaveLength(3);
    });
    it("merges two deliveries from two WAL connections onto one task", async () => {
      const desk = await boot(new FakeSession());
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "双连接", null, 0);
      const second = new FolioStore(path.join(desk.root, "desk", "desk.sqlite"));
      desk.store.db.pragma("busy_timeout = 30");
      second.db.pragma("busy_timeout = 30");
      const plan = {
        sourceId: null,
        sourceType: "jira",
        externalKey: "KEY",
        deliveryId: "first",
        eventType: "issue.opened",
        title: "同一张外部单",
        body: "",
        externalUrl: "",
        author: "",
        labels: [] as string[],
        priority: null,
        projectId: project,
        templateId: null,
        autoStart: false,
        payload: {},
      };
      const lookup = desk.store.tasks.findTaskByExternalIdentity.bind(desk.store.tasks);
      let race: Promise<unknown> | undefined;
      desk.store.tasks.findTaskByExternalIdentity = (...args: Parameters<FolioStore["tasks"]["findTaskByExternalIdentity"]>) => {
        const found = lookup(...args);
        race ??= ingestExternalEvent(second, desk.engine, { ...plan, deliveryId: "second" });
        return found;
      };
      try {
        const [first, winner] = await Promise.allSettled([
          ingestExternalEvent(desk.store, desk.engine, plan),
          Promise.resolve().then(() => {
            if (!race) throw new Error("second ingest was not started");
            return race;
          }),
        ]);
        expect(first.status).toBe("fulfilled");
        expect(winner.status).toBe("fulfilled");
        if (first.status === "fulfilled") expect(first.value.status).toBe("processed");
        if (winner.status === "fulfilled") {
          const value = winner.value;
          if (!value || typeof value !== "object" || !("status" in value)) throw new Error("missing ingest status");
          expect(value.status).toBe("processed");
        }
        expect(desk.store.events.listExternalEvents({ limit: 10 })).toHaveLength(2);
        expect(desk.store.tasks.listTasks({ projectId: project })).toHaveLength(1);
      } finally {
        second.close();
      }
    });

    function heldBody(payload: string): { stream: ReadableStream<Uint8Array>; pulled: Promise<void>; release: () => void } {
      let release = () => {};
      let markPulled = () => {};
      const pulled = new Promise<void>((resolve) => {
        markPulled = resolve;
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          release = () => {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          };
        },
        pull() {
          markPulled();
        },
      }, { highWaterMark: 0 });
      return { stream, pulled, release: () => release() };
    }

    function streamInit(method: string, body: ReadableStream<Uint8Array>): RequestInit {
      return { method, body, duplex: "half" } as RequestInit;
    }

    async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2final-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, password: string | null): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", {
        name: "本机",
        url: "ws://127.0.0.1:6767/ws",
        ...(password ? { password } : {}),
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { connection: { id: string } }).connection.id;
      expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
      return id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {})
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        ...(templateId ? { templateId } : {}),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      })));
    }

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  });

  describe("acceptance gate, autoAdvance, and slot drain", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

      it("accepts only through the engine and keeps admin final-done on human_only", async () => {
        const session = new FakeSession();
        session.holdWaits = true;
        const desk = await boot(session);
        const auth = await login(desk.app, desk.passphrase);
        const connectionId = await connect(desk, auth);
        const project = await makeProject(desk, auth, "验收", connectionId, 0);
        const templateId = await makeTemplate(desk, auth, [
          stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
          stage("人工验收", "human_only", 1, []),
        ]);
        const taskId = await makeTask(desk, auth, project, "要走阶段", templateId);
        expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
        const early = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id });
        expect(early.status).toBe(409);
        expect((await load(desk, auth, taskId)).task.status).not.toBe("done");
        const patched = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" });
        expect(patched.status).toBe(409);

        let detail = await load(desk, auth, taskId);
        await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "开发完" });
        detail = await load(desk, auth, taskId);
        expect(detail.task.workflowState).toBe("waiting_human");
        const events: string[] = [];
        const stop = onFolioEvent((event) => {
          if (event.taskId === taskId) events.push(event.type);
        });
        try {
          const accepted = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id });
          expect(accepted.status).toBe(200);
          detail = await load(desk, auth, taskId);
          expect(detail.task.status).toBe("done");
          expect(detail.task.workflowState).toBe("completed");
          expect(events).toContain("workflow.completed");
          const live = desk.store.db.prepare("SELECT COUNT(*) AS n FROM run_tokens WHERE task_id = ? AND revoked_at IS NULL").get(taskId) as { n: number };
          expect(live.n).toBe(0);

          const agentTemplate = await makeTemplate(desk, auth, [stage("只交给代理", "agent", 0, ["omp/viate/grok-4.7"])]);
          const agentTask = await makeTask(desk, auth, project, "代理末段", agentTemplate);
          const token = await json(desk, auth, "POST", "/api/tokens", { name: "代管" });
          const secret = ((await token.json()) as { secret: string }).secret;
          expect((await json(desk, auth, "POST", `/api/tasks/${agentTask}/start`, {})).status).toBe(200);
          const agentDetail = await load(desk, auth, agentTask);
          const adminDeliver = await desk.app.request(`http://localhost/api/agent/v1/tasks/${agentTask}/deliver`, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify({ stageRunId: agentDetail.runs[0]!.id, summary: "代理交了" }),
          });
          expect(adminDeliver.status).toBe(200);
          const afterAdmin = await load(desk, auth, agentTask);
          expect(afterAdmin.task.status).toBe("done");
          expect(afterAdmin.task.workflowState).toBe("completed");

          const humanTemplate = await makeTemplate(desk, auth, [stage("人工末段", "human_only", 0, [])]);
          const humanTask = await makeTask(desk, auth, project, "人工末段", humanTemplate);
          expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
          const humanDetail = await load(desk, auth, humanTask);
          const adminApprove = await desk.app.request(`http://localhost/api/agent/v1/tasks/${humanTask}/stages/${humanDetail.stages[0]!.id}/approve`, {
            method: "POST",
            headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
            body: JSON.stringify({ summary: "代过人工", expectedRunId: desk.store.tasks.getTask(humanTask)?.current_run_id }),
          });
          expect(adminApprove.status).toBe(200);
          expect((await load(desk, auth, humanTask)).task.status).toBe("done");

        } finally {
          stop();
        }
    });
    it("clears done when a rejected upstream has to wait, so a new downstream stays blocked", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "打回", connectionId, 1);
      const templateId = await makeTemplate(desk, auth, [
        stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
        stage("人工验收", "human_only", 1, []),
      ]);
      const upstream = await makeTask(desk, auth, project, "上游", templateId);
      const holder = await makeTask(desk, auth, project, "占槽", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
      let detail = await load(desk, auth, upstream);
      await desk.engine.deliverStage(upstream, detail.runs[0]!.id, { kind: "agent", name: "开发", stageRunId: detail.runs[0]!.id }, { summary: "完" });
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, { expectedRunId: desk.store.tasks.getTask(upstream)?.current_run_id })).status).toBe(200);
      expect((await load(desk, auth, upstream)).task.status).toBe("done");
      expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
      detail = await load(desk, auth, upstream);
      const rejected = await json(desk, auth, "POST", `/api/tasks/${upstream}/stages/${detail.stages[1]!.id}/reject`, {
        targetStageId: detail.stages[0]!.id,
        reason: "重做",
        expectedRunId: desk.store.tasks.getTask(upstream)?.current_run_id,
      });
      expect(rejected.status).toBe(200);
      const after = await load(desk, auth, upstream);
      expect(after.task.status).not.toBe("done");
      expect(after.task.workflowState).toBe("waiting_slot");
      const downstream = await makeTask(desk, auth, project, "下游", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
        targetTaskId: downstream,
        relation: "blocks",
      })).status).toBe(201);
      expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
      expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    });
    it("advances a delivered autoAdvance=false stage on approve and rejects delay autoAdvance false", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "推进", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [
        { ...stage("开发", "agent", 0, ["omp/viate/grok-4.7"]), autoAdvance: false },
        stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const taskId = await makeTask(desk, auth, project, "等推进", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      let detail = await load(desk, auth, taskId);
      await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "先停" });
      detail = await load(desk, auth, taskId);
      expect(detail.task.workflowState).toBe("waiting_human");
      expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "pending"]);
      const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/approve`, {
        expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
      });
      expect(approved.status).toBe(200);
      detail = await load(desk, auth, taskId);
      expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "active"]);
      expect(detail.task.workflowState).toBe("running");
      const again = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/approve`, {
        expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
      });
      expect(again.status).toBe(200);
      expect((await load(desk, auth, taskId)).runs.filter((run) => run.status === "running" || run.status === "starting")).toHaveLength(1);
      const badDelay = await json(desk, auth, "POST", "/api/templates", {
        name: "坏定时",
        stages: [{ name: "等", kind: "delay", position: 0, delaySeconds: 60, autoAdvance: false }],
      });
      expect(badDelay.status).toBe(400);
    });
    it("drains waiting slots in created_at order and releases the slot when an agent parks idle", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "队列", connectionId, 1);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const first = await makeTask(desk, auth, project, "先建", templateId);
      const second = await makeTask(desk, auth, project, "后建", templateId);
      const holder = await makeTask(desk, auth, project, "占着", templateId);
      desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", first);
      desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", second);
      expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "PATCH", `/api/tasks/${second}`, { description: "把后建的 updated_at 抬高" })).status).toBe(200);
      const held = (await load(desk, auth, holder)).runs[0]!;
      await desk.engine.deliverStage(holder, held.id, { kind: "agent", name: "占着 #1", stageRunId: held.id }, { summary: "让位" });
      await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
      expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");

      const humanSession = new FakeSession();
      humanSession.holdWaits = true;
      const humanDesk = await boot(humanSession);
      const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
      const humanConnection = await connect(humanDesk, humanAuth);
      const humanProject = await makeProject(humanDesk, humanAuth, "续跑", humanConnection, 1);
      const humanTemplate = await makeTemplate(humanDesk, humanAuth, [stage("澄清", "agent", 0, ["omp/viate/grok-4.7"])]);
      const humanTask = await makeTask(humanDesk, humanAuth, humanProject, "等人", humanTemplate);
      expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
      const queued = await makeTask(humanDesk, humanAuth, humanProject, "不该插队", humanTemplate);
      expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
      expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("waiting_slot");
      const agent = humanSession.agents[0];
      if (!agent) throw new Error("missing agent");
      agent.status = "idle";
      humanSession.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
      await until(async () => (await load(humanDesk, humanAuth, humanTask)).task.workflowState === "awaiting_delivery");
      expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("running");
      expect(humanSession.creates).toHaveLength(2);
      agent.status = "running";
      agent.updatedAt = "2026-11-23T00:00:00.000Z";
      humanSession.emitAgents();
      await until(async () => (await load(humanDesk, humanAuth, humanTask)).task.workflowState === "running");
      expect((await load(humanDesk, humanAuth, humanTask)).runs[0]?.status).toBe("running");
      expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("running");
    });

    async function boot(session: FakeSession, now?: () => Date): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2fix-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
      expect(created.status).toBe(201);
      const body = (await created.json()) as { connection: { id: string } };
      expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
      return body.connection.id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        defaultConnectionId: connectionId,
        defaultCwd: "/work/app"
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        description: "说明",
        acceptanceCriteria: "人能验收",
        templateId,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
      const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        task: { status: string; workflowState: string };
        stages: Array<{ id: string; status: string }>;
        runs: Array<{ id: string; status: string; kind?: string; candidateIndex: number; fallbackHistory: Array<{ mode: string }> }>;
      }>;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
    }

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      // Stage waits use the platform clock. Fake timers would skip them.
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  });

  describe("accept requires the current attempt", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("requires the current attempt when accepting a workflow task and leaves plain tasks alone", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "验收版本", null, 0);
      const templateId = await makeTemplate(desk, auth, [stage("人工", "human_only", 0, [])]);
      const taskId = await makeTask(desk, auth, project, "末段重开", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const before = desk.store.tasks.getTask(taskId);
      const stageUrl = `/api/tasks/${taskId}/stages/${before?.current_stage_id}`;
      expect((await json(desk, auth, "POST", `${stageUrl}/reject`, { reason: "重开", expectedRunId: before?.current_run_id })).status).toBe(200);
      const fresh = desk.store.tasks.getTask(taskId);
      expect(fresh?.current_run_id).toBeTruthy();
      expect(fresh?.current_run_id).not.toBe(before?.current_run_id);
      const missing = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, {});
      expect(missing.status).toBe(400);
      expect(await errorCode(missing)).toBe("expected_run_required");
      const stale = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: before?.current_run_id });
      expect(stale.status).toBe(409);
      expect(await errorCode(stale)).toBe("stale_run");
      expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: fresh?.current_run_id })).status).toBe(200);
      expect(desk.store.runs.getStageRun(fresh?.current_run_id ?? "")?.status).toBe("delivered");
      expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("completed");

      const plain = await makeTask(desk, auth, project, "无流程", null);
      expect((await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { status: "awaiting_review" })).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${plain}/accept`, {})).status).toBe(200);
      expect(desk.store.tasks.getTask(plain)?.status).toBe("done");
    });

    async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2signoff2-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {})
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[], isolate = false) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
        ...(isolate ? { isolateWorkspace: true } : {}),
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, ...(templateId ? { templateId } : {}) });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      })));
    }

    async function errorCode(response: Response): Promise<string | undefined> {
      const body: unknown = await response.json();
      if (!body || typeof body !== "object" || !("error" in body)) return undefined;
      const error = body.error;
      if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "string") return undefined;
      return error.code;
    }
  });
});
