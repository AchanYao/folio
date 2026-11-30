import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  AgentConfigApplyRequestMessageSchema,
  CreateAgentRequestMessageSchema,
  SetAgentModelRequestMessageSchema,
  SetAgentThinkingRequestMessageSchema,
} from "@getpaseo/protocol/messages";
import {
  ScheduleCreateRequestSchema,
  ScheduleDeleteRequestSchema,
  ScheduleInspectRequestSchema,
  ScheduleListRequestSchema,
  ScheduleLogsRequestSchema,
  SchedulePauseRequestSchema,
  ScheduleResumeRequestSchema,
  ScheduleRunOnceRequestSchema,
  ScheduleUpdateRequestSchema,
} from "@getpaseo/protocol/schedule/rpc-schemas";
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";
import { truncateUtf16 } from "../server/domain/task-history.js";
type Host = { url: string; inbound: Array<Record<string, unknown>>; close: () => Promise<void> };

const sessions: DeskSession[] = [];

afterEach(async () => {
  while (sessions.length) {
    const session = sessions.shift();
    if (session) await session.close().catch(() => undefined);
  }
});

describe("locked Paseo SDK wire contract", () => {
  it("sends a schema-valid create and keeps null mode fields off the apply and fallback model calls", async () => {
    const modern = await host(true);
    const legacy = await host(false);
    const modernSession = open(modern.url);
    await modernSession.connect();
    const title = truncateUtf16(`[tsk_contract] 阶段 ${"标题🚀".repeat(40)}`, 180);
    const created = await modernSession.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title,
      prompt: "请交付",
      modeId: null,
      thinkingOptionId: null,
      idempotencyKey: "run_contract",
      labels: { "folio.run_id": "run_contract", "folio.task_id": "tsk_contract" },
      env: { FOLIO_TOKEN: "folio_run_contract", FOLIO_TASK_ID: "tsk_contract" },
      mcpServers: { folio: { type: "http", url: "http://folio.test/api/agent/v1/mcp", headers: { Authorization: "Bearer folio_run_contract" } } },
      toolPolicy: { preapproved: [{ kind: "mcp", server: "folio", tool: "deliver_stage" }] },
      worktree: { mode: "branch-off", newBranch: "folio/contract-s1-a1" },
    });
    expect(created.agentId).toBe("agt_contract");
    const create = message(modern.inbound, "create_agent_request");
    const parsed = CreateAgentRequestMessageSchema.safeParse(create);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.config.title).toBe(title);
    expect(parsed.data.config.title?.length ?? 999).toBeLessThanOrEqual(180);
    expect(parsed.data.labels?.["folio.run_id"]).toBe("run_contract");
    expect(parsed.data.env?.FOLIO_TASK_ID).toBe("tsk_contract");
    expect(parsed.data.config.mcpServers?.folio).toMatchObject({ type: "http" });
    expect(parsed.data.config.toolPolicy).toMatchObject({ preapproved: [{ tool: "deliver_stage" }] });
    expect(parsed.data.worktree).toEqual({ mode: "branch-off", newBranch: "folio/contract-s1-a1" });

    await modernSession.switchAgentModel("agt_contract", {
      provider: "omp/viate/grok-4.7",
      modeId: null,
      thinkingOptionId: null,
    });
    const applied = message(modern.inbound, "agent.config.apply.request");
    const applyParsed = AgentConfigApplyRequestMessageSchema.safeParse(applied);
    expect(applyParsed.success).toBe(true);
    if (!applyParsed.success) return;
    expect(applyParsed.data.config).toEqual({ modelId: "viate/grok-4.7" });
    expect(modern.inbound.some((item) => item.type === "set_agent_thinking_request")).toBe(false);

    const fallback = open(legacy.url);
    await fallback.connect();
    await fallback.switchAgentModel("agt_contract", {
      provider: "omp/cursor/grok-4.7",
      modeId: null,
      thinkingOptionId: null,
    });
    const modelCall = message(legacy.inbound, "set_agent_model_request");
    expect(SetAgentModelRequestMessageSchema.safeParse(modelCall).success).toBe(true);
    expect(modelCall.modelId).toBe("cursor/grok-4.7");
    expect(legacy.inbound.some((item) => item.type === "set_agent_thinking_request" || item.type === "set_agent_mode_request")).toBe(false);
    expect(SetAgentThinkingRequestMessageSchema.safeParse({
      type: "set_agent_thinking_request",
      agentId: "agt_contract",
      thinkingOptionId: null,
      requestId: "req_null_kept",
    }).success).toBe(true);
    await modernSession.close();
    await fallback.close();
    await modern.close();
    await legacy.close();
  });

  it("places a create on an existing workspace and rejects workspaceId together with a new worktree", async () => {
    const modern = await host(true);
    const session = open(modern.url);
    await session.connect();
    await expect(session.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title: "冲突",
      prompt: "不要",
      workspaceId: "ws_contract",
      worktree: { mode: "branch-off", newBranch: "folio/nope" },
    })).rejects.toThrow(/workspaceId/);
    expect(modern.inbound.some((item) => item.type === "create_agent_request" || item.type === "fetch_workspaces_request")).toBe(false);

    const created = await session.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title: "复用",
      prompt: "请交付",
      workspaceId: "ws_contract",
    });
    expect(created.workspaceId).toBe("ws_contract");
    expect(created.cwd).toBe("/work/app/.paseo/worktrees/folio");
    const fetched = modern.inbound.findIndex((item) => item.type === "fetch_workspaces_request");
    const createdAt = modern.inbound.findIndex((item) => item.type === "create_agent_request");
    expect(fetched).toBeGreaterThanOrEqual(0);
    expect(createdAt).toBeGreaterThan(fetched);
    const message = modern.inbound[createdAt];
    expect(message?.workspaceId).toBe("ws_contract");
    expect(message?.worktree).toBeUndefined();
    const config = message?.config;
    expect(config && typeof config === "object" && "cwd" in config && config.cwd).toBe("/work/app/.paseo/worktrees/folio");
    await session.close();
    await modern.close();
  });

  it("sends schema-valid schedule rpc and reports an old daemon as unsupported", async () => {
    const modern = await scheduleHost(false);
    const session = open(modern.url);
    await session.connect();
    await expect(session.createSchedule({
      prompt: "不要注入",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "omp/viate/grok-4.7", cwd: "/work/app", mcpServers: { folio: { url: "http://folio" } } } },
    })).rejects.toThrow(/mcpServers/);
    expect(modern.inbound.some((item) => item.type === "schedule/create")).toBe(false);

    const created = await session.createSchedule({
      name: "早报",
      prompt: "汇总",
      cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
      target: {
        type: "new-agent",
        config: {
          provider: "omp/viate/grok-4.7",
          cwd: "/work/app",
          modeId: "full",
          thinkingOptionId: "high",
          isolation: "worktree",
          archiveOnFinish: true,
        },
      },
      maxRuns: 2,
      expiresAt: "2026-12-01T01:00:00.000Z",
      runOnCreate: false,
    });
    expect(created.id).toBe("sch_contract");
    const create = message(modern.inbound, "schedule/create");
    expect(ScheduleCreateRequestSchema.safeParse(create).success).toBe(true);
    expect(create.target).toMatchObject({
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", modeId: "full" },
    });
    expect(JSON.stringify(create)).not.toContain("mcpServers");

    expect((await session.listSchedules()).map((item) => item.id)).toEqual(["sch_contract"]);
    expect((await session.inspectSchedule("sch_contract")).prompt).toBe("汇总");
    expect(await session.scheduleLogs("sch_contract")).toEqual([]);
    expect((await session.pauseSchedule("sch_contract")).status).toBe("paused");
    expect((await session.resumeSchedule("sch_contract")).status).toBe("active");
    const updated = await session.updateSchedule("sch_contract", {
      prompt: "改过",
      cadence: { type: "cron", expression: "15 8 * * *", timezone: "UTC" },
      newAgentConfig: { provider: "omp/cursor/grok-4.7", cwd: "/work/other", modeId: null },
    });
    expect(updated.target).toMatchObject({ type: "new-agent", config: { provider: "omp", model: "cursor/grok-4.7" } });
    const once = await session.runScheduleOnce("sch_contract");
    expect(once.triggered).toBe(true);
    expect(once.run?.status).toBe("succeeded");
    expect(once.schedule.id).toBe("sch_contract");
    await session.deleteSchedule("sch_contract");
    expect(await session.listSchedules()).toEqual([]);

    for (const [type, schema] of [
      ["schedule/list", ScheduleListRequestSchema],
      ["schedule/inspect", ScheduleInspectRequestSchema],
      ["schedule/logs", ScheduleLogsRequestSchema],
      ["schedule/pause", SchedulePauseRequestSchema],
      ["schedule/resume", ScheduleResumeRequestSchema],
      ["schedule/update", ScheduleUpdateRequestSchema],
      ["schedule/run-once", ScheduleRunOnceRequestSchema],
      ["schedule/delete", ScheduleDeleteRequestSchema],
    ] as const) {
      expect(schema.safeParse(message(modern.inbound, type)).success, type).toBe(true);
    }

    const legacy = await scheduleHost(true);
    const old = open(legacy.url);
    await old.connect();
    await expect(old.listSchedules()).rejects.toThrow(/该宿主机版本暂不支持定时任务或该字段/);
    const broken = await scheduleHost("invalid");
    const mismatch = open(broken.url);
    await mismatch.connect();
    await expect(mismatch.listSchedules()).rejects.toThrow(/该宿主机版本暂不支持定时任务或返回了不兼容的协议格式/);
    await session.close();
    await old.close();
    await mismatch.close();
    await modern.close();
    await legacy.close();
    await broken.close();
  });
});

function open(url: string): DeskSession {
  const session = openLiveSession({ url, clientId: "folio-contract", connectTimeoutMs: 3000, reconnect: false });
  sessions.push(session);
  return session;
}

function message(inbound: Array<Record<string, unknown>>, type: string): Record<string, unknown> {
  const found = inbound.find((item) => item.type === type);
  if (!found) throw new Error(`missing ${type}`);
  return found;
}

async function host(allowApply: boolean): Promise<Host> {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "srv_folio_contract",
              features: { agentConfigApply: allowApply, creationLifecycle: false, workspaceMultiplicity: true },
            },
          },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        socket.send(JSON.stringify({
          type: "pong",
          payload: {
            requestId: payload.requestId ?? "ping",
            serverReceivedAt: Date.now(),
            serverSentAt: Date.now(),
          },
        }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const reply = (body: unknown) => {
        // Reply on a later turn. The waiter is registered before the write; this mock still
        // keeps the response off the inbound handler stack.
        setTimeout(() => socket.send(JSON.stringify(body)), 15);
      };
      if (inner.type === "create_agent_request") {
        const agent = agentSnapshot();
        if (typeof inner.workspaceId === "string") {
          agent.workspaceId = inner.workspaceId;
          agent.cwd = "/work/app/.paseo/worktrees/folio";
        }
        reply({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "agent_created",
              requestId,
              agentId: "agt_contract",
              agent,
            },
          },
        });
        return;
      }
      if (inner.type === "fetch_workspaces_request") {
        reply({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId,
              entries: [{
                id: "ws_contract",
                projectId: "prj_contract",
                projectDisplayName: "合同",
                projectRootPath: "/work/app",
                workspaceDirectory: "/work/app/.paseo/worktrees/folio",
                projectKind: "git",
                workspaceKind: "worktree",
                name: "folio",
                status: "running",
                activityAt: null,
                archivingAt: null,
                scripts: [],
              }],
              pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
            },
          },
        });
        return;
      }
      if (inner.type === "agent.config.apply.request") {
        reply({
          type: "session",
          message: {
            type: "agent.config.apply.response",
            payload: {
              requestId,
              agentId: inner.agentId,
              accepted: allowApply,
              error: allowApply ? null : "apply unavailable",
            },
          },
        });
        return;
      }
      if (inner.type === "set_agent_model_request" || inner.type === "set_agent_thinking_request" || inner.type === "set_agent_mode_request") {
        const responseType = String(inner.type).replace("_request", "_response");
        reply({
          type: "session",
          message: {
            type: responseType,
            payload: { requestId, agentId: inner.agentId, accepted: true, error: null },
          },
        });
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function agentSnapshot(): Record<string, unknown> {
  const now = "2026-11-25T00:00:00.000Z";
  return {
    id: "agt_contract",
    provider: "omp",
    cwd: "/work/app",
    model: "viate/grok-4.7",
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "contract",
  };
}

async function scheduleHost(failList: boolean | "invalid" = false): Promise<Host> {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  let alive = false;
  const schedule = {
    id: "sch_contract",
    name: "早报",
    prompt: "汇总",
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: {
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", modeId: "full" },
    },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: "2026-11-27T01:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: "2026-12-01T01:00:00.000Z",
    maxRuns: 2,
    runs: [] as Array<Record<string, unknown>>,
  };
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "status", payload: { status: "server_info", protocolVersion: 1, serverId: "srv_sched", features: {} } },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        socket.send(JSON.stringify({ type: "pong", payload: { requestId: payload.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() } }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const reply = (type: string, payload: Record<string, unknown>) => {
        // Reply on a later turn. The waiter is registered before the write; this mock still
        // keeps the response off the inbound handler stack.
        setTimeout(() => socket.send(JSON.stringify({ type: "session", message: { type, payload } })), 15);
      };
      if (inner.type === "schedule/list") {
        if (failList === "invalid") {
          reply("schedule/list/response", { requestId, error: null });
          return;
        }
        reply("schedule/list/response", {
          requestId,
          schedules: failList || !alive ? [] : [summaryOf(schedule)],
          error: failList ? "unknown message type: schedule/list" : null,
        });
        return;
      }
      if (inner.type === "schedule/create") {
        alive = true;
        schedule.prompt = String(inner.prompt);
        schedule.target = inner.target as typeof schedule.target;
        reply("schedule/create/response", { requestId, schedule: summaryOf(schedule), error: null });
        return;
      }
      if (inner.type === "schedule/inspect" || inner.type === "schedule/update") {
        if (inner.type === "schedule/update" && inner.newAgentConfig && typeof inner.newAgentConfig === "object") {
          const patch = inner.newAgentConfig as Record<string, unknown>;
          const config: Record<string, unknown> = { ...schedule.target.config };
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete config[key];
            else config[key] = value;
          }
          schedule.target = { type: "new-agent", config: config as typeof schedule.target.config };
        }
        if (typeof inner.prompt === "string") schedule.prompt = inner.prompt;
        if (inner.cadence && typeof inner.cadence === "object") schedule.cadence = inner.cadence as typeof schedule.cadence;
        reply(inner.type === "schedule/inspect" ? "schedule/inspect/response" : "schedule/update/response", {
          requestId,
          schedule,
          error: null,
        });
        return;
      }
      if (inner.type === "schedule/logs") {
        reply("schedule/logs/response", { requestId, runs: schedule.runs, error: null });
        return;
      }
      if (inner.type === "schedule/pause" || inner.type === "schedule/resume") {
        schedule.status = inner.type === "schedule/pause" ? "paused" : "active";
        reply(inner.type === "schedule/pause" ? "schedule/pause/response" : "schedule/resume/response", {
          requestId,
          schedule: summaryOf(schedule),
          error: null,
        });
        return;
      }
      if (inner.type === "schedule/run-once") {
        schedule.runs.push({
          id: "srun_contract",
          scheduledFor: "2026-11-26T01:00:00.000Z",
          startedAt: "2026-11-26T01:00:00.000Z",
          endedAt: "2026-11-26T01:00:01.000Z",
          status: "succeeded",
          agentId: null,
          workspaceId: null,
          output: "ok",
          error: null,
        });
        reply("schedule/run-once/response", { requestId, schedule, error: null });
        return;
      }
      if (inner.type === "schedule/delete") {
        alive = false;
        reply("schedule/delete/response", { requestId, scheduleId: String(inner.scheduleId), error: null });
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function summaryOf(schedule: { runs: unknown }): Record<string, unknown> {
  const { runs: _runs, ...summary } = schedule as { runs: unknown } & Record<string, unknown>;
  return summary;
}
