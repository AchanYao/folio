import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { type OpenedFolio, openFolio } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import type { CreateAgentOptions } from "../server/paseo/official.js";
import { createAttachmentStorage, type AttachmentStorage } from "../server/storage/attachments.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { buildInbox } from "../server/domain/inbox.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

describe("workflow reject and tokens", () => {
  describe("rotated tokens, deleted tasks, and expectedRunId", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("rejects in-flight writes with a rotated token and revokes the current token when reject hits a new dependency", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-token-"));
      const dataDir = path.join(root, "desk");
      const storage = new GatedStorage(createAttachmentStorage({}, dataDir));
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, storage },
      );
      const passphrase = fixturePassphrase(desk.store);
      opened.push({ root, close: desk.close });
      const auth = await login(desk.app, passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "令牌", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
      const taskId = await makeTask(desk, auth, project, "轮换", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const held: Array<Promise<Response>> = [];
      const hold = (pathname: string, payload: unknown) => {
        const gate: { release?: () => void } = {};
        const init: RequestInit & { duplex: "half" } = {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: heldBody(JSON.stringify(payload), gate),
          duplex: "half",
        };
        const pending = Promise.resolve(desk.app.request(new Request(`http://localhost${pathname}`, init)));
        held.push(pending);
        return gate;
      };
      const comment = hold(`/api/agent/v1/tasks/${taskId}/comments`, { body: "旧评论" });
      const progress = hold(`/api/agent/v1/tasks/${taskId}/progress`, { note: "旧进度" });
      const artifact = hold(`/api/agent/v1/tasks/${taskId}/artifacts`, { label: "旧产物", href: "https://example.test/old" });
      const deliver = hold(`/api/agent/v1/tasks/${taskId}/deliver`, { summary: "旧交付" });
      let releasePut = () => {};
      storage.gate = new Promise<void>((resolve) => {
        releasePut = resolve;
      });
      const rotating = new FormData();
      rotating.set("file", new File([new TextEncoder().encode("旧附件")], "note.txt", { type: "text/plain" }));
      const attachment = desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: rotating,
      });
      await until(() => storage.puts >= 1);
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "半截" });
      await until(() => session.creates.length === 2);
      const revoked = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(token)) as { revoked_at: string | null };
      expect(revoked.revoked_at).toBeTruthy();
      comment.release?.();
      progress.release?.();
      artifact.release?.();
      deliver.release?.();
      releasePut();
      const responses = await Promise.all([...held, attachment]);
      for (const response of responses) expect(response.status).toBe(401);
      expect(desk.store.collaboration.listComments(taskId)).toHaveLength(0);
      expect(desk.store.collaboration.listArtifacts(taskId)).toHaveLength(0);
      expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(0);
      expect(storage.deleted.length).toBeGreaterThan(0);
      expect((await load(desk, auth, taskId)).runs[0]?.status).not.toBe("delivered");

      const upstream = await makeTask(desk, auth, project, "上游", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: upstream, relation: "blocks" })).status).toBe(201);
      // The link above blocks upstream on this task. Reopening needs a new unmet block pointing at this task.
      const blocker = await makeTask(desk, auth, project, "新上游", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${blocker}/links`, { targetTaskId: taskId, relation: "blocks" })).status).toBe(201);
      session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
      await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery" || (await load(desk, auth, taskId)).task.workflowState === "failed");
      const before = await load(desk, auth, taskId);
      const live = before.runs.find((run) => run.status === "running" || run.status === "awaiting_delivery" || run.status === "error");
      const liveToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${before.stages[0]!.id}/reject`, {
        reason: "打回后等前置", expectedRunId: live?.id,
      })).status).toBe(200);
      const after = await load(desk, auth, taskId);
      expect(after.task.workflowState).toBe("waiting_dependencies");
      expect(after.runs.find((run) => run.id === live?.id)?.status).toBe("rejected");
      const tokenRow = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(liveToken)) as { revoked_at: string | null };
      expect(tokenRow.revoked_at).toBeTruthy();
    });
    it("does not audit a deleted task, keeps a rejected stage, and resumes the next stage after restart", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      let releaseCreate = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "回执", connectionId, 0);
      const single = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const deletedId = await makeTask(desk, auth, project, "删掉", single);
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown) => {
        unhandled.push(error);
      };
      process.on("unhandledRejection", onUnhandled);
      const warns: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warns.push(args.map((item) => String(item)).join(" "));
      };
      try {
        const starting = json(desk, auth, "POST", `/api/tasks/${deletedId}/start`, {});
        await until(async () => (await load(desk, auth, deletedId)).runs.length === 1);
        expect((await json(desk, auth, "DELETE", `/api/tasks/${deletedId}`, {})).status).toBe(200);
        releaseCreate();
        const started = await starting;
        expect(await started.text()).not.toMatch(/FOREIGN KEY|SQLITE_CONSTRAINT/);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(unhandled).toEqual([]);
        expect(warns.some((line) => line.includes("已删除"))).toBe(true);
      } finally {
        console.warn = originalWarn;
        process.off("unhandledRejection", onUnhandled);
      }

      let releaseReject = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseReject = resolve;
      });
      const rejectedId = await makeTask(desk, auth, project, "打回", single);
      const rejectStart = json(desk, auth, "POST", `/api/tasks/${rejectedId}/start`, {});
      await until(async () => (await load(desk, auth, rejectedId)).runs.length === 1);
      const startingDetail = await load(desk, auth, rejectedId);
      const stageId = startingDetail.stages[0]!.id;
      const rejectBody = {
        reason: "重来",
        expectedRunId: startingDetail.runs[0]!.id,
      };
      const rejectPath = `/api/tasks/${rejectedId}/stages/${stageId}/reject`;
      const refused = await json(desk, auth, "POST", rejectPath, rejectBody);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "already_starting" } });
      expect((await load(desk, auth, rejectedId)).runs).toHaveLength(1);
      releaseReject();
      expect((await rejectStart).status).toBe(200);
      expect((await json(desk, auth, "POST", rejectPath, rejectBody)).status).toBe(200);
      await until(async () => (await load(desk, auth, rejectedId)).task.workflowState === "running");
      const rejected = await load(desk, auth, rejectedId);
      expect(rejected.runs[0]?.status).toBe("rejected");
      expect(rejected.runs[1]?.status).toBe("running");
      expect(desk.store.tasks.getTask(rejectedId)?.current_run_id).toBe(rejected.runs[1]?.id);

      const pair = await makeTemplate(desk, auth, [
        stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
        stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const taskId = await makeTask(desk, auth, project, "重启下一阶段", pair);
      session.createGate = null;
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      let releaseNext = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseNext = resolve;
      });
      const first = (await load(desk, auth, taskId)).runs[0]!;
      const delivering = desk.engine.deliverStage(taskId, first.id, { kind: "human", name: "人" }, { summary: "先交" });
      await until(async () => (await load(desk, auth, taskId)).runs.some((run) => run.kind === "agent" && run.status === "starting" && run.id !== first.id));
      await desk.engine.close();
      const session2 = new FakeSession();
      session2.holdWaits = true;
      const bridge2 = new PaseoBridge(desk.store, desk.secrets, () => session2);
      await bridge2.watch(connectionId);
      const engine2 = new WorkflowEngine(desk.store, bridge2, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine2.start();
        await until(() => buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "needs_check"));
        expect(session2.creates).toHaveLength(0);
        const pending = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
        await engine2.rejectStage(taskId, pending.task_stage_id, { kind: "human", name: "人" }, {
          reason: "确认远端未启动，打回第二阶段",
          expectedRunId: pending.id,
        });
        await until(() => session2.creates.length === 1);
        const detail = await load(desk, auth, taskId);
        const revived = detail.runs.find((run) => run.status === "running" || run.status === "starting");
        expect(detail.runs.find((run) => run.id === pending.id)?.status).toBe("rejected");
        expect(revived?.id).not.toBe(first.id);
        expect(session2.creates[0]?.options.idempotencyKey).toBe(`${revived?.id}:${session2.creates[0]?.options.labels?.["folio.spawn_nonce"]}`);
        expect(detail.task.workflowState).toBe("running");
      } finally {
        releaseNext();
        await delivering.catch(() => undefined);
        await engine2.close();
        await bridge2.shutdown();
      }
    });
    it("does not let one hung agent create block the next timer, and checks expectedRunId", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      let releaseCreate = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let clock = new Date("2026-06-01T00:00:00.000Z");
      const desk = await boot(session, () => clock);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "定时", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [
        delayStage("等待", 0, 60),
        stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const slowTemplate = await makeTemplate(desk, auth, [
        delayStage("久等", 0, 180),
        stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const left = await makeTask(desk, auth, project, "甲", templateId);
      const right = await makeTask(desk, auth, project, "乙", slowTemplate);
      expect((await json(desk, auth, "POST", `/api/tasks/${left}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${right}/start`, {})).status).toBe(200);
      clock = new Date("2026-06-01T00:01:05.000Z");
      const first = desk.engine.processDueTimers(clock);
      await until(async () => (await load(desk, auth, left)).runs.some((run) => run.kind === "agent"));
      await Promise.race([
        first,
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("timer sweep waited on createAgent")), 500)),
      ]);
      clock = new Date("2026-06-01T00:03:05.000Z");
      const second = desk.engine.processDueTimers(clock);
      await Promise.race([
        second,
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("second timer sweep waited on createAgent")), 500)),
      ]);
      expect((await load(desk, auth, right)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
      expect((await load(desk, auth, right)).runs.some((run) => run.kind === "agent")).toBe(true);
      releaseCreate();

      const versionSession = new FakeSession();
      versionSession.holdWaits = true;
      const versionDesk = await boot(versionSession);
      const versionAuth = await login(versionDesk.app, versionDesk.passphrase);
      const versionConnection = await connect(versionDesk, versionAuth);
      const versionProject = await makeProject(versionDesk, versionAuth, "版本", versionConnection, 0);
      const runTemplate = await makeTemplate(versionDesk, versionAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const runTask = await makeTask(versionDesk, versionAuth, versionProject, "版本", runTemplate);
      expect((await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/start`, {})).status).toBe(200);
      const firstRun = (await load(versionDesk, versionAuth, runTask)).runs[0]!.id;
      versionSession.releaseWait({ status: "error", error: "boom", lastMessage: null });
      await until(async () => (await load(versionDesk, versionAuth, runTask)).task.workflowState === "awaiting_delivery");
      expect((await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/stages/${versionDesk.store.runs.getStageRun(firstRun)!.task_stage_id}/reject`, {
        reason: "原尝试失败，重新交付", expectedRunId: firstRun,
      })).status).toBe(200);
      const current = versionDesk.store.tasks.getTask(runTask)?.current_run_id ?? "";
      expect(current).not.toBe(firstRun);
      const stale = await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/stages/${(await load(versionDesk, versionAuth, runTask)).stages[0]!.id}/reject`, {
        reason: "旧尝试",
        expectedRunId: firstRun,
      });
      expect(stale.status).toBe(409);
      expect(versionDesk.store.tasks.getTask(runTask)?.current_run_id).toBe(current);
    });

    class GatedStorage implements AttachmentStorage {
      readonly backend = "local" as const;
      puts = 0;
      deleted: string[] = [];
      gate: Promise<void> | null = null;

      constructor(private inner: AttachmentStorage) {}

      objectKey(taskId: string, attId: string): string {
        return this.inner.objectKey(taskId, attId);
      }

      async put(key: string, tempFilePath: string, size: number, mimeType: string) {
        this.puts += 1;
        if (this.gate) await this.gate;
        return this.inner.put(key, tempFilePath, size, mimeType);
      }

      get(key: string) {
        return this.inner.get(key);
      }

      async delete(key: string): Promise<void> {
        this.deleted.push(key);
        await this.inner.delete(key);
      }
    }

    function heldBody(payload: string, gate: { release?: () => void }): ReadableStream<Uint8Array> {
      return new ReadableStream({
        start(controller) {
          gate.release = () => {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          };
        },
      });
    }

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
        reuseStageAgent: false,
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

    function delayStage(name: string, position: number, delaySeconds: number) {
      return { name, kind: "delay", position, delaySeconds, autoAdvance: true };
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

  describe("reject stays in one transaction", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("rejects back into one transaction so a later transaction failure still leaves the target run", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "打回原子", null, 0);
      const templateId = await makeTemplate(desk, auth, [
        stage("第一段", "human_only", 0, []),
        stage("第二段", "human_only", 1, []),
      ]);
      const taskId = await makeTask(desk, auth, project, "打回", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const first = desk.store.workflow.listTaskStages(taskId)[0];
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first?.id}/approve`, {
        summary: "过",
        expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
      })).status).toBe(200);
      const current = desk.store.tasks.getTask(taskId);
      let calls = 0;
      let secondError: Error | null = null;
      let backgroundError: unknown = null;
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        if (args[0] === "[folio] background") backgroundError = args[1];
        else origError(...args);
      };
      const original = desk.store.transaction.bind(desk.store);
      desk.store.transaction = (<T>(fn: () => T): T => {
        calls += 1;
        if (calls > 1) {
          secondError = new Error("second transaction");
          throw secondError;
        }
        return original(fn);
      }) as typeof desk.store.transaction;
      try {
        await desk.engine.rejectStage(taskId, first?.id ?? "", { kind: "human", name: "负责人" }, {
          reason: "重来",
          expectedRunId: current?.current_run_id ?? undefined,
        });
        await desk.bridge.drain();
        expect(secondError).toMatchObject({ message: "second transaction" });
        expect(backgroundError).toBe("Error");
      } finally {
        desk.store.transaction = original;
        console.error = origError;
      }
      const saved = desk.store.tasks.getTask(taskId);
      const reopened = saved?.current_run_id ? desk.store.runs.getStageRun(saved.current_run_id) : null;
      expect(reopened?.status).toBe("waiting_human");
      expect(reopened?.task_stage_id).toBe(first?.id);
    });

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
        reuseStageAgent: false,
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
  });

  describe("same-stage revoke and stale stage timers", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("revokes the previous run on same-stage reject and refuses its token", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "重试", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "重试", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const detail = await load(desk, auth, taskId);
      session.releaseWait({ status: "idle", error: null, lastMessage: "停了" });
      await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
      const reason = "交付需要重做";
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/reject`, {
        reason, expectedRunId: detail.runs[0]!.id,
      })).status).toBe(200);
      const after = await load(desk, auth, taskId);
      expect(after.runs[0]?.status).toBe("rejected");
      expect(after.runs.filter((run) => run.status === "running" || run.status === "starting")).toHaveLength(1);
      const rows = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").all(hashToken(token)) as Array<{ revoked_at: string | null }>;
      expect(rows[0]?.revoked_at).toBeTruthy();
      const stale = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "旧令牌评论" }),
      });
      expect(stale.status).toBe(401);
      expect(desk.store.collaboration.listComments(taskId).map((comment) => comment.body)).toEqual([reason]);
      const current = after.runs.find((run) => run.status === "running" || run.status === "starting");
      expect(desk.store.tasks.getTask(taskId)?.current_run_id).toBe(current?.id);
      expect(detail.runs[0]!.id).not.toBe(current?.id);
    });
    it("rejects a stale stage id after a timer moves on, and does not block the next due timer on createAgent", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      let releaseCreate = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let clock = new Date("2026-06-01T00:00:00.000Z");
      const desk = await boot(session, () => clock);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "定时", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [
        delayStage("等待", 0),
        stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const left = await makeTask(desk, auth, project, "左", templateId);
      const right = await makeTask(desk, auth, project, "右", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${left}/start`, {})).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${right}/start`, {})).status).toBe(200);
      const delayId = (await load(desk, auth, left)).stages[0]!.id;
      clock = new Date("2026-06-01T00:02:00.000Z");
      const pending = desk.engine.processDueTimers(clock);
      await until(async () => {
        const a = await load(desk, auth, left);
        const b = await load(desk, auth, right);
        return a.runs.some((run) => run.kind === "agent") && b.runs.some((run) => run.kind === "agent");
      });
      expect((await load(desk, auth, left)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
      expect((await load(desk, auth, right)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
      const stale = await json(desk, auth, "POST", `/api/tasks/${left}/stages/${delayId}/reject`, {
        reason: "太晚",
        expectedRunId: desk.store.tasks.getTask(left)?.current_run_id,
      });
      expect(stale.status).toBe(409);
      releaseCreate();
      await pending;
      expect((await load(desk, auth, left)).task.workflowState).toBe("running");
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
        reuseStageAgent: false,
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

    function delayStage(name: string, position: number) {
      return { name, kind: "delay", position, delaySeconds: 60, autoAdvance: true };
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

  describe("reject targets, attempt checks, and in-flight create", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("points a rejected stage at the target and resumes there when the new block clears", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "打回指针", null, 0);
      const templateId = await makeTemplate(desk, auth, [
        stage("第一段", "human_only", 0, []),
        stage("第二段", "human_only", 1, []),
      ]);
      const taskId = await makeTask(desk, auth, project, "打回", templateId);
      const upstream = await makeTask(desk, auth, project, "上游", null);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const stage1 = desk.store.tasks.getTask(taskId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stage1?.current_stage_id}/approve`, {
        summary: "第一段过了",
        expectedRunId: stage1?.current_run_id,
      })).status).toBe(200);
      const stage2 = desk.store.tasks.getTask(taskId);
      expect(stage2?.current_stage_id).not.toBe(stage1?.current_stage_id);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
        targetTaskId: taskId,
        relation: "blocks",
      })).status).toBe(201);
      const reason = "回到第一段，依赖解除后继续。".repeat(52);
      const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stage2?.current_stage_id}/reject`, {
        reason,
        targetStageId: stage1?.current_stage_id,
        expectedRunId: stage2?.current_run_id,
      });
      expect(rejected.status).toBe(200);
      const parked = desk.store.tasks.getTask(taskId);
      expect(parked?.workflow_state).toBe("waiting_dependencies");
      expect(parked?.current_stage_id).toBe(stage1?.current_stage_id);
      expect(parked?.current_run_id).toBeNull();
      expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
      await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "waiting_human");
      const resumed = desk.store.tasks.getTask(taskId);
      expect(resumed?.current_stage_id).toBe(stage1?.current_stage_id);
      expect(desk.store.runs.getStageRun(resumed?.current_run_id ?? "")?.task_stage_id).toBe(stage1?.current_stage_id);
      expect(desk.store.runs.getStageRun(resumed?.current_run_id ?? "")?.status).toBe("waiting_human");
      const resumedRun = desk.store.runs.getStageRun(resumed!.current_run_id!)!;
      expect(JSON.parse(resumedRun.rejection_json ?? "null")).toMatchObject({ reason, sourceRunId: stage2?.current_run_id, sourceStageName: "第二段" });
      expect(resumed?.pending_stage_rejection_json).toBeNull();
    });
    it("requires the current attempt on approve and reject, including when there is no run", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "版本", null, 0);
      const templateId = await makeTemplate(desk, auth, [stage("人工", "human_only", 0, [])]);
      const taskId = await makeTask(desk, auth, project, "重开", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const old = desk.store.tasks.getTask(taskId);
      const url = `/api/tasks/${taskId}/stages/${old?.current_stage_id}`;
      expect((await json(desk, auth, "POST", `${url}/reject`, { reason: "重来", expectedRunId: old?.current_run_id })).status).toBe(200);
      const fresh = desk.store.tasks.getTask(taskId);
      expect(fresh?.current_run_id).toBeTruthy();
      expect(fresh?.current_run_id).not.toBe(old?.current_run_id);
      const stale = await json(desk, auth, "POST", `${url}/approve`, { summary: "旧审批", expectedRunId: old?.current_run_id });
      expect(stale.status).toBe(409);
      expect(await errorCode(stale)).toBe("stale_run");
      const omitted = await json(desk, auth, "POST", `${url}/approve`, { summary: "没带版本" });
      expect(omitted.status).toBe(400);
      expect(await errorCode(omitted)).toBe("expected_run_required");
      expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
      expect((await json(desk, auth, "POST", `${url}/approve`, { summary: "新审批", expectedRunId: fresh?.current_run_id })).status).toBe(200);
      expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");

      const parkedId = await makeTask(desk, auth, project, "没有运行", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${parkedId}/start`, {})).status).toBe(200);
      const parked = desk.store.tasks.getTask(parkedId);
      const parkedUrl = `/api/tasks/${parkedId}/stages/${parked?.current_stage_id}`;
      desk.store.tasks.updateTask(parkedId, { current_run_id: null, workflow_state: "waiting_dependencies", updated_at: new Date().toISOString() });
      const oldWhileEmpty = await json(desk, auth, "POST", `${parkedUrl}/reject`, { reason: "旧指针", expectedRunId: parked?.current_run_id });
      expect(oldWhileEmpty.status).toBe(409);
      expect(await errorCode(oldWhileEmpty)).toBe("stale_run");
      const empty = await json(desk, auth, "POST", `${parkedUrl}/reject`, { reason: "明确没有运行", expectedRunId: null });
      expect(empty.status).not.toBe(400);
      expect(await errorCode(empty)).not.toBe("stale_run");
    });
    it("rotates the run, nonce and token, and reuses the workspace when a human rejects after a directory miss", async () => {
      const hidden = await bootHiddenReplacement(true);
      const list = hidden.session.listAgents.bind(hidden.session);
      const originalToken = hidden.requests[0]?.env?.FOLIO_TOKEN ?? "";
      hidden.session.listAgents = async () => {
        const visible = await list();
        return visible.filter((agent) => agent.id !== hidden.hiddenId);
      };
      const engine = new WorkflowEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, {
        timerPollMs: 0,
        directoryRetryMs: 5,
        missingStartRetries: 3,
      });
      try {
        await engine.start();
        await until(() => buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.reason === "needs_check"));
        expect(hidden.requests).toHaveLength(1);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.status).toBe("starting");
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(originalToken))?.revoked_at ?? null).toBeNull();
        const current = hidden.desk.store.runs.getStageRun(hidden.runId)!;
        await engine.rejectStage(hidden.taskId, current.task_stage_id, { kind: "human", name: "验收人" }, {
          reason: "核实远端后打回重做",
          expectedRunId: current.id,
        });
        const replacement = hidden.desk.store.tasks.getTask(hidden.taskId)!.current_run_id!;
        expect(replacement).not.toBe(hidden.runId);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.status).toBe("rejected");
        await until(() => hidden.requests.length >= 2 && hidden.desk.store.runs.getStageRun(replacement)?.status === "running");
        const first = hidden.requests[0];
        const latest = hidden.requests[1];
        const nonce = latest?.labels?.["folio.spawn_nonce"] ?? "";
        expect(hidden.requests).toHaveLength(2);
        expect(latest?.idempotencyKey).toBe(`${replacement}:${nonce}`);
        expect(latest?.idempotencyKey).not.toBe(first?.idempotencyKey);
        expect(nonce).not.toBe(first?.labels?.["folio.spawn_nonce"]);
        expect(latest?.provider).toBe("omp/first");
        expect(first?.worktree).toBeUndefined();
        expect(latest?.worktree).toBeUndefined();
        expect(first?.workspaceId).toBe("workspace_1");
        expect(latest?.workspaceId).toBe("workspace_1");
        expect(hidden.desk.store.runs.getStageRun(replacement)?.paseo_agent_id).not.toBe(hidden.hiddenId);
        expect(hidden.desk.store.runs.getStageRun(replacement)?.candidate_index).toBe(0);
        expect(hidden.desk.store.runs.getStageRun(replacement)?.spawn_nonce).toBe(nonce);
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(originalToken))).toBeNull();
        expect(hidden.desk.store.auth.activeRunTokens(hidden.runId)).toHaveLength(0);
        expect(hidden.desk.store.auth.activeRunTokens(replacement)).toHaveLength(1);
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(latest?.env?.FOLIO_TOKEN ?? ""))?.revoked_at ?? null).toBeNull();
        const stale = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${originalToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "打回前的旧令牌" }),
        });
        expect(stale.status).toBe(401);
        const delivered = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${latest?.env?.FOLIO_TOKEN ?? ""}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "打回后的新尝试" }),
        });
        expect(delivered.status).toBe(200);
      } finally {
        hidden.releaseHidden();
        await engine.close();
      }
    });
    it("refuses a second reject while the fresh attempt's createAgent receipt is still pending", async () => {
      const hidden = await bootHiddenReplacement(false);
      const list = hidden.session.listAgents.bind(hidden.session);
      let reads = 0;
      hidden.session.listAgents = async (options) => {
        const visible = await list(options);
        // The hidden agent was omitted from the live directory; it is not an archived row.
        if (options?.includeArchived) return visible.filter((agent) => agent.id !== hidden.hiddenId);
        reads += 1;
        return reads <= 3 ? visible.filter((agent) => agent.id !== hidden.hiddenId) : visible;
      };
      const engine = new WorkflowEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, {
        timerPollMs: 0,
        directoryRetryMs: 5,
        missingStartRetries: 3,
      });
      let releaseFresh = () => {};
      const freshGate = new Promise<void>((resolve) => {
        releaseFresh = resolve;
      });
      try {
        await engine.start();
        await until(() => {
          const run = hidden.desk.store.runs.getStageRun(hidden.runId);
          return Boolean(run && run.status === "starting" && run.unreconciled_nonce != null && run.unreconciled_nonce === run.spawn_nonce);
        });
        expect(buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.reason === "needs_check")).toBe(true);
        hidden.session.listAgents = list;
        hidden.session.emitAgents();
        await until(() => hidden.desk.store.runs.getStageRun(hidden.runId)?.status === "running");
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.unreconciled_nonce ?? null).toBeNull();
        const oldToken = hidden.requests[0]?.env?.FOLIO_TOKEN ?? "";
        const delivered = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "旧 attempt 由订阅认领后交付" }),
        });
        expect(delivered.status).toBe(200);
        const stageId = hidden.desk.store.tasks.getTask(hidden.taskId)?.current_stage_id ?? "";
        const deliveredRunId = hidden.desk.store.tasks.getTask(hidden.taskId)?.current_run_id ?? "";
        const before = hidden.session.creates.length;
        const wrapped = hidden.session.createAgent.bind(hidden.session);
        hidden.session.createAgent = async (options) => {
          const agent = await wrapped(options);
          await freshGate;
          return agent;
        };
        const rejecting = engine.rejectStage(hidden.taskId, stageId, { kind: "human", name: "验收人" }, {
          reason: "重做当前阶段",
          expectedRunId: deliveredRunId,
        });
        await until(() => hidden.session.creates.length === before + 1);
        const freshId = hidden.desk.store.tasks.getTask(hidden.taskId)?.current_run_id ?? "";
        const freshRun = hidden.desk.store.runs.getStageRun(freshId);
        expect(freshRun?.status).toBe("starting");
        expect(freshRun?.unreconciled_nonce ?? null).toBeNull();
        expect(freshId).not.toBe(hidden.runId);
        await expect(engine.rejectStage(hidden.taskId, stageId, { kind: "human", name: "验收人" }, {
          reason: "创建仍在途，不应被替换", expectedRunId: freshId,
        })).rejects.toMatchObject({
          status: 409,
          code: "already_starting",
        });
        expect(hidden.session.creates).toHaveLength(before + 1);
        expect(hidden.desk.store.runs.getStageRun(freshId)?.status).toBe("starting");
        expect(buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.detail.includes("对账"))).toBe(false);
        const freshToken = hidden.session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
        releaseFresh();
        await rejecting;
        await until(() => hidden.desk.store.runs.getStageRun(freshId)?.status === "running");
        expect(hidden.session.creates).toHaveLength(before + 1);
        const again = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${freshToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "新 attempt 原令牌交付" }),
        });
        expect(again.status).toBe(200);
      } finally {
        releaseFresh();
        hidden.releaseHidden();
        await engine.close();
      }
    });
    it("requires a reason and current run to reject an unreconciled starting run", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "待对账确认", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/first"])]);
      const taskId = await makeTask(desk, auth, project, "待对账", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await until(() => {
        const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)?.current_run_id ?? "");
        return session.creates.length === 1 && run?.status === "running" && Boolean(run.spawn_nonce);
      });
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      const nonce = desk.store.runs.getStageRun(runId)?.spawn_nonce ?? "";
      const oldToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      desk.store.runs.updateStageRun(runId, {
        status: "starting",
        paseo_agent_id: null,
        paseo_agent_title: null,
        unreconciled_nonce: nonce,
        updated_at: new Date().toISOString(),
      });
      session.agents = [];
      const before = session.creates.length;
      const stageId = desk.store.runs.getStageRun(runId)!.task_stage_id;
      const route = `/api/tasks/${taskId}/stages/${stageId}/reject`;
      const denied = await json(desk, auth, "POST", route, { expectedRunId: runId, reason: " " });
      expect(denied.status).toBe(400);
      expect(await errorCode(denied)).toBe("bad_field");
      expect(session.creates).toHaveLength(before);
      expect(desk.store.runs.getStageRun(runId)?.status).toBe("starting");
      expect(desk.store.auth.findRunTokenByHash(hashToken(oldToken))?.revoked_at ?? null).toBeNull();
      const stale = await json(desk, auth, "POST", route, {
        reason: "旧运行需要重做",
        expectedRunId: `${runId}x`,
      });
      expect(stale.status).toBe(409);
      expect(await errorCode(stale)).toBe("stale_run");
      expect(session.creates).toHaveLength(before);
      expect(desk.store.auth.findRunTokenByHash(hashToken(oldToken))?.revoked_at ?? null).toBeNull();
      const rejected = await json(desk, auth, "POST", route, {
        reason: "确认远端未启动，打回重做",
        expectedRunId: runId,
      });
      expect(rejected.status).toBe(200);
      expect(desk.store.runs.getStageRun(runId)?.status).toBe("rejected");
      await until(() => session.creates.length === before + 1);
      const newToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
      expect(newToken).not.toBe("");
      expect(newToken).not.toBe(oldToken);
      const staleDeliver = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "待对账旧令牌" }),
      });
      expect(staleDeliver.status).toBe(401);
      await until(() => {
        const current = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
        return current !== runId && desk.store.runs.getStageRun(current)?.status === "running";
      });
      const again = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${newToken}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "打回重做后的新令牌" }),
      });
      expect(again.status).toBe(200);
      expect(session.creates).toHaveLength(before + 1);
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

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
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
        reuseStageAgent: false,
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

    async function bootHiddenReplacement(isolate: boolean): Promise<{
      desk: OpenedFolio & { root: string; passphrase: string };
      session: FakeSession;
      taskId: string;
      runId: string;
      requests: CreateAgentOptions[];
      hiddenId: string;
      releaseHidden: () => void;
    }> {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "幂等代次", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/first", "codex/second"], isolate)]);
      const taskId = await makeTask(desk, auth, project, "隐藏回放", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      const create = session.createAgent.bind(session);
      const requests: CreateAgentOptions[] = [];
      const held = new Map<string, { agentId: string; token: string }>();
      let releaseHidden = () => {};
      const hiddenGate = new Promise<void>((resolve) => {
        releaseHidden = resolve;
      });
      let hiddenId = "";
      session.createAgent = async (options) => {
        requests.push(options);
        const key = options.idempotencyKey ?? "";
        const prior = held.get(key);
        if (prior) return { agentId: prior.agentId, title: options.title, status: "running", workspaceId: null, cwd: options.cwd };
        const agent = await create(options);
        held.set(key, { agentId: agent.agentId, token: options.env?.FOLIO_TOKEN ?? "" });
        if (!hiddenId) {
          hiddenId = agent.agentId;
          await hiddenGate;
        }
        return agent;
      };
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: "old-turn" });
      await until(() => hiddenId !== "");
      await desk.engine.close();
      return { desk, session, taskId, runId, requests, hiddenId, releaseHidden };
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

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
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
