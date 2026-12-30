import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { FolioStore } from "../server/store/index.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { hashToken } from "../server/crypto.js";
import { createPaseoTestEngine } from "./execution-engine-fixture.js";
import type { WorkflowEngine } from "../server/domain/workflow/engine.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredMcpVersion, withStoredVersion } from "./helpers.js";

const human = { kind: "human", name: "Owner" } as const;
const STAGE_FIRST_READ = 'First read this task\'s compact stage context from Folio (get_task_context, mode: "stage"), then follow its instructions to complete the current stage.';
function reusePrompt(stageName: string, attempt: number, runId: string, inject: boolean): string {
  const header = `The task has re-entered "${stageName}" (attempt ${attempt}). Continue in this session and redo the stage using the latest task details and send-back feedback. Current run ID: ${runId}.`
    + (inject ? " When calling Folio tools, omit stageRunId to use the run bound to the current token. Do not pass the old FOLIO_STAGE_RUN_ID." : "");
  return `${header}\n\n${STAGE_FIRST_READ}`;
}
type RunningDesk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
const opened: RunningDesk[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

type Candidate = { provider: string; modeId?: string | null; thinkingOptionId?: string | null };

interface FallbackDesk {
  id: string;
  prompt: string;
  inject: boolean;
  connectionId: string;
  session: FakeSession;
  store: FolioStore;
  engine: WorkflowEngine;
  bridge: { drain: () => Promise<void> };
  template: { id: string; stages: Array<{ kind: string }> };
  current: () => StageRunRow;
  mcp: (name: string, args?: object, bearer?: string) => Promise<{ status: number; body: { result?: { isError?: boolean; content?: Array<{ text: string }> } } }>;
  patchAgent: (agentId: string, patch: Partial<NormalizedAgent>) => void;
  request: (path: string, method: string, body?: unknown) => Response | Promise<Response>;
}

async function setup(options: {
  reuse?: boolean;
  candidates?: Candidate[];
  inject?: boolean;
  prompt?: string;
  archiveAgent?: boolean;
  autoAdvance?: boolean;
} = {}) {
  const desk = await boot();
  opened.push(desk);
  const { app, store, session, engine, bridge } = desk;
  const auth = await login(app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  session.holdWaits = true;
  await bridge.watch(connectionId);
  const request = (path: string, method: string, body?: unknown) => {
    const payload = withStoredVersion(store, method, `/api${path}`, body);
    return app.request(`http://localhost/api${path}`,
      authed(auth, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }));
  };
  const inject = options.inject !== false;
  if (!inject) expect((await request(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
  const { project } = await (await request("/projects", "POST", { name: "复用", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  const prompt = options.prompt ?? "先读定稿。\nKeep this wording.";
  const candidates = options.candidates ?? [
    { provider: "omp/viate/grok-4.7" },
    { provider: "codex/gpt-6.1-sol" },
  ];
  const { template } = await (await request("/templates", "POST", {
    name: "复用", catalogConnectionId: connectionId, reuseStageAgent: options.reuse !== false,
    ...(options.archiveAgent ? { archiveAgentOnStageDeliver: true } : {}),
    stages: [
      { name: "执行", kind: "agent", promptTemplate: prompt, autoAdvance: options.autoAdvance ?? false, modelCandidates: candidates },
      { name: "检查", kind: "human_only" },
    ],
  })).json();
  const { task } = await (await request("/tasks", "POST", { title: "原任务", projectId: project.id, templateId: template.id })).json();
  const id = task.id as string;
  await engine.startWorkflow(id, human);
  const current = () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!;
  const mcp = async (name: string, args: object = {}, bearer?: string) => {
    const response = await app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${bearer ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: withStoredMcpVersion(store, name, args) } }),
    });
    return { status: response.status, body: await response.json() };
  };
  const patchAgent = (agentId: string, patch: Partial<NormalizedAgent>) => {
    session.agents = session.agents.map((agent) => agent.id === agentId ? { ...agent, ...patch } : agent);
  };
  return { ...desk, request, connectionId, id, current, mcp, patchAgent, template, prompt, inject } satisfies FallbackDesk;
}

function bearerOf(session: { creates: Array<{ options: { env?: Record<string, string> } }> }, index: number): string {
  return session.creates[index]?.options.env?.FOLIO_TOKEN ?? "";
}

function tokenRow(store: FolioStore, secret: string) {
  return store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(secret)) as { revoked_at: string | null } | undefined;
}

async function drainWaits(session: FakeSession) {
  while (session.pendingWaitCount() > 0) {
    session.releaseWait({ status: "idle", error: null, lastMessage: null });
    await setImmediate();
  }
}

function releaseQuota(session: FakeSession, usage?: { inputTokens: number; at: string }) {
  const failedAgent = session.creates.at(-1)?.agentId;
  if (failedAgent) {
    session.agents = session.agents.map((agent) => agent.id === failedAgent ? { ...agent, status: "error", activeTurn: null } : agent);
  }
  session.releaseWait({
    status: "error", error: "429 insufficient_quota", lastMessage: "跨厂输出",
    ...(usage ? { lastUsage: { inputTokens: usage.inputTokens, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 }, usageUpdatedAt: usage.at } : {}),
  });
}

async function settleSwitch(f: FallbackDesk, creates: number) {
  await expect.poll(() => f.session.creates.length).toBe(creates);
  await expect.poll(() => f.current().status).toBe("running");
}

async function deliverAndReject(f: FallbackDesk) {
  const delivered = f.current();
  await f.engine.deliverStage(f.id, delivered.id, { kind: "agent", name: "执行", stageRunId: delivered.id }, { summary: "本轮交付" });
  await drainWaits(f.session);
  await f.engine.rejectStage(f.id, delivered.task_stage_id, human, {
    reason: "请重做",
    expectedRunId: f.store.tasks.getTask(f.id)!.current_run_id,
    candidateIndex: 0,
  });
  await expect.poll(() => f.current().attempt).toBe(delivered.attempt + 1);
  return delivered;
}

it.each([true, false])("reuses the previous provider's agent after a send-back fallback (injection: %s)", async (inject) => {
  const f = await setup({ inject, prompt: "先读定稿。\nKeep this wording." });
  const started = f.current();
  const firstToken = bearerOf(f.session, 0);
  releaseQuota(f.session, inject ? { inputTokens: 50, at: "2026-12-01T10:00:00.000Z" } : undefined);
  await settleSwitch(f, 2);
  const round = f.current();
  const previous = round.paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  expect(round).toMatchObject({ id: started.id, candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous });
  expect(previous).not.toBe(started.paseo_agent_id);
  if (inject) {
    f.patchAgent(previous, { lastUsage: { inputTokens: 10, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 }, updatedAt: "2026-12-01T11:00:00.000Z" });
    f.session.emitAgents();
    await setImmediate();
  }
  const startedAt = round.started_at;
  await deliverAndReject(f);
  const again = f.current();
  expect(f.session.creates).toHaveLength(3);
  expect(again.paseo_agent_id).not.toBe(previous);
  expect(again.started_at).not.toBe(startedAt);
  const roundStartedAt = again.started_at;
  releaseQuota(f.session, inject ? { inputTokens: 30, at: "2026-12-01T12:00:00.000Z" } : undefined);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  const resumed = f.current();
  expect(f.session.creates).toHaveLength(3);
  expect(resumed).toMatchObject({
    id: again.id, status: "running", candidate_index: 1, provider: "codex/gpt-6.1-sol", started_at: roundStartedAt,
  });
  expect(resumed.fallback_history_json).toContain("\"mode\":\"respawn\"");
  expect(resumed.pending_switch_json).toBeNull();
  const text = f.session.sends.at(-1)!;
  expect(text.id).toBe(previous);
  expect(text.text).toBe(reusePrompt("执行", resumed.attempt, resumed.id, inject));
  expect(text.text).not.toMatch(/insufficient_quota|跨厂输出|先读定稿|Keep this wording|请重做/);
  const kinds = f.store.collaboration.listActivity(f.id).map((item) => item.kind);
  expect(kinds).toContain("stage_agent_reused");
  expect(kinds).toContain("model_switched");
  expect(f.store.collaboration.listActivity(f.id).find((item) => item.kind === "stage_agent_reused")?.body).toContain(previous);
  expect(f.store.collaboration.listActivity(f.id).find((item) => item.kind === "model_switched")?.body).toMatch(/沿用原阶段代理/);
  if (inject) {
    expect(tokenRow(f.store, firstToken)?.revoked_at).toBeTruthy();
    expect((await f.mcp("get_task_context", { mode: "stage" }, firstToken)).status).toBe(401);
    expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).body.result.isError).not.toBe(true);
    const context = JSON.parse((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).body.result.content[0].text);
    expect(context).toMatchObject({
      rejection: { reason: "请重做" },
      currentStage: { promptTemplateInPrompt: true, promptTemplateLength: f.prompt.length },
      handoff: { kind: "model_switch_respawn", fromProvider: "omp/viate/grok-4.7", toProvider: "codex/gpt-6.1-sol", previousAgentId: again.paseo_agent_id, reason: "429 insufficient_quota", lastMessage: "跨厂输出" },
      currentRun: { id: resumed.id, provider: "codex/gpt-6.1-sol", candidateIndex: 1 },
    });
    expect(context.currentStage).not.toHaveProperty("promptTemplate");
    expect(JSON.stringify(context.handoff)).not.toMatch(/folio_run_|desk_/);
    await expect.poll(() => f.current().usage_json ?? "").toContain("30");
    f.patchAgent(previous, { lastUsage: { inputTokens: 26, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: 12, contextWindowMaxTokens: 100 }, updatedAt: "2026-12-01T13:00:00.000Z" });
    f.session.emitAgents();
    const detail = await (await f.request(`/tasks/${f.id}`, "GET")).json();
    await expect.poll(async () => (await (await f.request(`/tasks/${f.id}`, "GET")).json()).costSummary.inputTokens).toBe(50 + 10 + 30 + (26 - 10));
    expect((await (await f.request(`/tasks/${f.id}`, "GET")).json()).runs.find((item: { id: string }) => item.id === resumed.id).usage.inputTokens).toBe(30 + 16);
    expect(detail.runs.find((item: { id: string }) => item.id === round.id).usage.inputTokens).toBe(60);
    const delivered = await f.mcp("deliver_stage", { summary: "续用后交付" }, previousToken);
    expect(delivered.body.result?.isError).not.toBe(true);
  } else {
    expect(text.text).not.toMatch(/deliver_stage|FOLIO_STAGE_RUN_ID|folio_run_|desk_/);
    const issued = await (await f.request("/tokens", "POST", { name: "首读" })).json() as { secret: string };
    const context = JSON.parse((await f.mcp("get_task_context", { taskId: f.id, mode: "stage" }, issued.secret)).body.result.content[0].text);
    expect(context.handoff).toMatchObject({ toProvider: "codex/gpt-6.1-sol", reason: "429 insufficient_quota" });
    expect(context.rejection.reason).toBe("请重做");
    await f.engine.deliverStage(f.id, resumed.id, human, { summary: "续用后交付" });
  }
  expect(f.store.runs.getStageRun(resumed.id)?.delivery_summary).toBe("续用后交付");
});

it("reuses the earlier provider after a multi-hop fallback", async () => {
  const f = await setup({ candidates: [
    { provider: "omp/viate/grok-4.7" },
    { provider: "antigravity/gemini-4-neon" },
    { provider: "codex/gpt-6.1-sol" },
  ] });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  releaseQuota(f.session);
  await settleSwitch(f, 3);
  const previous = f.current().paseo_agent_id!;
  expect(f.current().provider).toBe("codex/gpt-6.1-sol");
  await deliverAndReject(f);
  expect(f.session.creates).toHaveLength(4);
  releaseQuota(f.session);
  await settleSwitch(f, 5);
  expect(f.current().provider).toBe("antigravity/gemini-4-neon");
  expect(f.current().paseo_agent_id).not.toBe(previous);
  releaseQuota(f.session);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(5);
  expect(f.current()).toMatchObject({ provider: "codex/gpt-6.1-sol", candidate_index: 2, status: "running" });
  expect(f.session.sends.at(-1)?.id).toBe(previous);
});

it.each(["applied", "rejected", "unchanged"] as const)("rechecks a same-family model change before fallback reuse: %s", async (result) => {
  const f = await setup({ candidates: [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol", modeId: "default" }] });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  f.patchAgent(previous, { provider: "codex/old", modeId: "legacy" });
  const switching = vi.spyOn(f.session, "switchAgentModel");
  if (result === "applied") switching.mockImplementationOnce(async () => {
    f.patchAgent(previous, { provider: "codex/gpt-6.1-sol", modeId: "default" });
  });
  if (result === "rejected") f.session.failSwitch = true;
  releaseQuota(f.session);
  if (result === "applied") {
    await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
    expect(f.session.creates).toHaveLength(3);
    expect(switching).toHaveBeenCalledWith(previous, { provider: "codex/gpt-6.1-sol", modeId: "default", thinkingOptionId: null });
  } else {
    await settleSwitch(f, 4);
    expect(f.current().paseo_agent_id).not.toBe(previous);
    expect(f.store.collaboration.listActivity(f.id).at(-1)?.kind === "model_switched" || f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(true);
    const skipped = f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]!;
    expect(skipped.body).toMatch(result === "rejected" ? /switch failed/ : /宿主机未应用本轮模型设置/);
    if (f.inject) expect(tokenRow(f.store, bearerOf(f.session, 1))?.revoked_at).toBeTruthy();
  }
});

it.each([
  ["archived", { archivedAt: "2026-01-01T00:00:00.000Z" }, "代理已归档"],
  ["permission", { pendingPermissions: [{ id: "approval", title: null, description: null, name: "approval", kind: "approval" as const }] }, "代理有待批权限"],
  ["closed", { status: "closed" as const, resumable: false }, "原会话不可续用"],
  ["workspace", { workspaceId: "somewhere-else" }, "原代理不在目标工作区"],
] as const)("creates a replacement when the previous agent is %s", async (_name, patch, reason) => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  await deliverAndReject(f);
  f.patchAgent(previous, patch as Partial<NormalizedAgent>);
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain(reason);
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(401);
  expect((await f.mcp("deliver_stage", { summary: "新会话交付" }, bearerOf(f.session, 3))).body.result?.isError).not.toBe(true);
});

it("creates a replacement when the previous agent is gone or has no rebindable token", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const roundId = f.current().id;
  await deliverAndReject(f);
  f.session.agents = f.session.agents.filter((agent) => agent.id !== previous);
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("宿主机已确认代理不存在");

  const other = await setup();
  releaseQuota(other.session);
  await settleSwitch(other, 2);
  const kept = other.current().paseo_agent_id!;
  const keptRun = other.current().id;
  const keptToken = bearerOf(other.session, 1);
  await deliverAndReject(other);
  other.store.runs.updateStageRun(keptRun, { agent_token_id: null, updated_at: new Date().toISOString() });
  other.store.auth.insertRunToken({
    id: "rtok_ambiguous", stage_run_id: keptRun, task_id: other.id, token_hash: "c".repeat(64),
    actor_name: "extra", created_at: new Date().toISOString(), revoked_at: new Date().toISOString(),
  });
  releaseQuota(other.session);
  await settleSwitch(other, 4);
  expect(other.current().paseo_agent_id).not.toBe(kept);
  expect(other.store.collaboration.listActivity(other.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("没有可转绑的原阶段令牌");
  expect(tokenRow(other.store, keptToken)?.revoked_at).toBeTruthy();
  expect(roundId).toBeTruthy();
});

it("creates a replacement when Folio MCP no longer matches", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  const agent = f.session.agents.find((item) => item.id === previous)!;
  f.patchAgent(previous, { labels: { ...agent.labels, "folio.mcp": "0" } });
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("Folio MCP 注入设置不一致");
  expect(f.current().paseo_agent_id).not.toBe(previous);
});

it("creates a replacement when the resumed send is rejected online", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  await deliverAndReject(f);
  f.session.failSend = new Error("host refused the resume");
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("host refused the resume");
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(401);
  const context = JSON.parse((await f.mcp("get_task_context", { mode: "stage" }, bearerOf(f.session, 3))).body.result.content[0].text);
  expect(context.handoff).toMatchObject({ kind: "model_switch_respawn", toProvider: "codex/gpt-6.1-sol" });
  expect(context.handoff.reason).not.toMatch(/folio_run_/);
});

it("creates a replacement after a recovered fallback reuse send is rejected online", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  const refresh = f.session.refreshAgent.bind(f.session);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let lookups = 0;
  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === previous && ++lookups === 1) {
      entered.resolve();
      await gate.promise;
    }
    return refresh(id);
  });
  releaseQuota(f.session);
  await entered.promise;
  expect(f.current().status).toBe("starting");
  expect(f.current().spawn_nonce).toBeNull();
  expect(f.current().pending_switch_json).toContain('"newTokenId":""');
  expect(f.session.creates).toHaveLength(3);
  await f.engine.close();
  gate.resolve();
  await setImmediate();

  f.session.failSend = new Error("host refused the resume");
  const engine = createPaseoTestEngine(f.store, f.bridge, "http://folio.test", 30, { timerPollMs: 0 });
  try {
    await engine.start();
    await settleSwitch(f, 4);
    const created = f.current();
    expect(created).toMatchObject({
      status: "running",
      provider: "codex/gpt-6.1-sol",
      candidate_index: 1,
      pending_switch_json: null,
    });
    expect(created.paseo_agent_id).toBe(f.session.creates[3]!.agentId);
    expect(created.paseo_agent_id).not.toBe(previous);
    const skipped = f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped");
    expect(skipped[0]?.body).toContain("host refused the resume");
    const context = JSON.parse((await f.mcp("get_task_context", { mode: "stage" }, bearerOf(f.session, 3))).body.result.content[0].text);
    expect(context.handoff).toMatchObject({ kind: "model_switch_respawn", toProvider: "codex/gpt-6.1-sol" });
    expect(context.currentRun).toMatchObject({ id: created.id, provider: "codex/gpt-6.1-sol", candidateIndex: 1 });
  } finally {
    await engine.close();
  }
});

it("waits without a second agent when reuse cannot be confirmed yet", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  await deliverAndReject(f);
  const original = f.session.refreshAgent.bind(f.session);
  const release = Promise.withResolvers<void>();
  let lookups = 0;
  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === previous) {
      lookups += 1;
      if (lookups === 1) throw new Error("inspect failed");
      await release.promise;
    }
    return original(id);
  });
  releaseQuota(f.session);
  await expect.poll(() => f.current().status).toBe("starting");
  expect(f.session.creates).toHaveLength(3);
  expect(f.current().paseo_agent_id).toBeNull();
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(401);
  release.resolve();
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(3);
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(200);
});

it("waits while the previous agent is unknown, then reuses it", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  f.patchAgent(previous, { status: "unknown" });
  const original = f.session.refreshAgent.bind(f.session);
  const release = Promise.withResolvers<void>();
  let lookups = 0;
  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === previous && ++lookups === 1) return original(id);
    if (id === previous) await release.promise;
    return original(id);
  });
  releaseQuota(f.session);
  await expect.poll(() => f.current().status).toBe("starting");
  expect(f.session.creates).toHaveLength(3);
  f.patchAgent(previous, { status: "idle" });
  release.resolve();
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(3);
});

it("waits out an unsent or unacknowledged resume, then reuses only a proved turn", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  await deliverAndReject(f);
  const send = f.session.send.bind(f.session);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    calls += 1;
    if (calls === 1) {
      await release.promise;
      throw new Error("Transport not connected");
    }
    return send(id, text, options);
  });
  releaseQuota(f.session);
  await expect.poll(() => f.current().status).toBe("starting");
  expect(f.session.creates).toHaveLength(3);
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(401);
  release.resolve();
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(3);

  const lost = await setup();
  releaseQuota(lost.session);
  await settleSwitch(lost, 2);
  const lostAgent = lost.current().paseo_agent_id!;
  const lostToken = bearerOf(lost.session, 1);
  await deliverAndReject(lost);
  const originalSend = lost.session.send.bind(lost.session);
  vi.spyOn(lost.session, "send").mockImplementationOnce(async (id, text, options) => {
    await originalSend(id, text, options);
    throw Object.assign(new Error("acknowledgement lost"), { outcome: "unknown" });
  });
  releaseQuota(lost.session);
  await expect.poll(() => lost.current().reuse_dispatch_json).toBeTruthy();
  expect(lost.session.creates).toHaveLength(3);
  expect(lost.current().status).toBe("starting");
  expect((await lost.mcp("get_task_context", { mode: "stage" }, lostToken)).status).toBe(401);
  lost.session.submittedPrompts.push({ agentId: "other-turn", clientMessageId: lost.session.sends.at(-1)!.messageId, turnId: "unrelated" });
  lost.patchAgent(lostAgent, { status: "running", activeTurn: { turnId: "unrelated", startedAt: "2026-01-02" } });
  await lost.engine.reconcileAfterConnect();
  expect(lost.current().paseo_agent_id).toBeNull();
  expect((await lost.mcp("get_task_context", { mode: "stage" }, lostToken)).status).toBe(401);
  lost.session.submittedPrompts.push({ agentId: lostAgent, clientMessageId: lost.session.sends.at(-1)!.messageId, turnId: "proved-turn" });
  lost.patchAgent(lostAgent, { status: "running", activeTurn: { turnId: "proved-turn", startedAt: "2026-01-03" } });
  await lost.engine.reconcileAfterConnect();
  expect(lost.current()).toMatchObject({ status: "running", paseo_agent_id: lostAgent, provider: "codex/gpt-6.1-sol" });
  expect(lost.session.creates).toHaveLength(3);
  expect((await lost.mcp("get_task_context", { mode: "stage" }, lostToken)).status).toBe(200);
});

it("rechecks reuse after an unconfirmed model switch and after a process restart", async () => {
  const f = await setup({ candidates: [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol", modeId: "default" }] });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  f.patchAgent(previous, { provider: "codex/old", modeId: "legacy" });
  const release = Promise.withResolvers<void>();
  let switches = 0;
  vi.spyOn(f.session, "switchAgentModel").mockImplementation(async () => {
    switches += 1;
    if (switches === 1) throw Object.assign(new Error("switch unconfirmed"), { outcome: "unknown" });
    await release.promise;
    f.patchAgent(previous, { provider: "codex/gpt-6.1-sol", modeId: "default" });
  });
  releaseQuota(f.session);
  await expect.poll(() => f.current().status).toBe("starting");
  expect(f.session.creates).toHaveLength(3);
  expect(f.session.sends).toHaveLength(0);
  release.resolve();
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(3);

  const restarted = await setup();
  releaseQuota(restarted.session);
  await settleSwitch(restarted, 2);
  const kept = restarted.current().paseo_agent_id!;
  await deliverAndReject(restarted);
  const refresh = restarted.session.refreshAgent.bind(restarted.session);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let lookups = 0;
  vi.spyOn(restarted.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === kept && ++lookups === 1) {
      entered.resolve();
      await gate.promise;
    }
    return refresh(id);
  });
  releaseQuota(restarted.session);
  await entered.promise;
  expect(restarted.current().status).toBe("starting");
  expect(restarted.current().spawn_nonce).toBeNull();
  expect(restarted.session.creates).toHaveLength(3);
  await restarted.engine.close();
  gate.resolve();
  await setImmediate();
  const engine = createPaseoTestEngine(restarted.store, restarted.bridge, "http://folio.test", 30, { timerPollMs: 0 });
  try {
    await engine.start();
    await expect.poll(() => restarted.store.runs.getStageRun(restarted.store.tasks.getTask(restarted.id)!.current_run_id!)?.paseo_agent_id).toBe(kept);
    expect(restarted.session.creates).toHaveLength(3);
  } finally {
    await engine.close();
  }
});

it("does not pull the previous agent back when the retried candidate finishes", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  const created = f.current().paseo_agent_id!;
  expect(created).not.toBe(previous);
  await f.engine.deliverStage(f.id, f.current().id, human, { summary: "候选 0 完成" });
  expect(f.session.creates).toHaveLength(3);
  expect(f.store.runs.getStageRun(f.store.runs.listStageRuns(f.id).find((run) => run.paseo_agent_id === created)?.id ?? "")?.paseo_agent_id).toBe(created);
  expect(f.session.sends.map((item) => item.id)).not.toContain(previous);
});

it("still creates across providers when reuse is off", async () => {
  const f = await setup({ reuse: false });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.session.sends).toHaveLength(0);
  expect(f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reused")).toBe(false);
});

it("keeps an in-place switch, and a rejected in-place switch does not reuse the failed session", async () => {
  const f = await setup({ candidates: [{ provider: "omp/viate/grok-4.7" }, { provider: "omp/cursor/grok-4.7" }] });
  await deliverAndReject(f);
  expect(f.session.creates).toHaveLength(1);
  expect(f.current().paseo_agent_id).toBe(f.session.creates[0]!.agentId);
  const resumed = f.current();
  f.session.submittedPrompts.push({ agentId: resumed.paseo_agent_id!, clientMessageId: f.session.sends.at(-1)!.messageId, turnId: "quota-turn" });
  f.patchAgent(resumed.paseo_agent_id!, { status: "error", activeTurn: null, lastError: "429 insufficient_quota", updatedAt: "2026-01-02T00:00:00.000Z" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("omp/cursor/grok-4.7");
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.switches).toHaveLength(1);
  expect(f.current().fallback_history_json).toContain("\"mode\":\"in_place\"");

  const degraded = await setup({ candidates: [{ provider: "omp/viate/grok-4.7" }, { provider: "omp/cursor/grok-4.7" }] });
  await deliverAndReject(degraded);
  const source = degraded.current().paseo_agent_id!;
  degraded.session.failSwitch = true;
  degraded.session.submittedPrompts.push({ agentId: source, clientMessageId: degraded.session.sends.at(-1)!.messageId, turnId: "quota-turn" });
  degraded.patchAgent(source, { status: "error", activeTurn: null, lastError: "429 insufficient_quota", updatedAt: "2026-01-02T00:00:00.000Z" });
  degraded.session.emitAgents();
  await settleSwitch(degraded, 2);
  expect(degraded.current().paseo_agent_id).not.toBe(source);
  expect(degraded.current().fallback_history_json).toContain("\"mode\":\"respawn\"");
  expect(degraded.session.sends.map((item) => item.id)).toEqual([source]);
});

it("creates the next provider after the reused agent itself is rate limited", async () => {
  const f = await setup({ candidates: [
    { provider: "omp/viate/grok-4.7" },
    { provider: "codex/gpt-6.1-sol" },
    { provider: "antigravity/gemini-4-neon" },
  ] });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  await deliverAndReject(f);
  releaseQuota(f.session);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  f.session.submittedPrompts.push({ agentId: previous, clientMessageId: f.session.sends.at(-1)!.messageId, turnId: "quota-turn" });
  f.patchAgent(previous, { status: "error", activeTurn: null, lastError: "429 insufficient_quota", updatedAt: "2026-01-02T00:00:00.000Z" });
  f.session.emitAgents();
  await settleSwitch(f, 4);
  expect(f.current().provider).toBe("antigravity/gemini-4-neon");
  expect(f.current().paseo_agent_id).not.toBe(previous);
});

it("leaves the resumed token revoked when injection is turned off before the resume is confirmed", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  const previousToken = bearerOf(f.session, 1);
  await deliverAndReject(f);
  const send = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    if (id === previous) expect((await f.request(`/connections/${f.connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
    await send(id, text, options);
  });
  releaseQuota(f.session);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  expect(f.session.creates).toHaveLength(3);
  expect((await f.mcp("get_task_context", { mode: "stage" }, previousToken)).status).toBe(401);
  expect(tokenRow(f.store, previousToken)?.revoked_at).toBeTruthy();
});

it("skips an agent archived at delivery and waits while that archive is still running", async () => {
  const archived = await setup({ archiveAgent: true });
  releaseQuota(archived.session);
  await settleSwitch(archived, 2);
  const previous = archived.current().paseo_agent_id!;
  await archived.engine.deliverStage(archived.id, archived.current().id, { kind: "agent", name: "执行", stageRunId: archived.current().id }, { summary: "本轮交付" });
  await archived.bridge.drain();
  await drainWaits(archived.session);
  await archived.engine.rejectStage(archived.id, archived.store.runs.listStageRuns(archived.id)[0]!.task_stage_id, human, {
    reason: "请重做",
    expectedRunId: archived.store.tasks.getTask(archived.id)!.current_run_id,
    candidateIndex: 0,
  });
  await expect.poll(() => archived.session.creates.length).toBe(3);
  releaseQuota(archived.session);
  await settleSwitch(archived, 4);
  expect(archived.current().paseo_agent_id).not.toBe(previous);
  expect(archived.store.collaboration.listActivity(archived.id).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(true);

  const pending = await setup({ archiveAgent: true });
  releaseQuota(pending.session);
  await settleSwitch(pending, 2);
  const held = pending.current().paseo_agent_id!;
  const gate = Promise.withResolvers<void>();
  pending.session.archiveAgentHook = async () => { await gate.promise; };
  await pending.engine.deliverStage(pending.id, pending.current().id, { kind: "agent", name: "执行", stageRunId: pending.current().id }, { summary: "本轮交付" });
  await drainWaits(pending.session);
  await pending.engine.rejectStage(pending.id, pending.store.runs.listStageRuns(pending.id)[0]!.task_stage_id, human, {
    reason: "请重做",
    expectedRunId: pending.store.tasks.getTask(pending.id)!.current_run_id,
    candidateIndex: 0,
  });
  await expect.poll(() => pending.session.creates.length).toBe(3);
  releaseQuota(pending.session);
  await expect.poll(() => pending.current().status).toBe("starting");
  await setImmediate();
  expect(pending.session.creates).toHaveLength(3);
  expect(pending.current().paseo_agent_id).toBeNull();
  gate.resolve();
  await pending.bridge.drain();
  await expect.poll(() => pending.session.creates.length).toBe(4);
  expect(pending.current().paseo_agent_id).not.toBe(held);
});

it("ignores the resumed agent's previous turn and follows only the new one", async () => {
  const f = await setup({ candidates: [
    { provider: "omp/viate/grok-4.7" },
    { provider: "codex/gpt-6.1-sol" },
    { provider: "antigravity/gemini-4-neon" },
  ] });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  f.patchAgent(previous, { status: "running", activeTurn: { turnId: "previous-turn", startedAt: "2026-01-01" } });
  await deliverAndReject(f);
  releaseQuota(f.session);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  const resumed = f.current();
  expect(f.session.creates).toHaveLength(3);
  f.session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: null, turnId: "previous-turn" });
  f.session.releaseWait({ status: "idle", error: null, lastMessage: "旧回合", turnId: "previous-turn" });
  await setImmediate();
  expect(f.current()).toMatchObject({ id: resumed.id, status: "running", paseo_agent_id: previous, candidate_index: 1 });
  f.session.submittedPrompts.push({ agentId: previous, clientMessageId: f.session.sends.at(-1)!.messageId, turnId: "new-turn" });
  f.patchAgent(previous, { status: "error", activeTurn: null, lastError: "429 insufficient_quota", updatedAt: "2026-01-04T00:00:00.000Z" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("antigravity/gemini-4-neon");
  expect(f.session.creates).toHaveLength(4);
  expect(f.current().paseo_agent_id).not.toBe(previous);
});

it("does not reuse a migrated agent whose explicit mode can no longer be restored", async () => {
  const f = await setup({ candidates: [
    { provider: "omp/viate/grok-4.7" },
    { provider: "codex/gpt-6.1-sol", modeId: "unattended" },
  ], autoAdvance: false });
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  const previous = f.current().paseo_agent_id!;
  f.patchAgent(previous, { modeId: "unattended" });
  const delivered = await f.mcp("deliver_stage", { summary: "暂停以迁移" }, bearerOf(f.session, 1));
  expect(delivered.body.result?.isError).not.toBe(true);
  await drainWaits(f.session);
  const stages = f.template.stages.map((stage: { kind: string }) => stage.kind === "agent"
    ? { ...stage, modeId: null, modelCandidates: [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }] }
    : stage);
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages })).status).toBe(200);
  const preview = await f.request(`/tasks/${f.id}/template-migration/preview`, "POST");
  const previewBody = await preview.json() as { planToken?: string; error?: { message?: string } };
  expect(preview.status, JSON.stringify(previewBody)).toBe(200);
  const migrated = await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken: previewBody.planToken });
  expect(migrated.status, JSON.stringify(await migrated.json())).toBe(200);
  const task = f.store.tasks.getTask(f.id)!;
  // The patch keeps the delivered run pointer. The old snapshot replace cleared it.
  await f.engine.rejectStage(f.id, task.current_stage_id!, human, {
    reason: "用新配置重做",
    expectedRunId: task.current_run_id,
    candidateIndex: 0,
  });
  await expect.poll(() => f.session.creates.length).toBe(3);
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("无法确认原代理已恢复模型默认设置");
});

it("skips fallback reuse when the stage prompt changed after the candidate was confirmed", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  await deliverAndReject(f);
  expect(f.session.creates).toHaveLength(3);
  const stageId = f.store.runs.getStageRun(f.current().id)!.task_stage_id;
  f.store.workflow.updateActiveStagePrompt(f.id, stageId, "CHANGED", new Date().toISOString());
  const priorAgent = f.session.creates[1]!.agentId;
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.session.creates).toHaveLength(4);
  expect(f.session.creates[3]!.options.systemPrompt).toContain("CHANGED");
  expect(f.session.sends.filter((item) => item.id === priorAgent)).toHaveLength(0);
  expect(f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reuse_skipped" && item.body.includes("阶段有效提示词已变更"))).toBe(true);
});

it("skips fallback reuse for a legacy confirmation without a delivery channel", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  await deliverAndReject(f);
  const priorAgent = f.session.creates[1]!.agentId;
  f.store.db.prepare("UPDATE stage_prompt_confirmations SET stage_prompt_delivery = NULL WHERE task_id = ? AND agent_id = ?").run(f.id, priorAgent);
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.session.creates).toHaveLength(4);
  expect(f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reuse_skipped" && item.body.includes("原会话阶段指令未经确认"))).toBe(true);
});

it("skips fallback reuse when the candidate still has an unresolved replacement switch", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  await deliverAndReject(f);
  const candidateAgent = f.session.creates[1]!.agentId;
  const candidateRunId = f.store.runs.listStageRuns(f.id).find((run) => run.paseo_agent_id === candidateAgent)!.id;
  f.store.runs.updateStageRun(candidateRunId, {
    pending_switch_json: JSON.stringify({
      nonce: "", targetCandidateIndex: 0, targetProvider: "codex/gpt-6.1-sol",
      targetModeId: null, targetThinkingOptionId: null, newTokenId: "", newTokenHash: "",
      reason: "pending", lastMessage: null, oldAgentId: null, transport: "respawn",
    }),
    updated_at: new Date().toISOString(),
  });
  releaseQuota(f.session);
  await settleSwitch(f, 4);
  expect(f.session.creates).toHaveLength(4);
  expect(f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reuse_skipped" && item.body.includes("原阶段代理仍有未结的模型切换"))).toBe(true);
});

it("fails the run on a missing shared prompt snapshot before attempting fallback reuse", async () => {
  const f = await setup();
  releaseQuota(f.session);
  await settleSwitch(f, 2);
  await deliverAndReject(f);
  const stageId = f.store.runs.getStageRun(f.current().id)!.task_stage_id;
  const skipsBefore = f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped").length;
  f.store.db.prepare("UPDATE task_stages SET shared_prompt_id = ?, shared_prompt_content = NULL WHERE id = ?").run("pt_missing", stageId);
  releaseQuota(f.session);
  await expect.poll(() => f.current().status).toBe("error");
  expect(f.session.creates).toHaveLength(3);
  expect(f.store.collaboration.listActivity(f.id).filter((item) => item.kind === "stage_agent_reuse_skipped")).toHaveLength(skipsBefore);
});
