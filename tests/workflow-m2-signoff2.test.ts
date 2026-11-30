import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { buildInbox } from "../server/domain/inbox.js";
import { WorkflowEngine } from "../server/domain/workflow.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { finishFromWait } from "../server/paseo/official.js";
import type { CreateAgentOptions } from "../server/paseo/official.js";
import { handleStdioMessage } from "../cli/mcp.js";
import type { ToolEnv } from "../cli/mcp-tools.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow M2 signoff probes", () => {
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
    const stage1 = desk.store.getTask(taskId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stage1?.current_stage_id}/approve`, {
      summary: "第一段过了",
      expectedRunId: stage1?.current_run_id,
    })).status).toBe(200);
    const stage2 = desk.store.getTask(taskId);
    expect(stage2?.current_stage_id).not.toBe(stage1?.current_stage_id);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: taskId,
      relation: "blocks",
    })).status).toBe(201);
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stage2?.current_stage_id}/reject`, {
      reason: "回到第一段",
      targetStageId: stage1?.current_stage_id,
      expectedRunId: stage2?.current_run_id,
    });
    expect(rejected.status).toBe(200);
    const parked = desk.store.getTask(taskId);
    expect(parked?.workflow_state).toBe("waiting_dependencies");
    expect(parked?.current_stage_id).toBe(stage1?.current_stage_id);
    expect(parked?.current_run_id).toBeNull();
    expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
    await until(() => desk.store.getTask(taskId)?.workflow_state === "waiting_human");
    const resumed = desk.store.getTask(taskId);
    expect(resumed?.current_stage_id).toBe(stage1?.current_stage_id);
    expect(desk.store.getStageRun(resumed?.current_run_id ?? "")?.task_stage_id).toBe(stage1?.current_stage_id);
    expect(desk.store.getStageRun(resumed?.current_run_id ?? "")?.status).toBe("waiting_human");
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
    const saved = desk.store.getTask(taskId);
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
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: "prior-turn" });
    await until(() => session.creates.length === 2);
    const replacement = session.agents.at(-1);
    const newToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    const runId = saved?.current_run_id ?? "";
    expect(desk.store.getStageRun(runId)?.status).toBe("starting");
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
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      expect(desk.store.getStageRun(runId)?.status).toBe("starting");
      expect(desk.store.getStageRun(runId)?.paseo_agent_id).toBeNull();
      failReads = false;
      await until(() => desk.store.getStageRun(runId)?.paseo_agent_id === replacement?.id);
      const run = desk.store.getStageRun(runId);
      expect(run?.candidate_index).toBe(1);
      expect(run?.paseo_agent_id).toBe(replacement?.id);
      expect(JSON.parse(run?.fallback_history_json ?? "[]")).toEqual([
        expect.objectContaining({ fromProvider: "omp/first", toProvider: "codex/second", mode: "respawn" }),
      ]);
      expect(desk.store.activeRunTokens(runId)).toHaveLength(1);
      expect(desk.store.findRunTokenByHash(hashToken(oldToken))).toBeNull();
      expect(desk.store.findRunTokenByHash(hashToken(newToken))?.revoked_at ?? null).toBeNull();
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
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const remote = session.agents[0];
    if (!remote) throw new Error("missing agent");
    remote.status = "error";
    remote.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    remote.updatedAt = "2026-11-23T00:00:01.000Z";
    remote.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => desk.store.getStageRun(runId)?.candidate_index === 1);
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
    expect(desk.store.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.getStageRun(runId)?.candidate_index).toBe(1);
    expect(desk.store.getTask(taskId)?.workflow_state).not.toBe("failed");
    remote.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    remote.updatedAt = "2026-11-23T00:00:03.000Z";
    remote.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => desk.store.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    expect(desk.store.getStageRun(runId)?.candidate_index).toBe(1);
    expect(desk.store.getStageRun(runId)?.error ?? "").toContain("429");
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
    desk.store.insertExternalEvent({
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
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      expect(desk.store.listStageRuns(taskId)[0]?.status).toBe("starting");
      expect(desk.store.getExternalEvent("evt_launch")?.start_status).toBe("launching");
      releaseCreate();
      await until(() => desk.store.getTask(taskId)?.workflow_state === "failed");
      const after = desk.store.getExternalEvent("evt_launch");
      expect(after?.start_status).toBe("failed");
      expect(after?.error ?? "").toContain("remote rejected");
      expect(after?.error ?? "").not.toContain("folio_run_");
    } finally {
      releaseCreate();
      await engine.close();
    }
  });

  it("requires the current attempt on approve and reject, including when there is no run", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "版本", null, 0);
    const templateId = await makeTemplate(desk, auth, [stage("人工", "human_only", 0, [])]);
    const taskId = await makeTask(desk, auth, project, "重开", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const old = desk.store.getTask(taskId);
    const url = `/api/tasks/${taskId}/stages/${old?.current_stage_id}`;
    expect((await json(desk, auth, "POST", `${url}/reject`, { reason: "重来", expectedRunId: old?.current_run_id })).status).toBe(200);
    const fresh = desk.store.getTask(taskId);
    expect(fresh?.current_run_id).toBeTruthy();
    expect(fresh?.current_run_id).not.toBe(old?.current_run_id);
    const stale = await json(desk, auth, "POST", `${url}/approve`, { summary: "旧审批", expectedRunId: old?.current_run_id });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("stale_run");
    const omitted = await json(desk, auth, "POST", `${url}/approve`, { summary: "没带版本" });
    expect(omitted.status).toBe(400);
    expect(await errorCode(omitted)).toBe("expected_run_required");
    expect(desk.store.getTask(taskId)?.status).not.toBe("done");
    expect((await json(desk, auth, "POST", `${url}/approve`, { summary: "新审批", expectedRunId: fresh?.current_run_id })).status).toBe(200);
    expect(desk.store.getTask(taskId)?.status).toBe("done");

    const parkedId = await makeTask(desk, auth, project, "没有运行", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${parkedId}/start`, {})).status).toBe(200);
    const parked = desk.store.getTask(parkedId);
    const parkedUrl = `/api/tasks/${parkedId}/stages/${parked?.current_stage_id}`;
    desk.store.updateTask(parkedId, { current_run_id: null, workflow_state: "waiting_dependencies", updated_at: new Date().toISOString() });
    const oldWhileEmpty = await json(desk, auth, "POST", `${parkedUrl}/reject`, { reason: "旧指针", expectedRunId: parked?.current_run_id });
    expect(oldWhileEmpty.status).toBe(409);
    expect(await errorCode(oldWhileEmpty)).toBe("stale_run");
    const empty = await json(desk, auth, "POST", `${parkedUrl}/reject`, { reason: "明确没有运行", expectedRunId: null });
    expect(empty.status).not.toBe(400);
    expect(await errorCode(empty)).not.toBe("stale_run");
  });

  it("calls stage tools without tools/list and does not fall back when discovery returns 503", async () => {
    const down: ToolEnv = {
      base: "http://folio.test",
      token: "folio_run_down",
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    };
    let listed: string | null = null;
    await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }), (payload) => {
      listed = payload;
    }, down);
    expect(listed ?? "").not.toContain("submit_for_review");
    expect(listed ?? "").not.toContain("taskId");
    expect(JSON.parse(listed ?? "{}")).toMatchObject({ error: { code: -32000 } });

    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "stdio", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "直接调用", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    let failList = false;
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        if (failList && request.method === "POST" && new URL(request.url).pathname === "/api/agent/v1/mcp") {
          const message = await request.clone().json() as { method?: string };
          if (message.method === "tools/list") return new Response("unavailable", { status: 503 });
        }
        return desk.app.fetch(request);
      },
    });
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`,
          FOLIO_TOKEN: runToken,
          DESK_URL: "http://127.0.0.1:1",
          DESK_TOKEN: "unused",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      try {
        const lines = createInterface({ input: live.stdout });
        let id = 0;
        const call = async (method: string, params?: unknown) => {
          const pending = once(lines, "line");
          live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: method === "notifications/initialized" ? undefined : ++id, method, params })}\n`);
          if (method === "notifications/initialized") return null;
          return JSON.parse(String((await pending)[0])) as {
            error?: { message?: string };
            result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> };
          };
        };
        expect((await call("initialize", { protocolVersion: "2025-03-26" }))?.result).toBeTruthy();
        await call("notifications/initialized");
        const artifact = await call("tools/call", { name: "add_artifact", arguments: { label: "direct", href: "https://example.test/direct" } });
        const context = await call("tools/call", { name: "get_task_context", arguments: {} });
        expect(artifact?.result?.isError).not.toBe(true);
        expect(artifact?.result?.content?.[0]?.text ?? "").toContain("direct");
        expect(context?.result?.isError).not.toBe(true);
        expect(context?.result?.content?.[0]?.text ?? "").toContain(taskId);
        failList = true;
        const failed = await call("tools/list");
        expect(JSON.stringify(failed)).not.toContain("submit_for_review");
        expect(failed?.error?.message ?? failed?.result?.content?.[0]?.text ?? "").toContain("暂时不可用");
        expect(failed?.result?.tools).toBeUndefined();
      } finally {
        live.kill();
      }
    } finally {
      server.close();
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
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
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
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: "prior-turn" });
    await until(() => blockedReplacement && Boolean(desk.store.getStageRun(runId)?.pending_switch_json));
    const seeded = [{ fromProvider: "seed/old", toProvider: "omp/first", reason: "earlier", switchedAt: "2000-01-01T00:00:00.000Z", mode: "in_place" }];
    desk.store.updateStageRun(runId, { fallback_history_json: JSON.stringify(seeded), updated_at: new Date().toISOString() });
    expect(JSON.parse(desk.store.getStageRun(runId)?.pending_switch_json ?? "{}").targetCandidateIndex).toBe(1);
    expect(session.agents).toHaveLength(1);
    await desk.engine.close();
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0, directoryRetryMs: 5, missingStartRetries: 2 });
    try {
      await engine.start();
      await until(() => buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "needs_check"));
      const saved = desk.store.getStageRun(runId);
      expect(desk.store.getTask(taskId)?.current_run_id).toBe(runId);
      expect(desk.store.listStageRuns(taskId)).toHaveLength(1);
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
      const replacement = desk.store.getTask(taskId)!.current_run_id!;
      expect(replacement).not.toBe(runId);
      expect(desk.store.getStageRun(runId)?.status).toBe("rejected");
      expect(session.creates.at(-1)?.options.provider).toBe("omp/first");
      expect(desk.store.getStageRun(replacement)).toMatchObject({ status: "running", candidate_index: 0, provider: "omp/first" });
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
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const remote = session.agents[0];
    if (!remote) throw new Error("missing agent");
    remote.status = "error";
    remote.activeTurn = { turnId: "old-turn", startedAt: "2026-11-24T00:00:00.000Z" };
    remote.updatedAt = "2026-11-24T00:00:01.000Z";
    remote.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => desk.store.getStageRun(runId)?.candidate_index === 1);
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
    expect(desk.store.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.getStageRun(runId)?.candidate_index).toBe(1);
    expect(desk.store.getTask(taskId)?.workflow_state).not.toBe("failed");
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: null });
    await until(() => desk.store.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    expect(desk.store.getStageRun(runId)?.candidate_index).toBe(1);
    expect(desk.store.getStageRun(runId)?.error ?? "").toContain("429");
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
    desk.store.insertExternalEvent({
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
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      await until(() => session.creates.length === 1);
      expect(desk.store.getExternalEvent("evt_deliver_first")?.start_status).toBe("launching");
      const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "先交付" }),
      });
      expect(delivered.status).toBe(200);
      expect(desk.store.listStageRuns(taskId)[0]?.status).toBe("delivered");
      expect(desk.store.getExternalEvent("evt_deliver_first")?.start_status).toBe("started");
      releaseCreate();
      await until(() => desk.store.listActivity(taskId).some((row) => row.kind === "orphan_agent"));
      expect(desk.store.getExternalEvent("evt_deliver_first")?.start_status).toBe("started");
      expect(desk.store.listStageRuns(taskId)[0]?.status).toBe("delivered");
    } finally {
      releaseCreate();
      await engine.close();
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
    const before = desk.store.getTask(taskId);
    const stageUrl = `/api/tasks/${taskId}/stages/${before?.current_stage_id}`;
    expect((await json(desk, auth, "POST", `${stageUrl}/reject`, { reason: "重开", expectedRunId: before?.current_run_id })).status).toBe(200);
    const fresh = desk.store.getTask(taskId);
    expect(fresh?.current_run_id).toBeTruthy();
    expect(fresh?.current_run_id).not.toBe(before?.current_run_id);
    const missing = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, {});
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("expected_run_required");
    const stale = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: before?.current_run_id });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("stale_run");
    expect(desk.store.getTask(taskId)?.status).not.toBe("done");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: fresh?.current_run_id })).status).toBe(200);
    expect(desk.store.getStageRun(fresh?.current_run_id ?? "")?.status).toBe("delivered");
    expect(desk.store.getTask(taskId)?.status).toBe("done");
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("completed");

    const plain = await makeTask(desk, auth, project, "无流程", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${plain}/accept`, {})).status).toBe(200);
    expect(desk.store.getTask(plain)?.status).toBe("done");
  });

  it("falls desk artifact tools back to REST when MCP is down and keeps run tokens on MCP", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "降级", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "阶段令牌", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    expect(identity.status).toBe(201);
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const minted = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "工人", scope: "task_worker" });
    expect(minted.status).toBe(201);
    const deskToken = ((await minted.json()) as { secret: string }).secret;
    expect(deskToken.startsWith("desk_")).toBe(true);
    const owned = await makeTask(desk, auth, project, "工人的任务", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${owned}`, { ownerType: "agent", ownerName: "工人", ownerAgentKey: agentKey })).status).toBe(200);
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/api/agent/v1/mcp") return new Response("unavailable", { status: 503 });
        return desk.app.fetch(request);
      },
    });
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const base = `http://127.0.0.1:${address.port}`;
      const talk = async (token: string, calls: Array<{ method: string; params?: unknown }>) => {
        const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            FOLIO_BASE_URL: base,
            FOLIO_TOKEN: token,
            DESK_URL: "http://127.0.0.1:1",
            DESK_TOKEN: "unused",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        try {
          const lines = createInterface({ input: live.stdout });
          let id = 0;
          const sent: Array<{ error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> } }> = [];
          for (const item of calls) {
            const pending = once(lines, "line");
            live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: item.method === "notifications/initialized" ? undefined : ++id, method: item.method, params: item.params })}\n`);
            if (item.method === "notifications/initialized") continue;
            sent.push(JSON.parse(String((await pending)[0])) as (typeof sent)[number]);
          }
          return sent;
        } finally {
          live.kill();
        }
      };
      const deskCalls = await talk(deskToken, [
        { method: "initialize", params: { protocolVersion: "2025-03-26" } },
        { method: "notifications/initialized" },
        { method: "tools/list" },
        { method: "tools/call", params: { name: "add_artifact", arguments: { taskId: owned, label: "降级产物", href: "https://example.test/fallback" } } },
      ]);
      const listed = deskCalls[1]?.result?.tools?.map((tool) => tool.name) ?? [];
      expect(listed).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
      expect(deskCalls[2]?.result?.isError).not.toBe(true);
      expect(desk.store.listArtifacts(owned).some((row) => row.label === "降级产物")).toBe(true);
      const runCalls = await talk(runToken, [
        { method: "initialize", params: { protocolVersion: "2025-03-26" } },
        { method: "notifications/initialized" },
        { method: "tools/list" },
        { method: "tools/call", params: { name: "add_artifact", arguments: { label: "不该降级", href: "https://example.test/run" } } },
      ]);
      expect(JSON.stringify(runCalls[1])).not.toContain("submit_for_review");
      expect(runCalls[1]?.error?.message ?? "").toContain("暂时不可用");
      expect(runCalls[1]?.result?.tools).toBeUndefined();
      expect(runCalls[2]?.result?.isError).toBe(true);
      expect(desk.store.listArtifacts(taskId).some((row) => row.label === "不该降级")).toBe(false);
    } finally {
      server.close();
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
    const engine = new WorkflowEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, { timerPollMs: 0, directoryRetryMs: 5 });
    try {
      await engine.start();
      await until(() => hidden.desk.store.getStageRun(hidden.runId)?.candidate_index === 1 && hidden.desk.store.getStageRun(hidden.runId)?.status === "running");
      const first = hidden.requests[0];
      const token = first?.env?.FOLIO_TOKEN ?? "";
      const nonce = first?.labels?.["folio.spawn_nonce"] ?? "";
      expect(hidden.requests).toHaveLength(1);
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.paseo_agent_id).toBe(hidden.hiddenId);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.pending_switch_json).toBeNull();
      expect(hidden.desk.store.activeRunTokens(hidden.runId)).toHaveLength(1);
      expect(hidden.desk.store.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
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
    hidden.session.listAgents = async () => {
      const visible = await list();
      reads += 1;
      return reads <= 3 ? visible.filter((agent) => agent.id !== hidden.hiddenId) : visible;
    };
    const engine = new WorkflowEngine(hidden.desk.store, hidden.desk.bridge, "http://folio.test", 30, {
      timerPollMs: 0,
      directoryRetryMs: 5,
      missingStartRetries: 3,
    });
    try {
      await engine.start();
      await until(() => {
        const run = hidden.desk.store.getStageRun(hidden.runId);
        return run?.status === "starting"
          && !run.paseo_agent_id
          && buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.reason === "needs_check");
      });
      const token = hidden.requests[0]?.env?.FOLIO_TOKEN ?? "";
      const nonce = hidden.requests[0]?.labels?.["folio.spawn_nonce"] ?? "";
      expect(reads).toBe(3);
      expect(hidden.requests).toHaveLength(1);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.pending_switch_json).toContain("\"targetCandidateIndex\":1");
      expect(hidden.desk.store.activeRunTokens(hidden.runId)).toHaveLength(1);
      expect(hidden.desk.store.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
      hidden.session.listAgents = list;
      hidden.session.emitAgents();
      await until(() => hidden.desk.store.getStageRun(hidden.runId)?.status === "running" && hidden.desk.store.getStageRun(hidden.runId)?.candidate_index === 1);
      expect(hidden.requests).toHaveLength(1);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.paseo_agent_id).toBe(hidden.hiddenId);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.spawn_nonce).toBe(nonce);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.pending_switch_json).toBeNull();
      expect(hidden.desk.store.findRunTokenByHash(hashToken(token))?.revoked_at ?? null).toBeNull();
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
      expect(hidden.desk.store.getStageRun(hidden.runId)?.status).toBe("starting");
      expect(hidden.desk.store.findRunTokenByHash(hashToken(originalToken))?.revoked_at ?? null).toBeNull();
      const current = hidden.desk.store.getStageRun(hidden.runId)!;
      await engine.rejectStage(hidden.taskId, current.task_stage_id, { kind: "human", name: "验收人" }, {
        reason: "核实远端后打回重做",
        expectedRunId: current.id,
      });
      const replacement = hidden.desk.store.getTask(hidden.taskId)!.current_run_id!;
      expect(replacement).not.toBe(hidden.runId);
      expect(hidden.desk.store.getStageRun(hidden.runId)?.status).toBe("rejected");
      await until(() => hidden.requests.length >= 2 && hidden.desk.store.getStageRun(replacement)?.status === "running");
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
      expect(hidden.desk.store.getStageRun(replacement)?.paseo_agent_id).not.toBe(hidden.hiddenId);
      expect(hidden.desk.store.getStageRun(replacement)?.candidate_index).toBe(0);
      expect(hidden.desk.store.getStageRun(replacement)?.spawn_nonce).toBe(nonce);
      expect(hidden.desk.store.findRunTokenByHash(hashToken(originalToken))).toBeNull();
      expect(hidden.desk.store.activeRunTokens(hidden.runId)).toHaveLength(0);
      expect(hidden.desk.store.activeRunTokens(replacement)).toHaveLength(1);
      expect(hidden.desk.store.findRunTokenByHash(hashToken(latest?.env?.FOLIO_TOKEN ?? ""))?.revoked_at ?? null).toBeNull();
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

  it("keeps a delivered autoStart as started when the next stage create is rejected", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "后继失败", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("一", "agent", 0, ["omp/one"]), stage("二", "agent", 1, ["omp/two"])]);
    const taskId = await makeTask(desk, auth, project, "首段已交付", templateId);
    desk.store.insertExternalEvent({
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
      created_at: "2001-01-01T00:00:00.000Z",
    });
    await desk.engine.close();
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
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      await until(() => session.creates.length === 1);
      expect(desk.store.getExternalEvent("evt_i6_phase")?.start_status).toBe("launching");
      const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "首段真实交付" }),
      });
      expect(delivered.status).toBe(200);
      expect(desk.store.listStageRuns(taskId).map((row) => row.status)).toEqual(["delivered", "error"]);
      releaseFirst();
      await until(() => desk.store.listActivity(taskId).some((row) => row.kind === "orphan_agent"));
      const event = desk.store.getExternalEvent("evt_i6_phase");
      expect(event?.start_status).toBe("started");
      expect(event?.error ?? null).toBeNull();
    } finally {
      releaseFirst();
      await engine.close();
    }
  });

  it("does not repeat a desk write when MCP already committed and the gateway returns 504", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "不确定写入", null, 0);
    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    expect(identity.status).toBe(201);
    const agentKey = requiredString(objectField(await identity.json(), "identity"), "agentKey");
    const minted = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "工人", scope: "task_worker" });
    expect(minted.status).toBe(201);
    const token = requiredString(await minted.json(), "secret");
    const taskId = await makeTask(desk, auth, project, "网关 504", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { ownerType: "agent", ownerName: "工人", ownerAgentKey: agentKey })).status).toBe(200);
    const invoke = async (env: ToolEnv, method: string, params?: unknown) => {
      let reply = "{}";
      await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), (value) => {
        reply = value;
      }, env);
      return toolReply(reply);
    };
    const lost: ToolEnv = {
      base: "http://localhost",
      token,
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const route = new URL(request.url).pathname;
        const method = objectField(await request.clone().json(), "method");
        const result = await desk.app.fetch(request);
        if (method === "tools/call" && route.endsWith("/mcp")) {
          expect(objectField(objectField(await result.json(), "result"), "isError")).not.toBe(true);
          return new Response("gateway timeout", { status: 504 });
        }
        return result;
      },
    };
    const listed = await invoke(lost, "tools/list");
    expect(listed.result?.tools?.some((tool) => tool.name === "add_artifact")).toBe(true);
    const artifact = await invoke(lost, "tools/call", { name: "add_artifact", arguments: { taskId, label: "只写一次", href: "https://example.test/once" } });
    expect(artifact.result?.isError).toBe(true);
    expect(desk.store.listArtifacts(taskId).filter((row) => row.label === "只写一次")).toHaveLength(1);

    const legacyIdentity = await json(desk, auth, "POST", "/api/identities", { displayName: "降级工人" });
    expect(legacyIdentity.status).toBe(201);
    const legacyKey = requiredString(objectField(await legacyIdentity.json(), "identity"), "agentKey");
    const legacyMinted = await json(desk, auth, "POST", "/api/tokens", { agentKey: legacyKey, name: "降级工人", scope: "task_worker" });
    expect(legacyMinted.status).toBe(201);
    const legacyToken = requiredString(await legacyMinted.json(), "secret");
    const legacyTask = await makeTask(desk, auth, project, "目录 503", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${legacyTask}`, { ownerType: "agent", ownerName: "降级工人", ownerAgentKey: legacyKey })).status).toBe(200);
    const down: ToolEnv = {
      base: "http://localhost",
      token: legacyToken,
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname === "/api/agent/v1/mcp") return new Response("unavailable", { status: 503 });
        return desk.app.fetch(request);
      },
    };
    const legacyList = await invoke(down, "tools/list");
    expect(legacyList.result?.tools?.map((tool) => tool.name)).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
    const legacyArtifact = await invoke(down, "tools/call", { name: "add_artifact", arguments: { taskId: legacyTask, label: "降级一次", href: "https://example.test/legacy" } });
    expect(legacyArtifact.result?.isError).not.toBe(true);
    expect(desk.store.listArtifacts(legacyTask).filter((row) => row.label === "降级一次")).toHaveLength(1);
  });

  it("refuses a second reject while the fresh attempt's createAgent receipt is still pending", async () => {
    const hidden = await bootHiddenReplacement(false);
    const list = hidden.session.listAgents.bind(hidden.session);
    let reads = 0;
    hidden.session.listAgents = async () => {
      const visible = await list();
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
        const run = hidden.desk.store.getStageRun(hidden.runId);
        return Boolean(run && run.status === "starting" && run.unreconciled_nonce != null && run.unreconciled_nonce === run.spawn_nonce);
      });
      expect(buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.reason === "needs_check")).toBe(true);
      hidden.session.listAgents = list;
      hidden.session.emitAgents();
      await until(() => hidden.desk.store.getStageRun(hidden.runId)?.status === "running");
      expect(hidden.desk.store.getStageRun(hidden.runId)?.unreconciled_nonce ?? null).toBeNull();
      const oldToken = hidden.requests[0]?.env?.FOLIO_TOKEN ?? "";
      const delivered = await hidden.desk.app.request(`http://localhost/api/agent/v1/tasks/${hidden.taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "旧 attempt 由订阅认领后交付" }),
      });
      expect(delivered.status).toBe(200);
      const stageId = hidden.desk.store.getTask(hidden.taskId)?.current_stage_id ?? "";
      const deliveredRunId = hidden.desk.store.getTask(hidden.taskId)?.current_run_id ?? "";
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
      const freshId = hidden.desk.store.getTask(hidden.taskId)?.current_run_id ?? "";
      const freshRun = hidden.desk.store.getStageRun(freshId);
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
      expect(hidden.desk.store.getStageRun(freshId)?.status).toBe("starting");
      expect(buildInbox(hidden.desk.store).some((item) => item.taskId === hidden.taskId && item.detail.includes("对账"))).toBe(false);
      const freshToken = hidden.session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
      releaseFresh();
      await rejecting;
      await until(() => hidden.desk.store.getStageRun(freshId)?.status === "running");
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
      const run = desk.store.getStageRun(desk.store.getTask(taskId)?.current_run_id ?? "");
      return session.creates.length === 1 && run?.status === "running" && Boolean(run.spawn_nonce);
    });
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const nonce = desk.store.getStageRun(runId)?.spawn_nonce ?? "";
    const oldToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    desk.store.updateStageRun(runId, {
      status: "starting",
      paseo_agent_id: null,
      paseo_agent_title: null,
      unreconciled_nonce: nonce,
      updated_at: new Date().toISOString(),
    });
    session.agents = [];
    const before = session.creates.length;
    const stageId = desk.store.getStageRun(runId)!.task_stage_id;
    const route = `/api/tasks/${taskId}/stages/${stageId}/reject`;
    const denied = await json(desk, auth, "POST", route, { expectedRunId: runId, reason: " " });
    expect(denied.status).toBe(400);
    expect(await errorCode(denied)).toBe("bad_field");
    expect(session.creates).toHaveLength(before);
    expect(desk.store.getStageRun(runId)?.status).toBe("starting");
    expect(desk.store.findRunTokenByHash(hashToken(oldToken))?.revoked_at ?? null).toBeNull();
    const stale = await json(desk, auth, "POST", route, {
      reason: "旧运行需要重做",
      expectedRunId: `${runId}x`,
    });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("stale_run");
    expect(session.creates).toHaveLength(before);
    expect(desk.store.findRunTokenByHash(hashToken(oldToken))?.revoked_at ?? null).toBeNull();
    const rejected = await json(desk, auth, "POST", route, {
      reason: "确认远端未启动，打回重做",
      expectedRunId: runId,
    });
    expect(rejected.status).toBe(200);
    expect(desk.store.getStageRun(runId)?.status).toBe("rejected");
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
      const current = desk.store.getTask(taskId)?.current_run_id ?? "";
      return current !== runId && desk.store.getStageRun(current)?.status === "running";
    });
    const again = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${newToken}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "打回重做后的新令牌" }),
    });
    expect(again.status).toBe(200);
    expect(session.creates).toHaveLength(before + 1);
  });
});

function objectField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  return Reflect.get(value, key);
}

function requiredString(value: unknown, key: string): string {
  const field = objectField(value, key);
  if (typeof field !== "string" || !field) throw new Error(`missing ${key}`);
  return field;
}

function toolReply(raw: string): { result?: { tools?: Array<{ name: string }>; isError?: boolean } } {
  const result = objectField(JSON.parse(raw) as unknown, "result");
  if (!result || typeof result !== "object") return {};
  const toolsRaw = objectField(result, "tools");
  const tools = Array.isArray(toolsRaw)
    ? toolsRaw.flatMap((tool) => {
        const name = objectField(tool, "name");
        return typeof name === "string" ? [{ name }] : [];
      })
    : undefined;
  const isError = objectField(result, "isError") === true;
  return { result: { ...(tools ? { tools } : {}), ...(isError ? { isError } : {}) } };
}

async function boot(session: FakeSession): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-m2signoff2-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}),
    maxConcurrency,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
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

async function bootHiddenReplacement(isolate: boolean): Promise<{
  desk: OpenedDesk & { root: string; passphrase: string };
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
  const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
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

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, ...(templateId ? { templateId } : {}) });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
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
