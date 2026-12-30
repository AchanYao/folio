import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, newId } from "../server/crypto.js";
import { FolioStore } from "../server/store/index.js";
import { type StageRunRow } from "../server/store/stage-runs.js";
import { type OpenedFolio, openFolio } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { finishFromWait, type CreateAgentOptions } from "../server/paseo/official.js";
import { createPaseoTestEngine } from "./execution-engine-fixture.js";
import { buildInbox } from "../server/domain/inbox.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

describe("workflow recovery and failover", () => {
  describe("slow restore, stale turns, and legacy open runs", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("waits out a slow restore and allows reject or adoption of an unreconciled run", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "恢复", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "慢连接", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = (await load(desk, auth, taskId)).runs[0]!.id;
      await desk.engine.close();
      await desk.bridge.shutdown();
      let releaseConnect = () => {};
      session.connectGate = new Promise<void>((resolve) => {
        releaseConnect = resolve;
      });
      const restoringBridge = new PaseoBridge(desk.store, desk.secrets, () => session);
      const restore = restoringBridge.restoreWatches();
      const engine2 = createPaseoTestEngine(desk.store, restoringBridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine2.start();
        expect((await load(desk, auth, taskId)).runs[0]).toMatchObject({ status: "running", paseoUnreachableAt: expect.any(String) });
        expect((await load(desk, auth, taskId)).task.workflowState).toBe("blocked");
        releaseConnect();
        await restore;
        await until(() => desk.store.runs.getStageRun(runId)?.paseo_unreachable_at == null);
        await engine2.deliverStage(taskId, runId, { kind: "agent", name: "开发 #1", stageRunId: runId }, { summary: "慢连接后交付" });
        expect((await load(desk, auth, taskId)).runs[0]?.status).toBe("delivered");
      } finally {
        releaseConnect();
        await restore.catch(() => undefined);
        await engine2.close();
        await restoringBridge.shutdown();
      }

      const missing = new FakeSession();
      missing.holdWaits = true;
      const missingDesk = await boot(missing);
      const missingAuth = await login(missingDesk.app, missingDesk.passphrase);
      const missingConnection = await connect(missingDesk, missingAuth);
      const missingProject = await makeProject(missingDesk, missingAuth, "新建", missingConnection, 0);
      const missingTemplate = await makeTemplate(missingDesk, missingAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const missingTask = await makeTask(missingDesk, missingAuth, missingProject, "没有远端", missingTemplate);
      expect((await json(missingDesk, missingAuth, "POST", `/api/tasks/${missingTask}/start`, {})).status).toBe(200);
      const missingRun = missingDesk.store.runs.listStageRuns(missingTask)[0]!;
      const missingToken = missing.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      await missingDesk.engine.close();
      missingDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(missingRun.id);
      const blank = new FakeSession();
      blank.holdWaits = true;
      const blankBridge = new PaseoBridge(missingDesk.store, missingDesk.secrets, () => blank);
      await blankBridge.watch(missingConnection);
      const blankEngine = createPaseoTestEngine(missingDesk.store, blankBridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await blankEngine.start();
        await until(() => buildInbox(missingDesk.store).some((item) => item.taskId === missingTask && item.reason === "needs_check"));
        expect(blank.creates).toHaveLength(0);
        expect(missingDesk.store.runs.getStageRun(missingRun.id)?.status).toBe("starting");
        expect(missingDesk.store.auth.findRunTokenByHash(hashToken(missingToken))?.revoked_at ?? null).toBeNull();
        await blankEngine.rejectStage(missingTask, missingRun.task_stage_id, { kind: "human", name: "人" }, {
          reason: "确认远端未启动，打回当前阶段",
          expectedRunId: missingRun.id,
        });
        await until(() => blank.creates.length === 1);
        const detail = await load(missingDesk, missingAuth, missingTask);
        expect(detail.runs.find((run) => run.id === missingRun.id)?.status).toBe("rejected");
        const revived = detail.runs.find((run) => run.status === "running");
        expect(revived?.id).not.toBe(missingRun.id);
        expect(blank.creates[0]?.options.idempotencyKey).toBe(`${revived?.id}:${blank.creates[0]?.options.labels?.["folio.spawn_nonce"]}`);
        const stale = await missingDesk.app.request(`http://localhost/api/agent/v1/tasks/${missingTask}/comments`, {
          method: "POST",
          headers: { authorization: `Bearer ${missingToken}`, "content-type": "application/json" },
          body: JSON.stringify({ body: "旧令牌" }),
        });
        expect(stale.status).toBe(401);
      } finally {
        await blankEngine.close();
        await blankBridge.shutdown();
      }

      const adopt = new FakeSession();
      adopt.holdWaits = true;
      const adoptDesk = await boot(adopt);
      const adoptAuth = await login(adoptDesk.app, adoptDesk.passphrase);
      const adoptConnection = await connect(adoptDesk, adoptAuth);
      const adoptProject = await makeProject(adoptDesk, adoptAuth, "认领", adoptConnection, 0);
      const adoptTemplate = await makeTemplate(adoptDesk, adoptAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const adoptTask = await makeTask(adoptDesk, adoptAuth, adoptProject, "远端还在", adoptTemplate);
      expect((await json(adoptDesk, adoptAuth, "POST", `/api/tasks/${adoptTask}/start`, {})).status).toBe(200);
      const adoptRun = (await load(adoptDesk, adoptAuth, adoptTask)).runs[0]!;
      const adoptToken = adopt.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const remote = adopt.agents[0];
      if (!remote) throw new Error("missing agent");
      await adoptDesk.engine.close();
      adoptDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(adoptRun.id);
      const adoptNonce = adoptDesk.store.runs.getStageRun(adoptRun.id)?.spawn_nonce ?? "";
      const adoptSession = new FakeSession();
      adoptSession.holdWaits = true;
      adoptSession.agents = [sampleAgent({ ...remote, labels: { "folio.run_id": adoptRun.id, "folio.spawn_nonce": adoptNonce }, status: "running" })];
      const adoptBridge = new PaseoBridge(adoptDesk.store, adoptDesk.secrets, () => adoptSession);
      await adoptBridge.watch(adoptConnection);
      const adoptEngine = createPaseoTestEngine(adoptDesk.store, adoptBridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await adoptEngine.start();
        const detail = await load(adoptDesk, adoptAuth, adoptTask);
        expect(detail.runs[0]?.status).toBe("running");
        expect(detail.runs).toHaveLength(1);
        const comment = await adoptDesk.app.request(`http://localhost/api/agent/v1/tasks/${adoptTask}/comments`, {
          method: "POST",
          headers: { authorization: `Bearer ${adoptToken}`, "content-type": "application/json" },
          body: JSON.stringify({ body: "原令牌还在" }),
        });
        expect(comment.status).toBe(201);
      } finally {
        await adoptEngine.close();
        await adoptBridge.shutdown();
      }
    });
    it("does not fail over on a stale turn and does on the next turn", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const taskId = await startSingle(desk, auth, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "omp/codex/gpt-6.1-sol"]);
      const agent = session.agents[0];
      if (!agent) throw new Error("missing agent");
      agent.status = "error";
      agent.lastError = "429 rate limit";
      agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
      agent.updatedAt = "2026-11-23T00:00:01.000Z";
      session.emitAgents();
      await until(() => session.switches.length === 1);
      agent.updatedAt = "2026-11-23T00:00:05.000Z";
      agent.lastError = "429 rate limit";
      agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
      session.emitAgents();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(session.switches).toHaveLength(1);
      expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(1);
      agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:06.000Z" };
      agent.updatedAt = "2026-11-23T00:00:07.000Z";
      agent.lastError = "429 rate limit";
      session.emitAgents();
      await until(() => session.switches.length === 2);
      expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(2);
      expect(finishFromWait({
        status: "idle",
        error: null,
        lastMessage: null,
        final: { id: "agt", status: "error", lastError: "429 rate limit", updatedAt: "2026-11-23T00:00:08.000Z" },
      })).toEqual({ status: "error", error: "429 rate limit", lastMessage: null, waitingOn: 0 });
    });
    it("collapses legacy duplicate open runs to the newest one", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-migrate-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(desk.store);
      const auth = await login(desk.app, passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "迁移", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "多开", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const older = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)?.current_run_id ?? "");
      if (!older) throw new Error("missing run");
      const newerId = newId("run");
      const newer: StageRunRow = { ...older, id: newerId, attempt: older.attempt + 1, started_at: "2099-01-01T00:00:00.000Z", paseo_agent_id: null };
      desk.store.runs.insertStageRun(newer);
      const newerToken = newId("rtok");
      desk.store.auth.insertRunToken({
        id: newerToken,
        stage_run_id: newerId,
        task_id: taskId,
        token_hash: hashToken("folio_run_newer"),
        actor_name: "newer",
        created_at: newer.started_at,
        revoked_at: null,
      });
      const olderToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      await desk.close();
      const reopened = new FolioStore(path.join(dataDir, "desk.sqlite"));
      try {
        expect(reopened.tasks.getTask(taskId)?.current_run_id).toBe(newerId);
        expect(reopened.runs.getStageRun(older.id)?.status).toBe("canceled");
        expect(reopened.runs.getStageRun(newerId)?.status).toBe("running");
        const oldRow = reopened.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(olderToken)) as { revoked_at: string | null };
        const newRow = reopened.db.prepare("SELECT revoked_at FROM run_tokens WHERE id = ?").get(newerToken) as { revoked_at: string | null };
        expect(oldRow.revoked_at).toBeTruthy();
        expect(newRow.revoked_at).toBeNull();
      } finally {
        reopened.close();
        await cleanup(root);
      }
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

    async function startSingle(desk: OpenedFolio, auth: { cookie: string; csrf: string }, providers: string[]): Promise<string> {
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, providers)]);
      const taskId = await makeTask(desk, auth, project, "切换", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      return taskId;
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

  describe("attempt claims, watch restart, and cold start", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("adopts the labeled attempt instead of an earlier same-title agent, and does not rebuild when the directory read fails", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "认领", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "同名两次", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const oldAgent = session.agents[0];
      const first = desk.store.tasks.getTask(taskId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first?.current_stage_id}/reject`, {
        reason: "再来一次",
        expectedRunId: first?.current_run_id,
      })).status).toBe(200);
      const exact = session.agents.at(-1);
      const currentToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      expect(exact?.id).not.toBe(oldAgent?.id);
      expect(exact?.title).toBe(oldAgent?.title);
      expect(exact?.labels?.["folio.run_id"]).toBe(runId);
      await desk.engine.close();
      desk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(runId);
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine.start();
        expect(desk.store.runs.getStageRun(runId)?.paseo_agent_id).toBe(exact?.id);
        expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
        const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${currentToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "原令牌交付" }),
        });
        expect(delivered.status).toBe(200);
      } finally {
        await engine.close();
      }

      const broken = new FakeSession();
      broken.holdWaits = true;
      broken.failList = new Error("directory unavailable");
      const brokenDesk = await boot(broken);
      const brokenAuth = await login(brokenDesk.app, brokenDesk.passphrase);
      const brokenConnection = await connect(brokenDesk, brokenAuth, null);
      const brokenProject = await makeProject(brokenDesk, brokenAuth, "目录故障", brokenConnection, 0);
      const brokenTemplate = await makeTemplate(brokenDesk, brokenAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const brokenTask = await makeTask(brokenDesk, brokenAuth, brokenProject, "查不到目录", brokenTemplate);
      expect((await json(brokenDesk, brokenAuth, "POST", `/api/tasks/${brokenTask}/start`, {})).status).toBe(200);
      const brokenRun = brokenDesk.store.runs.listStageRuns(brokenTask)[0];
      const brokenToken = broken.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      await brokenDesk.engine.close();
      brokenDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(brokenRun?.id);
      broken.agents = [sampleAgent({ ...(broken.agents[0] ?? sampleAgent()), labels: { "folio.run_id": brokenRun?.id ?? "" } })];
      const brokenEngine = createPaseoTestEngine(brokenDesk.store, brokenDesk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await brokenEngine.start();
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(broken.creates).toHaveLength(1);
        expect(brokenDesk.store.runs.getStageRun(brokenRun?.id ?? "")?.status).toBe("starting");
        expect(brokenDesk.store.auth.findRunTokenByHash(hashToken(brokenToken))?.revoked_at).toBeNull();
      } finally {
        await brokenEngine.close();
      }
    });
    it("keeps watch_enabled when the startup handshake times out so a running attempt stays deferred", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "慢握手", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "不要立刻失败", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = desk.store.runs.listStageRuns(taskId)[0]?.id ?? "";
      await desk.engine.close();
      await desk.bridge.shutdown();
      const timingOut = new FakeSession();
      timingOut.failConnect = new Error("Connection timed out");
      const bridge = new PaseoBridge(desk.store, desk.secrets, () => timingOut);
      await bridge.restoreWatches();
      expect(desk.store.connections.getConnection(connectionId)?.watch_enabled).toBe(1);
      const engine = createPaseoTestEngine(desk.store, bridge, "http://folio.test", 30, { timerPollMs: 0, connectionGraceMs: 60_000 });
      try {
        await engine.start();
        expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
        expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("failed");
      } finally {
        await engine.close();
        await bridge.shutdown();
      }
    });
    it("does not consume the same turn's 429 a second time when waitForFinish arrives after the subscription", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "双通道", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one", "omp/two", "omp/three"])]);
      const taskId = await makeTask(desk, auth, project, "旧回合", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const remote = session.agents[0];
      if (!remote) throw new Error("missing agent");
      remote.status = "error";
      remote.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
      remote.updatedAt = "2026-11-23T00:00:01.000Z";
      remote.lastError = "429 rate limit";
      session.emitAgents();
      await until(() => (desk.store.runs.listStageRuns(taskId)[0]?.candidate_index ?? 0) === 1);
      session.releaseWait({ status: "timeout", error: null, lastMessage: null });
      const late = finishFromWait({
        status: "idle",
        error: null,
        lastMessage: null,
        final: {
          id: remote.id,
          status: "error",
          lastError: "429 rate limit",
          updatedAt: "2026-11-23T00:00:01.000Z",
          activeTurn: { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" },
        },
      });
      session.releaseWait(late);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(desk.store.runs.listStageRuns(taskId)[0]?.candidate_index).toBe(1);
      expect(late.turnId).toBe("turn-1");
    });
    it("returns from cold start while the first remote create is hung, and still starts the next event and due timer", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "冷启动", connectionId, 0);
      const agentTemplate = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const timerTemplate = await makeTemplate(desk, auth, [delayStage("等待", 0, 30)]);
      const due = await makeTask(desk, auth, project, "到期", timerTemplate);
      expect((await json(desk, auth, "POST", `/api/tasks/${due}/start`, {})).status).toBe(200);
      desk.store.db.prepare("UPDATE stage_runs SET wake_at = ? WHERE task_id = ?").run("2001-01-01T00:00:00.000Z", due);
      const pendingA = await makeTask(desk, auth, project, "事件甲", agentTemplate);
      const pendingB = await makeTask(desk, auth, project, "事件乙", agentTemplate);
      for (const [id, task, at] of [["evt_cold_a", pendingA, "2001-01-01T00:00:00.000Z"], ["evt_cold_b", pendingB, "2001-01-01T00:00:01.000Z"]] as const) {
        desk.store.events.insertExternalEvent({
          id,
          source_id: null,
          source_namespace: "direct:generic",
          source_type: "generic",
          external_key: id,
          delivery_id: id,
          event_type: "opened",
          title: id,
          body: "",
          external_url: "",
          author: "",
          labels_json: "[]",
          payload_json: "{}",
          task_id: task,
          status: "processed",
          start_status: "pending",
          error: null,
          run_summary_json: null,
          created_at: at,
        });
      }
      await desk.engine.close();
      let releaseCreate = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 20 });
      try {
        await engine.start();
        expect(desk.store.events.getExternalEvent("evt_cold_a")?.start_status).not.toBe("pending");
        expect(desk.store.events.getExternalEvent("evt_cold_b")?.start_status).not.toBe("pending");
        expect(desk.store.tasks.getTask(pendingB)?.workflow_state).not.toBe("idle");
        expect(desk.store.runs.listStageRuns(due)[0]?.status).toBe("delivered");
      } finally {
        releaseCreate();
        await engine.close();
      }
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

  describe("late receipts, restored watches, and candidate failover", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("does not let a late createAgent or switchAgentModel undo deliver", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      let releaseCreate = () => {};
      session.createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "竞态", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [
        stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
        stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
      ]);
      const taskId = await makeTask(desk, auth, project, "窗口", templateId);
      const starting = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
      await until(async () => (await load(desk, auth, taskId)).runs.length === 1);
      const first = (await load(desk, auth, taskId)).runs[0]!;
      const delivered = desk.engine.deliverStage(taskId, first.id, { kind: "human", name: "人" }, { summary: "先交付" });
      await until(async () => (await load(desk, auth, taskId)).runs.length === 2);
      releaseCreate();
      await delivered;
      expect((await starting).status).toBe(200);
      await until(() => session.creates.length >= 2);
      const detail = await load(desk, auth, taskId);
      expect(detail.runs[0]?.status).toBe("delivered");
      expect(detail.runs[0]?.status).not.toBe("running");
      expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "active"]);
      expect(detail.task.workflowState).toBe("running");

      const switched = new FakeSession();
      switched.holdWaits = true;
      let releaseSwitch = () => {};
      switched.switchGate = new Promise<void>((resolve) => {
        releaseSwitch = resolve;
      });
      const other = await boot(switched);
      const otherAuth = await login(other.app, other.passphrase);
      const otherConnection = await connect(other, otherAuth);
      const otherProject = await makeProject(other, otherAuth, "切换", otherConnection, 0);
      const otherTemplate = await makeTemplate(other, otherAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"])]);
      const otherTask = await makeTask(other, otherAuth, otherProject, "切换中交付", otherTemplate);
      expect((await json(other, otherAuth, "POST", `/api/tasks/${otherTask}/start`, {})).status).toBe(200);
      switched.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "半截" });
      await until(() => switched.switches.length === 1);
      const run = (await load(other, otherAuth, otherTask)).runs[0]!;
      await other.engine.deliverStage(otherTask, run.id, { kind: "human", name: "人" }, { summary: "切换前交付" });
      releaseSwitch();
      await until(async () => (await load(other, otherAuth, otherTask)).runs[0]?.status === "delivered");
      expect((await load(other, otherAuth, otherTask)).runs[0]?.candidateIndex).toBe(0);
      expect((await load(other, otherAuth, otherTask)).runs[0]?.status).toBe("delivered");
    });
    it("keeps a live running stage after restart once watches are restored", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const root = await mkdtemp(path.join(tmpdir(), "folio-restart-"));
      const dataDir = path.join(root, "desk");
      const first = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(first.store);
      const auth = await login(first.app, passphrase);
      const connectionId = await connect(first, auth);
      const project = await makeProject(first, auth, "重启", connectionId, 0);
      const templateId = await makeTemplate(first, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(first, auth, project, "还在跑", templateId);
      expect((await json(first, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      expect((await load(first, auth, taskId)).task.workflowState).toBe("running");
      await first.close();

      const second = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      opened.push({ root, close: second.close });
      expect(second.store.runs.getStageRun(second.store.runs.listStageRuns(taskId)[0]!.id)?.status).toBe("running");
      await second.start();
      const detail = await load(second, auth, taskId);
      expect(detail.task.workflowState).toBe("running");
      expect(detail.runs[0]?.status).toBe("running");
      await second.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "重启后交付" });
      expect((await load(second, auth, taskId)).runs[0]?.status).toBe("delivered");
    });
    it("walks three candidates, ignores a stale snapshot, and fails over on a snapshot-only 429", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "omp/codex/gpt-6.1-sol"]);
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "一" });
      await until(() => session.switches.length === 1);
      const agent = session.agents[0];
      if (!agent) throw new Error("missing agent");
      agent.status = "error";
      agent.lastError = "429 rate limit";
      session.emitAgents();
      expect(session.switches).toHaveLength(1);
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "二" });
      await until(() => session.switches.length === 2);
      session.emitAgents();
      expect(session.switches).toHaveLength(2);
      expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(2);

      const snap = new FakeSession();
      snap.holdWaits = true;
      const other = await boot(snap);
      const otherAuth = await login(other.app, other.passphrase);
      const snapTask = await startSingle(other, otherAuth, snap, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);
      const snapAgent = snap.agents[0];
      if (!snapAgent) throw new Error("missing agent");
      snapAgent.status = "error";
      snapAgent.lastError = "HTTP 429 too many requests";
      snap.releaseWait({ status: "error", error: "agent stopped", lastMessage: null });
      await until(() => snap.creates.length === 2);
      expect((await load(other, otherAuth, snapTask)).runs[0]?.fallbackHistory[0]?.mode).toBe("respawn");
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

    async function startSingle(desk: OpenedFolio, auth: { cookie: string; csrf: string }, session: FakeSession, providers: string[]): Promise<string> {
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, providers)]);
      const taskId = await makeTask(desk, auth, project, "切换", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      expect(session.creates.length).toBeGreaterThan(0);
      return taskId;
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

  describe("rebuild, rate-limit dedupe, directory reads, and delivery races", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("claims the new spawn generation after a cross-provider rebuild, and retries a failed directory read", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "代次", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/first", "codex/second"])]);
      const taskId = await makeTask(desk, auth, project, "换代", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const saved = desk.store.tasks.getTask(taskId);
      const oldAgent = session.agents[0];
      const oldToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const originalCreate = session.createAgent.bind(session);
      let releaseCreate = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      session.createAgent = async (options) => {
        const created = await originalCreate(options);
        await gate;
        return created;
      };
      session.releaseAgentError({ error: "429 rate limit", lastMessage: null, turnId: "prior-turn" });
      await until(() => session.creates.length === 2);
      const replacement = session.agents.at(-1);
      const newToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
      const runId = saved?.current_run_id ?? "";
      expect(desk.store.runs.getStageRun(runId)?.status).toBe("starting");
      expect(oldAgent?.labels?.["folio.run_id"]).toBe(replacement?.labels?.["folio.run_id"]);
      expect(replacement?.labels?.["folio.spawn_nonce"]).toBeTruthy();
      expect(replacement?.labels?.["folio.spawn_nonce"]).not.toBe(oldAgent?.labels?.["folio.spawn_nonce"]);
      await desk.engine.close();
      let listed = 0;
      let failReads = true;
      const originalList = session.listAgents.bind(session);
      session.listAgents = async () => {
        listed += 1;
        if (failReads) throw new Error("directory down");
        return originalList();
      };
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine.start();
        expect(desk.store.runs.getStageRun(runId)?.status).toBe("starting");
        expect(desk.store.runs.getStageRun(runId)?.paseo_agent_id).toBeNull();
        failReads = false;
        await until(() => desk.store.runs.getStageRun(runId)?.paseo_agent_id === replacement?.id);
        const run = desk.store.runs.getStageRun(runId);
        expect(run?.candidate_index).toBe(1);
        expect(run?.paseo_agent_id).toBe(replacement?.id);
        expect(JSON.parse(run?.fallback_history_json ?? "[]")).toEqual([
          expect.objectContaining({ fromProvider: "omp/first", toProvider: "codex/second", mode: "respawn" }),
        ]);
        expect(desk.store.auth.activeRunTokens(runId)).toHaveLength(1);
        expect(desk.store.auth.findRunTokenByHash(hashToken(oldToken))).toBeNull();
        expect(desk.store.auth.findRunTokenByHash(hashToken(newToken))?.revoked_at ?? null).toBeNull();
        const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${newToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "新代次交付" }),
        });
        expect(delivered.status).toBe(200);
        const stale = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "旧代次" }),
        });
        expect(stale.status).toBe(401);
        expect(listed).toBeGreaterThanOrEqual(2);
      } finally {
        releaseCreate();
        await engine.close();
      }
    });
    it("ignores a consumed 429 on the last candidate and parks only a new turn", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "旧回合", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one", "omp/two"])]);
      const taskId = await makeTask(desk, auth, project, "最后候选", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      const remote = session.agents[0];
      if (!remote) throw new Error("missing agent");
      remote.status = "error";
      remote.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
      remote.updatedAt = "2026-11-23T00:00:01.000Z";
      remote.lastError = "429 rate limit";
      session.emitAgents();
      await until(() => desk.store.runs.getStageRun(runId)?.candidate_index === 1);
      session.releaseWait({ status: "timeout", error: null, lastMessage: null });
      session.releaseWait(finishFromWait({
        status: "idle",
        error: null,
        lastMessage: null,
        final: {
          id: remote.id,
          status: "error",
          lastError: "429 rate limit",
          updatedAt: "2026-11-23T00:00:01.000Z",
          activeTurn: { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" },
        },
      }));
      // Late 429 is applied on a later turn of the event loop. A fixed wait is the observation that it was ignored, not merely not yet applied.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
      expect(desk.store.runs.getStageRun(runId)?.candidate_index).toBe(1);
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("failed");
      remote.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
      remote.updatedAt = "2026-11-23T00:00:03.000Z";
      remote.lastError = "429 rate limit";
      session.emitAgents();
      await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
      expect(desk.store.runs.getStageRun(runId)?.candidate_index).toBe(1);
      expect(desk.store.runs.getStageRun(runId)?.error ?? "").toContain("429");
    });
    it("keeps a cold autoStart at launching until the remote create fails", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "冷启动", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one"])]);
      const taskId = await makeTask(desk, auth, project, "挂起创建", templateId);
      desk.store.events.insertExternalEvent({
        id: "evt_launch",
        source_id: null,
        source_namespace: "direct:generic",
        source_type: "generic",
        external_key: "evt_launch",
        delivery_id: "evt_launch",
        event_type: "opened",
        title: "evt_launch",
        body: "",
        external_url: "",
        author: "",
        labels_json: "[]",
        payload_json: "{}",
        task_id: taskId,
        status: "processed",
        start_status: "pending",
        error: null,
        run_summary_json: null,
        created_at: "2001-01-01T00:00:00.000Z",
      });
      await desk.engine.close();
      let releaseCreate = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      session.createAgent = async () => {
        await gate;
        throw new Error("remote rejected fixture-secret");
      };
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine.start();
        expect(desk.store.runs.listStageRuns(taskId)[0]?.status).toBe("starting");
        expect(desk.store.events.getExternalEvent("evt_launch")?.start_status).toBe("launching");
        releaseCreate();
        await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "failed");
        const after = desk.store.events.getExternalEvent("evt_launch");
        expect(after?.start_status).toBe("failed");
        expect(after?.error ?? "").toContain("remote rejected");
        expect(after?.error ?? "").not.toContain("folio_run_");
      } finally {
        releaseCreate();
        await engine.close();
      }
    });
    it("does not recreate a missing switch target; an explicit reject starts a new attempt from candidate zero", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "未命中切换", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/first", "codex/second"])]);
      const taskId = await makeTask(desk, auth, project, "保留候选", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      const originalCreate = session.createAgent.bind(session);
      let releaseHung = () => {};
      const hung = new Promise<void>((resolve) => {
        releaseHung = resolve;
      });
      let blockedReplacement = false;
      session.createAgent = async (options) => {
        if (options.provider === "codex/second" && !blockedReplacement) {
          blockedReplacement = true;
          await hung;
          throw new Error("fixture superseded create");
        }
        return originalCreate(options);
      };
      session.releaseAgentError({ error: "429 rate limit", lastMessage: null, turnId: "prior-turn" });
      await until(() => blockedReplacement && Boolean(desk.store.runs.getStageRun(runId)?.pending_switch_json));
      const seeded = [{ fromProvider: "seed/old", toProvider: "omp/first", reason: "earlier", switchedAt: "2000-01-01T00:00:00.000Z", mode: "in_place" }];
      desk.store.runs.updateStageRun(runId, { fallback_history_json: JSON.stringify(seeded), updated_at: new Date().toISOString() });
      expect(JSON.parse(desk.store.runs.getStageRun(runId)?.pending_switch_json ?? "{}").targetCandidateIndex).toBe(1);
      expect(session.agents).toHaveLength(1);
      await desk.engine.close();
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0, directoryRetryMs: 5, missingStartRetries: 2 });
      try {
        await engine.start();
        await until(() => buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "needs_check"));
        const saved = desk.store.runs.getStageRun(runId);
        expect(desk.store.tasks.getTask(taskId)?.current_run_id).toBe(runId);
        expect(desk.store.runs.listStageRuns(taskId)).toHaveLength(1);
        expect(saved?.status).toBe("starting");
        expect(saved?.paseo_agent_id).toBeNull();
        expect(saved?.candidate_index).toBe(0);
        expect(JSON.parse(saved?.pending_switch_json ?? "{}").targetCandidateIndex).toBe(1);
        expect(session.creates.filter((item) => item.options.provider === "omp/first")).toHaveLength(1);
        expect(session.creates.filter((item) => item.options.provider === "codex/second")).toHaveLength(0);
        await engine.rejectStage(taskId, saved!.task_stage_id, { kind: "human", name: "验收人" }, {
          reason: "核实候选代理未启动，打回重做",
          expectedRunId: runId,
        });
        await desk.bridge.drain();
        const replacement = desk.store.tasks.getTask(taskId)!.current_run_id!;
        expect(replacement).not.toBe(runId);
        expect(desk.store.runs.getStageRun(runId)?.status).toBe("rejected");
        expect(session.creates.at(-1)?.options.provider).toBe("omp/first");
        expect(desk.store.runs.getStageRun(replacement)).toMatchObject({ status: "running", candidate_index: 0, provider: "omp/first" });
        expect(session.creates).toHaveLength(2);
      } finally {
        releaseHung();
        await engine.close();
      }
    });
    it("ignores a stale null-turn 429 from the previous candidate and parks the current candidate's own 429", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "空回合", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one", "omp/two"])]);
      const taskId = await makeTask(desk, auth, project, "代次门禁", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      const remote = session.agents[0];
      if (!remote) throw new Error("missing agent");
      remote.status = "error";
      remote.activeTurn = { turnId: "old-turn", startedAt: "2026-11-24T00:00:00.000Z" };
      remote.updatedAt = "2026-11-24T00:00:01.000Z";
      remote.lastError = "429 rate limit";
      session.emitAgents();
      await until(() => desk.store.runs.getStageRun(runId)?.candidate_index === 1);
      const stale = finishFromWait({
        status: "error",
        error: "429 rate limit",
        lastMessage: null,
        final: {
          id: remote.id,
          status: "error",
          lastError: "429 rate limit",
          updatedAt: "2026-11-24T00:00:01.000Z",
          activeTurn: null,
        },
      });
      expect(stale.turnId ?? null).toBeNull();
      session.releaseWait(stale);
      // The stale receipt is applied on a later turn. A fixed wait is the observation that it was ignored, not merely not yet applied.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
      expect(desk.store.runs.getStageRun(runId)?.candidate_index).toBe(1);
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("failed");
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: null });
      await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
      expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
      expect(desk.store.runs.getStageRun(runId)?.candidate_index).toBe(1);
      expect(desk.store.runs.getStageRun(runId)?.error ?? "").toContain("429");
    });
    it("settles a launching external event when delivery beats the create receipt", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "先交付", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one"])]);
      const taskId = await makeTask(desk, auth, project, "晚到回执", templateId);
      desk.store.events.insertExternalEvent({
        id: "evt_deliver_first",
        source_id: null,
        source_namespace: "direct:generic",
        source_type: "generic",
        external_key: "evt_deliver_first",
        delivery_id: "evt_deliver_first",
        event_type: "opened",
        title: "evt_deliver_first",
        body: "",
        external_url: "",
        author: "",
        labels_json: "[]",
        payload_json: "{}",
        task_id: taskId,
        status: "processed",
        start_status: "pending",
        error: null,
        run_summary_json: null,
        created_at: "2001-01-01T00:00:00.000Z",
      });
      await desk.engine.close();
      const originalCreate = session.createAgent.bind(session);
      let releaseCreate = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      session.createAgent = async (options) => {
        const created = await originalCreate(options);
        await gate;
        return created;
      };
      const engine = createPaseoTestEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
      try {
        await engine.start();
        await until(() => session.creates.length === 1);
        expect(desk.store.events.getExternalEvent("evt_deliver_first")?.start_status).toBe("launching");
        const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
        const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "先交付" }),
        });
        expect(delivered.status).toBe(200);
        const runId = desk.store.runs.listStageRuns(taskId)[0]!.id;
        expect(desk.store.runs.listStageRuns(taskId)[0]).toMatchObject({
          status: "delivered",
          paseo_agent_id: session.creates[0]?.agentId,
          paseo_workspace_id: "workspace_1",
        });
        expect(desk.store.events.getExternalEvent("evt_deliver_first")?.start_status).toBe("started");
        releaseCreate();
        await until(() => !engine.isRunLaunching(runId));
        expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
        expect(desk.store.events.getExternalEvent("evt_deliver_first")?.start_status).toBe("started");
        expect(desk.store.runs.listStageRuns(taskId)[0]).toMatchObject({
          status: "delivered",
          paseo_agent_id: session.creates[0]?.agentId,
          paseo_workspace_id: "workspace_1",
        });
      } finally {
        releaseCreate();
        await engine.close();
      }
    });
    it("claims a switch agent that was missing from the first directory read without creating another", async () => {
      const hidden = await bootHiddenReplacement(false);
      const list = hidden.session.listAgents.bind(hidden.session);
      let reads = 0;
      hidden.session.listAgents = async () => {
        const visible = await list();
        reads += 1;
        return reads === 1 ? visible.filter((agent) => agent.id !== hidden.hiddenId) : visible;
      };
      const engine = createPaseoTestEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, { timerPollMs: 0, directoryRetryMs: 5 });
      try {
        await engine.start();
        await until(() => hidden.desk.store.runs.getStageRun(hidden.runId)?.candidate_index === 1 && hidden.desk.store.runs.getStageRun(hidden.runId)?.status === "running");
        const first = hidden.requests[0];
        const token = first?.env?.FOLIO_TOKEN ?? "";
        const nonce = first?.labels?.["folio.spawn_nonce"] ?? "";
        expect(hidden.requests).toHaveLength(1);
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.paseo_agent_id).toBe(hidden.hiddenId);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.pending_switch_json).toBeNull();
        expect(hidden.desk.store.auth.activeRunTokens(hidden.runId)).toHaveLength(1);
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
        const delivered = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "原代次交付" }),
        });
        expect(delivered.status).toBe(200);
      } finally {
        hidden.releaseHidden();
        await engine.close();
      }
    });
    it("keeps the original token when the directory misses three times and claims the same agent from a later subscription", async () => {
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
      const engine = createPaseoTestEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, {
        timerPollMs: 0,
        directoryRetryMs: 5,
        missingStartRetries: 3,
      });
      try {
        await engine.start();
        await until(() => {
          const run = hidden.desk.store.runs.getStageRun(hidden.runId);
          return run?.status === "starting"
            && !run.paseo_agent_id
            && buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.reason === "needs_check");
        });
        const token = hidden.requests[0]?.env?.FOLIO_TOKEN ?? "";
        const nonce = hidden.requests[0]?.labels?.["folio.spawn_nonce"] ?? "";
        expect(reads).toBe(3);
        expect(hidden.requests).toHaveLength(1);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.pending_switch_json).toContain("\"targetCandidateIndex\":1");
        expect(hidden.desk.store.auth.activeRunTokens(hidden.runId)).toHaveLength(1);
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
        hidden.session.listAgents = list;
        hidden.session.emitAgents();
        await until(() => hidden.desk.store.runs.getStageRun(hidden.runId)?.status === "running" && hidden.desk.store.runs.getStageRun(hidden.runId)?.candidate_index === 1);
        expect(hidden.requests).toHaveLength(1);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.paseo_agent_id).toBe(hidden.hiddenId);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
        expect(hidden.desk.store.runs.getStageRun(hidden.runId)?.pending_switch_json).toBeNull();
        expect(hidden.desk.store.auth.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
        const delivered = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "漏列后由订阅认领" }),
        });
        expect(delivered.status).toBe(200);
      } finally {
        hidden.releaseHidden();
        await engine.close();
      }
    });
    it("keeps a delivered autoStart as started when the next stage create is rejected", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "后继失败", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("一", "agent", 0, ["omp/one"]), stage("二", "agent", 1, ["omp/two"])]);
      const taskId = await makeTask(desk, auth, project, "首段已交付", templateId);
      desk.store.events.insertExternalEvent({
        id: "evt_i6_phase",
        source_id: null,
        source_namespace: "direct:generic",
        source_type: "generic",
        external_key: "evt_i6_phase",
        delivery_id: "evt_i6_phase",
        event_type: "opened",
        title: "evt_i6_phase",
        body: "",
        external_url: "",
        author: "",
        labels_json: "[]",
        payload_json: "{}",
        task_id: taskId,
        status: "processed",
        start_status: "pending",
        error: null,
        run_summary_json: null,
        created_at: "2001-01-01T00:00:00.000Z",
      });
      const create = session.createAgent.bind(session);
      let releaseFirst = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      session.createAgent = async (options) => {
        if (options.provider === "omp/two") throw new Error("stage two remote rejection");
        const agent = await create(options);
        await firstGate;
        return agent;
      };
      try {
        // The HTTP route and the event launcher must use the same live engine.
        await desk.engine.reconcileAfterConnect();
        await until(() => session.creates.length === 1);
        expect(desk.store.events.getExternalEvent("evt_i6_phase")?.start_status).toBe("launching");
        const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
        const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ summary: "首段真实交付" }),
        });
        expect(delivered.status).toBe(200);
        expect(desk.store.runs.listStageRuns(taskId).map((row) => row.status)).toEqual(["delivered", "error"]);
        const firstRunId = desk.store.runs.listStageRuns(taskId)[0]!.id;
        expect(desk.store.runs.listStageRuns(taskId)[0]).toMatchObject({
          status: "delivered",
          paseo_agent_id: session.creates[0]?.agentId,
          paseo_workspace_id: "workspace_1",
        });
        releaseFirst();
        await until(() => !desk.engine.isRunLaunching(firstRunId));
        expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
        const event = desk.store.events.getExternalEvent("evt_i6_phase");
        expect(event?.start_status).toBe("started");
        expect(event?.error ?? null).toBeNull();
      } finally {
        releaseFirst();
      }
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
      session.releaseAgentError({ error: "429 rate limit", lastMessage: null, turnId: "old-turn" });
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
  });
});
