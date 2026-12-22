import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { finishFromWait } from "../server/paseo/official.js";
import { authed, boot, catalogConnectionFor, cleanup, expectedReusePrompt, login, sampleAgent, withStoredMcpVersion, withStoredVersion } from "./helpers.js";

const opened: Awaited<ReturnType<typeof boot>>[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup(reuseStageAgent = true, stages?: object[], policy = {}, inject = true) {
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
  if (!inject) expect((await request(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
  const { project } = await (await request("/projects", "POST", { name: "复用", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  const { template } = await (await request("/templates", "POST", { name: "复用", catalogConnectionId: connectionId, reuseStageAgent, ...policy,
    stages: stages ?? [{ name: "执行", kind: "agent", provider: "codex/gpt" }, { name: "检查", kind: "human_only" }] })).json();
  const { task } = await (await request("/tasks", "POST", { title: "原任务", projectId: project.id, templateId: template.id })).json();
  const id = task.id as string;
  const human = { kind: "human", name: "Owner" } as const;
  await engine.startWorkflow(id, human);
  const current = () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!;
  const first = current();
  const agentId = first.paseo_agent_id!;
  const token = session.creates[0]!.options.env!.FOLIO_TOKEN!;
  const mcp = async (name: string, args: object = {}, bearer = token) => {
    const response = await app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: withStoredMcpVersion(store, name, args) } }),
    });
    return { status: response.status, body: await response.json() };
  };
  const call = async (name: string, args: object, bearer = token) => {
    const response = await mcp(name, args, bearer);
    expect(response.status).toBe(200);
    expect(response.body.result?.isError).not.toBe(true);
    expect(response.body.result?.content).toHaveLength(1);
    return JSON.parse(response.body.result.content[0].text);
  };
  const reject = async (reason = "请补最新回归") => {
    await engine.rejectStage(id, first.task_stage_id, human, { reason, expectedRunId: current().id });
    await desk.bridge.drain();
  };
  const remote = (patch: Partial<NormalizedAgent>) => { session.agents = session.agents.map((agent) => agent.id === agentId ? { ...agent, ...patch } : agent); };
  return { ...desk, request, connectionId, id, first, agentId, token, mcp, call, current, reject, remote, template, project };
}

it.each([true, false])("omits an unchanged stage prompt on reuse and keeps it on the first read (injection: %s)", async (inject) => {
  const role = "角色 Brief：按原文执行。\n保留 <原文> & \"引号\"";
  const custom = "先读定稿。\nKeep this wording,  including spaces.";
  const f = await setup(true, [
    { name: "定稿", kind: "agent", provider: "codex/gpt" },
    { name: "实现 Stage", kind: "agent", provider: "codex/gpt", promptTemplate: role, allowAgentEditTask: true, defaultRejectPosition: 0 },
    { name: "检查", kind: "human_only" },
  ], { maxRejects: 1, rejectLimitPrompt: custom }, inject);
  const human = { kind: "human", name: "Reviewer" } as const;
  const id = f.id;
  const earlier = f.current();
  await f.engine.deliverStage(id, earlier.id, human, { summary: "定稿通过" });
  await f.bridge.drain();
  const original = f.current();
  const token = f.session.creates.at(-1)?.options.env?.FOLIO_TOKEN;
  await f.engine.deliverStage(id, original.id, human, { summary: "首轮 Done" });
  await f.bridge.drain();
  const description = "说明 line 1\n第二行 & 原文";
  const acceptance = `可验收 Criteria\n${"长验收。".repeat(250)}LONGAC_TAIL`;
  const longDescription = `${description}\n${"长说明。".repeat(400)}LONGDESC_TAIL`;
  expect((await f.request(`/tasks/${id}`, "PATCH", { description: longDescription, acceptanceCriteria: acceptance })).status).toBe(200);
  const { task: peer } = await (await f.request("/tasks", "POST", { projectId: f.project.id, title: "参考 Peer" })).json();
  expect((await f.request(`/tasks/${id}/links`, "POST", { targetTaskId: peer.id, relation: "relates_to" })).status).toBe(201);
  const at = "2025-01-01T00:00:00.000Z";
  f.store.collaboration.insertArtifact({ id: "art_fixture", task_id: id, label: "产物 Build", href: "https://example.test/work", created_by: "Reviewer", created_at: at });
  for (const [taskId, filename] of [[id, "附件 Data.txt"], [peer.id, "关联 Notes.txt"]] as const) {
    f.store.collaboration.insertAttachment({
      id: `att_${taskId}`, task_id: taskId, stage_run_id: null, filename, mime_type: "text/plain",
      size_bytes: 10, sha256: "a".repeat(64), storage_backend: "local", storage_key: `file_${taskId}`,
      uploaded_by_type: "human", uploaded_by_name: "Reviewer", created_at: at,
    });
  }
  const longComment = `混合 & ${"字".repeat(194)}😀结尾`;
  for (let i = 0; i < 21; i++) {
    const stamp = `2025-01-01T00:${String(i).padStart(2, "0")}:00.000Z`;
    f.store.runs.insertStageRun({ ...earlier, id: `run_fixture_${i}`, attempt: i + 10, status: "delivered", delivery_summary: `历史 Run ${i}`,
      started_at: stamp, finished_at: stamp, updated_at: stamp });
    f.store.collaboration.insertComment({ id: `cmt_fixture_${i}`, task_id: id, stage_run_id: null, actor_type: "human", actor_name: "Reviewer",
      body: i === 20 ? longComment : `historical comment ${i}`, created_at: stamp });
  }
  const reason = "补测 <最新> & Verify";
  await f.engine.rejectStage(id, original.task_stage_id, human, { reason, expectedRunId: f.current().id });
  await f.bridge.drain();
  const resumed = f.current();
  expect(resumed).toMatchObject({ attempt: 2, status: "running", paseo_agent_id: original.paseo_agent_id });
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends).toHaveLength(1);
  const text = f.session.sends[0]!.text;
  expect(text).toBe(expectedReusePrompt("实现 Stage", 2, resumed.id, inject, ""));
  expect(text).not.toContain("Stage instructions:");
  expect(text).not.toContain(role);
  expect(text).not.toMatch(/unchanged/i);
  expect(text).not.toMatch(/说明 line 1|可验收 Criteria|Current stage:|<task-history|Attachments:|External artifacts:|Linked tasks:|Tools:|MCP folio|REJECT THRESHOLD|update_task|补测 <最新>|定稿通过|首轮 Done|historical comment|附件 Data|关联 Notes|产物 Build|参考 Peer/);
  expect(text).not.toContain(custom);
  expect(text).not.toContain(longDescription);
  expect(text).not.toContain(acceptance);
  expect(text).not.toContain("LONGDESC_TAIL");
  expect(text).not.toContain("LONGAC_TAIL");
  if (inject) {
    expect(text).toMatch(/omit stageRunId.*FOLIO_STAGE_RUN_ID/);
    expect(text).not.toContain(token!);
    const context = await f.call("get_task_context", { mode: "stage" }, token);
    expect(context).toMatchObject({
      task: { description: longDescription, acceptanceCriteria: acceptance },
      currentStage: { promptTemplateInPrompt: true, promptTemplateLength: role.length },
      rejection: { reason },
    });
    expect(context.currentStage).not.toHaveProperty("promptTemplate");
    await f.call("deliver_stage", { summary: "复用后交付" }, token);
  } else {
    expect(text).not.toMatch(/MCP folio|\/api\/agent\/v1\/|deliver_stage|reject_stage|update_task|get_task_comments|get_stage_runs|folio_run_|desk_/);
    const issued = await (await f.request("/tokens", "POST", { name: "首读" })).json() as { secret: string };
    const context = await f.call("get_task_context", { taskId: id, mode: "stage" }, issued.secret);
    expect(context.rejection.reason).toBe(reason);
    expect(context.task).toMatchObject({ description: longDescription, acceptanceCriteria: acceptance });
    expect(context.currentStage.promptTemplate).toBeUndefined();
    expect(context.currentStage).toMatchObject({ promptTemplateInPrompt: true, promptTemplateLength: role.length });
    await f.engine.deliverStage(id, resumed.id, human, { summary: "复用后交付" });
  }
  expect(f.store.runs.getStageRun(resumed.id)?.delivery_summary).toBe("复用后交付");
});

it("keeps tool names out of the uninjected reuse message", async () => {
  const f = await setup(true, undefined, { maxRejects: 1 }, false);
  await f.reject();
  const resumed = f.current();
  const text = f.session.sends[0]!.text;
  expect(text).toBe(expectedReusePrompt("执行", resumed.attempt, resumed.id, false, ""));
  expect(text).not.toMatch(/REJECT THRESHOLD|deliver_stage|reject_stage|stageRunId|FOLIO_STAGE_RUN_ID/);
  const issued = await (await f.request("/tokens", "POST", { name: "阈值" })).json() as { secret: string };
  const context = await f.call("get_task_context", { taskId: f.id, mode: "stage" }, issued.secret);
  expect(context.rejection.reason).toBe("请补最新回归");
  expect(context.rules.rejectLimitGuidance).toMatch(/stop without delivering this stage/i);
  expect(context.rules.rejectLimitGuidance).not.toMatch(/deliver_stage|reject_stage/);
});

it.each([false, true])("uses the dispatch-time count for a reused Agent (reset during lookup: %s)", async (reset) => {
  const f = await setup(true, undefined, { maxRejects: 1 });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const refresh = f.session.refreshAgent.bind(f.session);
  vi.spyOn(f.session, "refreshAgent").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return refresh(...args);
  });
  const launch = f.reject();
  try {
    await entered.promise;
    expect(f.session.sends).toHaveLength(0);
    if (reset) {
      expect((await f.request(`/tasks/${f.id}/reject-count/reset`, "POST", {})).status).toBe(200);
      expect(f.session.sends).toHaveLength(0);
      expect(f.current().status).toBe("starting");
    }
  } finally {
    resume.resolve();
    await launch;
  }
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.sends).toHaveLength(1);
  const resumed = f.current();
  expect(f.session.sends[0]!.text).toBe(expectedReusePrompt("执行", resumed.attempt, resumed.id, true, ""));
  expect(f.session.sends[0]!.text).not.toContain("[IMPORTANT — REJECT THRESHOLD REACHED]");
  expect(f.store.tasks.getTask(f.id)?.auto_reject_count).toBe(reset ? 0 : 1);
});

it.each([false, true])("keeps costs from the same Agent without charging its baseline twice (refresh omits usage: %s)", async (missingRefreshUsage) => {
  const f = await setup();
  const snapshot = (inputTokens: number, used: number, at: string) => {
    f.remote({ lastUsage: { inputTokens, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: used, contextWindowMaxTokens: 100 }, updatedAt: at });
    f.session.emitAgents();
  };
  snapshot(24, 80, "2026-12-01T10:00:00.000Z");
  if (missingRefreshUsage) f.remote({ lastUsage: null });
  await f.reject();
  expect(f.current().paseo_agent_id).toBe(f.agentId);
  snapshot(41, 15, "2026-12-01T11:00:00.000Z");
  const context = await f.call("get_task_context", { mode: "full" });
  expect(context.runs).toEqual([
    expect.objectContaining({ id: f.first.id, usage: expect.objectContaining({ inputTokens: 24, totalCostUsd: 0 }) }),
    expect.objectContaining({ id: f.current().id, usage: expect.objectContaining({ inputTokens: 17, totalCostUsd: 0 }) }),
  ]);
  expect(context.costSummary).toMatchObject({ inputTokens: 41, totalCostUsd: 0, outputTokens: null,
    contextWindow: { usedTokens: 15, ratio: 0.15 }, rejects: { totalRejects: 1 },
    usageCoverage: { totalAgentRuns: 2, reportedTokenRuns: 2, reportedCostRuns: 2 } });
  expect(await f.call("get_task_context", { mode: "stage" })).not.toHaveProperty("costSummary");
  const response = await f.request(`/tasks/${f.id}`, "GET");
  expect((await response.json()).costSummary).toMatchObject({ inputTokens: 41, totalCostUsd: 0 });
});

it.each(["stale", "newer", "newer partial"] as const)("keeps the previous run's recorded counters when choosing a %s reuse baseline", async (refresh) => {
  const f = await setup();
  const usage = { inputTokens: 24, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
    contextWindowUsedTokens: 12, contextWindowMaxTokens: 100 };
  f.remote({ updatedAt: "2026-01-01T18:35:01Z", lastUsage: usage });
  f.session.emitAgents();
  f.session.releaseWait(finishFromWait({ status: "idle", error: null, lastMessage: null, final: {
    id: f.agentId, status: "idle", updatedAt: "2026-01-01T18:35:03Z", lastUsage: { ...usage, inputTokens: 41, totalCostUsd: 0.25 },
  } }));
  await expect.poll(() => f.current().status).toBe("awaiting_delivery");
  const before = await (await f.request(`/tasks/${f.id}`, "GET")).json();
  expect(before.costSummary).toMatchObject({ inputTokens: 41, totalCostUsd: 0.25 });

  // The new inspect can lag the wait final; newer pre-bind usage, if reported, is not part of either run.
  const priorTokens = refresh === "stale" ? 41 : 45;
  const priorCost = refresh === "newer" ? 0.375 : 0.25;
  f.remote({ updatedAt: refresh === "stale" ? "2026-01-01T18:35:02Z" : "2026-01-01T18:35:04Z",
    lastUsage: { ...usage, inputTokens: refresh === "stale" ? 24 : 45, totalCostUsd: refresh === "newer partial" ? null : refresh === "newer" ? 0.375 : 0 } });
  await f.reject();
  const second = f.current();
  expect(second.paseo_agent_id).toBe(f.agentId);
  f.remote({ updatedAt: "2026-01-01T18:35:05Z", lastUsage: { ...usage, inputTokens: 50, totalCostUsd: 0.5, contextWindowUsedTokens: 9 } });
  f.session.emitAgents();

  const detail = await (await f.request(`/tasks/${f.id}`, "GET")).json();
  expect(detail.runs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: f.first.id, usage: expect.objectContaining({ inputTokens: 41, totalCostUsd: 0.25 }) }),
    expect.objectContaining({ id: second.id, usage: expect.objectContaining({ inputTokens: 50 - priorTokens, totalCostUsd: 0.5 - priorCost }) }),
  ]));
  expect(detail.costSummary).toMatchObject({ inputTokens: 41 + 50 - priorTokens, totalCostUsd: 0.25 + 0.5 - priorCost,
    outputTokens: null, contextWindow: { usedTokens: 9 } });
});

it.each(["idle", "closed", "error", "running", "initializing"] as const)("refreshes and delivers to the same %s Agent with its original token", async (status) => {
  const f = await setup();
  await f.call("deliver_stage", { summary: "首轮完成" });
  expect((await f.mcp("get_task_context")).status).toBe(401);
  f.remote({ status, resumable: true });
  expect((await f.request(`/tasks/${f.id}`, "PATCH", { title: "更新后的任务" })).status).toBe(200);
  const refreshed = f.session.refreshCalls;
  await f.reject();
  const second = f.current();
  expect(f.session.refreshCalls).toBeGreaterThan(refreshed);
  expect(f.session.creates.map(({ agentId }) => agentId)).toEqual([f.agentId]);
  expect(f.session.sends).toEqual([expect.objectContaining({
    id: f.agentId, behavior: "interrupt", text: expectedReusePrompt("执行", 2, second.id, true, ""),
  })]);
  expect(f.session.sends[0]!.text).not.toContain("请补最新回归");
  expect(f.session.sends[0]!.text).not.toContain("更新后的任务");
  expect(f.session.sends[0]!.text).not.toContain("<task-history");
  expect(await f.call("get_task_context", { mode: "stage" })).toMatchObject({
    task: { title: "更新后的任务" }, rejection: { reason: "请补最新回归" },
  });
  expect(second).toMatchObject({ paseo_agent_id: f.agentId, status: "running", attempt: 2 });
  expect(await f.call("add_comment", { body: "续跑记录" })).toMatchObject({ comment: { stageRunId: second.id } });
  await f.call("deliver_stage", { summary: "续跑完成" });
  expect((await f.mcp("get_task_context")).status).toBe(401);
});

it.each(["missing", "archived", "permission", "nonresumable", "rejected", "disabled", "endpoint", "scope", "workspace", "provider", "injection"])("creates a replacement without activating the abandoned token: %s", async (kind) => {
  const f = await setup(kind !== "disabled");
  if (kind === "missing") f.session.agents = [];
  if (kind === "archived") f.remote({ archivedAt: "2026-01-01" });
  if (kind === "permission") f.remote({ pendingPermissions: [{ id: "p", title: null, description: null, name: "p", kind: "p" }] });
  if (kind === "nonresumable") f.remote({ status: "closed", resumable: false });
  if (kind === "workspace") f.remote({ workspaceId: "another-workspace" });
  if (kind === "scope") f.remote({ labels: { "folio.task_id": "other", "folio.mcp": "1" } });
  if (kind === "provider") f.remote({ provider: "omp/gpt" });
  if (kind === "injection") f.remote({ labels: {} });
  if (kind === "endpoint") f.store.runs.updateStageRun(f.first.id, { paseo_endpoint_generation: -1, updated_at: f.first.updated_at });
  const send = vi.spyOn(f.session, "send");
  if (kind === "rejected") send.mockRejectedValueOnce(new Error("daemon rejected"));
  await f.reject();
  expect(send).toHaveBeenCalledTimes(kind === "rejected" ? 1 : 0);
  expect(f.session.creates).toHaveLength(2);
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]!.agentId);
  expect((await f.mcp("get_task_context")).status).toBe(401);
  await f.call("deliver_stage", { summary: "替代会话完成" }, f.session.creates[1]!.options.env!.FOLIO_TOKEN!);
});

it("keeps the original bearer unauthorized until the new turn is admitted and falls back on an online refusal", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", provider: "codex/gpt" }]);
  f.remote({ status: "running", activeTurn: { turnId: "previous", startedAt: "2026-01-01" } });
  const entered = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<void>();
  vi.spyOn(f.session, "send").mockImplementationOnce(async () => {
    entered.resolve();
    await refused.promise;
    throw new Error("host refused the new turn");
  });
  const launch = f.reject();
  try {
    await entered.promise;
    const calls = await Promise.all([
      f.mcp("deliver_stage", { summary: "上一回合的结果" }),
      f.mcp("reject_stage", { reason: "上一回合的打回" }),
      f.mcp("add_comment", { body: "上一回合的评论" }),
    ]);
    expect(calls.map(({ status }) => status)).toEqual([401, 401, 401]);
    expect(f.current()).toMatchObject({ status: "starting", paseo_agent_id: null });
  } finally {
    refused.resolve();
    await launch;
  }
  const second = f.session.creates[1]!;
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: second.agentId });
  expect((await f.mcp("get_task_context")).status).toBe(401);
  await f.call("deliver_stage", { summary: "真正完成本轮" }, second.options.env!.FOLIO_TOKEN!);
});

it.each(["pendingPermissions", "archivedAt"] as const)("does not send if the final authoritative check after switching reveals %s", async (field) => {
  const f = await setup();
  f.remote({ status: "running", provider: "codex/previous" });
  const late = {
    pendingPermissions: [{ id: "late", title: null, description: null, name: "late", kind: "late" }],
    archivedAt: "2026-01-01",
  }[field];
  const send = vi.spyOn(f.session, "send");
  vi.spyOn(f.session, "switchAgentModel").mockImplementationOnce(async () => {
    f.remote({ provider: "codex/gpt", [field]: late });
  });
  await f.reject();
  expect(f.session.agents.find(({ id }) => id === f.agentId)?.[field]).toEqual(late);
  expect(send).not.toHaveBeenCalled();
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]?.agentId);
  expect((await f.mcp("get_task_context")).status).toBe(401);
});

it("keeps a send without acknowledgement starting until the submitted prompt is verified in the active turn", async () => {
  const f = await setup();
  f.remote({ status: "idle", updatedAt: "2026-01-01" });
  const send = vi.spyOn(f.session, "send").mockImplementationOnce(async (agentId, _text, { messageId }) => {
    f.session.submittedPrompts.push({ agentId, clientMessageId: messageId, turnId: "new" });
    throw Object.assign(new Error("request timed out"), { outcome: "unknown" });
  });
  await f.reject();
  const second = f.current();
  expect(second).toMatchObject({ status: "starting", paseo_agent_id: null });
  expect(f.session.creates).toHaveLength(1);
  expect((await f.mcp("get_task_context")).status).toBe(401);
  expect((await f.mcp("deliver_stage", { summary: "尚未确认送达" })).status).toBe(401);
  f.remote({ status: "running", updatedAt: "2026-01-02", activeTurn: { turnId: "new", startedAt: "2026-01-02" } });
  await f.engine.reconcileAfterConnect();
  expect(f.current()).toMatchObject({ id: second.id, status: "running", paseo_agent_id: f.agentId });
  expect(send).toHaveBeenCalledTimes(1);
  expect((await f.mcp("get_task_context")).status).toBe(200);
  await f.call("deliver_stage", { summary: "已核实续跑结果" });
  expect((await f.mcp("get_task_context")).status).toBe(401);
});

it.each(["accepted", "unknown", "rejected"] as const)("keeps the original bearer revoked after disabling MCP injection while resolving a send (%s)", async (outcome) => {
  const f = await setup();
  f.remote({ status: "idle" });
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const send = vi.spyOn(f.session, "send").mockImplementationOnce(async (agentId, _text, { messageId }) => {
    if (outcome !== "rejected") f.session.submittedPrompts.push({ agentId, clientMessageId: messageId, turnId: "admitted" });
    entered.resolve();
    await reply.promise;
    if (outcome === "unknown") throw Object.assign(new Error("request timed out"), { outcome: "unknown" });
    if (outcome === "rejected") throw new Error("host refused the new turn");
  });
  const launch = f.reject();
  let startingId: string;
  try {
    await entered.promise;
    if (outcome === "unknown") {
      reply.resolve();
      await launch;
    }
    startingId = f.current().id;
    expect(f.current()).toMatchObject({ status: "starting", paseo_agent_id: null });
    expect((await f.mcp("get_task_context")).status).toBe(401);
    const saved = await f.request(`/connections/${f.connectionId}`, "PATCH", { injectFolioMcp: false });
    expect(saved.status).toBe(200);
    expect((await saved.json()).connection.injectFolioMcp).toBe(false);
    if (outcome !== "rejected") f.remote({ status: "running", activeTurn: { turnId: "admitted", startedAt: "2026-01-02" } });
  } finally {
    reply.resolve();
    await launch;
  }
  if (outcome === "unknown") await f.engine.reconcileAfterConnect();
  for (const [tool, args] of [["get_task_context", {}], ["add_comment", { body: "旧凭据" }],
    ["reject_stage", { reason: "旧凭据" }], ["deliver_stage", { summary: "旧凭据" }]] as const) {
    expect((await f.mcp(tool, args)).status).toBe(401);
  }
  expect(send).toHaveBeenCalledOnce();
  if (outcome === "rejected") {
    expect(f.session.creates).toHaveLength(2);
    const replacement = f.session.creates[1]!;
    expect(replacement.options.env?.FOLIO_TOKEN).toBeUndefined();
    expect(f.current().paseo_agent_id).toBe(replacement.agentId);
  } else {
    expect(f.session.creates).toHaveLength(1);
    expect(f.current().paseo_agent_id).toBe(f.agentId);
  }
  expect(f.current()).toMatchObject({ id: startingId, status: "running", paseo_unreachable_at: null });
});

it.each(["unrelated-turn", "timestamp-only", "prompt-without-turn", "completed-turn"])("does not authorize an unconfirmed resend: %s", async (kind) => {
  const f = await setup();
  f.remote({ status: "running", activeTurn: null, updatedAt: "2026-01-01" });
  const send = vi.spyOn(f.session, "send").mockRejectedValueOnce(Object.assign(new Error("request timed out"), { outcome: "unknown" }));
  await f.reject();
  const { id, spawn_nonce } = f.current();
  const messageId = send.mock.calls[0]![2].messageId;
  if (kind === "unrelated-turn") f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "unrelated", turnId: "other" });
  if (kind === "prompt-without-turn") f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: messageId });
  if (kind === "completed-turn") f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: messageId, turnId: "completed" });
  f.remote({ status: kind === "completed-turn" ? "idle" : "running", updatedAt: "2026-01-02",
    activeTurn: kind === "timestamp-only" || kind === "completed-turn" ? null : { turnId: "other", startedAt: "2026-01-02" } });
  await f.engine.reconcileAfterConnect();
  expect(f.current()).toMatchObject({ id, status: "starting", paseo_agent_id: null, unreconciled_nonce: spawn_nonce });
  for (const [tool, args] of [["get_task_context", {}], ["add_comment", { body: "旧回合" }],
    ["reject_stage", { reason: "旧回合" }], ["deliver_stage", { summary: "旧回合" }]] as const) {
    expect((await f.mcp(tool, args)).status).toBe(401);
  }
  expect(f.session.creates).toHaveLength(1);
  expect(send).toHaveBeenCalledOnce();
});

it.each(["offline", "inspect-error", "unknown-status", "not-sent"])("does not create while the reuse check or send is inconclusive: %s", async (kind) => {
  const f = await setup();
  // Leave the stage before disconnecting so this exercises re-entry, not the existing offline send-back guard.
  await f.call("deliver_stage", { summary: "首轮完成" });
  const inspect = vi.spyOn(f.session, "refreshAgent");
  if (kind === "offline") await f.bridge.unwatch(f.connectionId, false);
  if (kind === "inspect-error") inspect.mockRejectedValueOnce(new Error("host lookup failed"));
  if (kind === "unknown-status") f.remote({ status: "unknown" });
  if (kind === "not-sent") vi.spyOn(f.session, "send").mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "DAEMON_NOT_CONNECTED" }));
  await f.reject();
  expect(f.current()).toMatchObject({ status: "starting", paseo_agent_id: null });
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.sends).toHaveLength(0);
  expect((await f.mcp("get_task_context")).status).toBe(401);
  if (kind === "not-sent") expect(f.store.auth.activeRunTokens(f.current().id)).toEqual([]);
  f.remote({ status: "idle" });
  if (kind === "offline") await f.bridge.watch(f.connectionId);
  await f.engine.reconcileAfterConnect();
  await expect.poll(() => f.current().paseo_agent_id).toBe(f.agentId);
  expect(f.session.creates).toHaveLength(1);
  expect(f.session.sends).toHaveLength(1);
});

it("keeps unresolved sends on the original turn out of directory adoption and blocks in-flight duplicate entry", async () => {
  const f = await setup();
  f.remote({ status: "running", activeTurn: { turnId: "original-turn", startedAt: "2026-01-01" } });
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const send = vi.spyOn(f.session, "send").mockImplementationOnce(async () => {
    await gate;
    throw Object.assign(new Error("connection lost after send"), { outcome: "unknown" });
  });
  const launch = f.reject();
  try {
    await expect.poll(() => send.mock.calls.length).toBe(1);
    await expect(f.reject()).rejects.toMatchObject({ status: 409, code: "already_starting" });
  } finally {
    release();
    await launch;
  }
  await f.engine.reconcileAfterConnect();
  expect(f.current()).toMatchObject({ status: "starting", paseo_agent_id: null, unreconciled_nonce: f.current().spawn_nonce });
  expect(f.current().unreconciled_nonce).toBeTruthy();
  expect(f.session.creates).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["can still receive messages", "waiting for permission"])("reconciles an admitted send instead of dispatching from an older startup scan (%s)", async (hostState) => {
  const f = await setup();
  const human = { kind: "human", name: "Owner" } as const;
  const { task } = await (await f.request("/tasks", "POST", { projectId: f.project.id, templateId: f.template.id, title: "另一张任务" })).json();
  await f.engine.startWorkflow(task.id, human);
  const currentB = () => f.store.runs.getStageRun(f.store.tasks.getTask(task.id)!.current_run_id!)!;
  const initialB = currentB();
  const agentB = initialB.paseo_agent_id!;
  const tokenB = f.session.creates[1]!.options.env!.FOLIO_TOKEN!;
  const inspect = f.session.refreshAgent.bind(f.session);
  const scanEntered = Promise.withResolvers<string>();
  const unblockScan = Promise.withResolvers<void>();
  const turnId = "admitted-by-host";
  let startup: Promise<void> | undefined;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.spyOn(f.session, "refreshAgent")
      .mockRejectedValueOnce(new Error("host lookup A failed"))
      .mockRejectedValueOnce(new Error("host lookup B failed"))
      .mockImplementationOnce(async (id) => {
        scanEntered.resolve(id);
        await unblockScan.promise;
        return inspect(id);
      });
    await f.reject();
    await f.engine.rejectStage(task.id, initialB.task_stage_id, human, { reason: "请重做 B", expectedRunId: initialB.id });
    await f.bridge.drain();
    expect(f.current().spawn_nonce).toBeNull();
    expect(currentB().spawn_nonce).toBeNull();

    const send = f.session.send.bind(f.session);
    const dispatch = vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
      await send(id, text, options);
      if (id !== agentB) return;
      f.session.agents = f.session.agents.map((agent) => agent.id !== agentB ? agent : {
        ...agent, status: "running", activeTurn: { turnId, startedAt: "2026-01-02" },
        pendingPermissions: hostState === "waiting for permission"
          ? [{ id: "approval", title: null, description: null, name: "approval", kind: "approval" }] : [],
      });
      throw Object.assign(new Error("acknowledgement lost after admission"), { outcome: "unknown" });
    });
    startup = f.engine.start();
    expect(await scanEntered.promise).toBe(f.agentId);
    await vi.advanceTimersByTimeAsync(25); // B's existing recovery timer runs while startup awaits A.
    const armed = currentB();
    expect(armed.spawn_nonce).toBeTruthy();
    expect(armed.reuse_dispatch_json).toBeTruthy();
    const admitted = f.session.sends.find(({ id }) => id === agentB)!;
    expect(admitted.text).toBe(expectedReusePrompt("执行", armed.attempt, armed.id, true, ""));
    expect(admitted.text).not.toContain("请重做 B");
    expect((await f.mcp("get_task_context", {}, tokenB)).status).toBe(401);

    unblockScan.resolve();
    await startup;
    expect(f.session.creates.map(({ agentId }) => agentId)).toEqual([f.agentId, agentB]);
    expect(dispatch.mock.calls.filter(([id]) => id === agentB).map(([, , options]) => options.messageId)).toEqual([admitted.messageId]);
    expect(currentB()).toMatchObject({ id: armed.id, status: "starting", paseo_agent_id: null,
      spawn_nonce: armed.spawn_nonce, reuse_dispatch_json: armed.reuse_dispatch_json, unreconciled_nonce: armed.spawn_nonce });
    expect((await f.mcp("get_task_context", {}, tokenB)).status).toBe(401);
    expect((await f.mcp("deliver_stage", { summary: "未核实" }, tokenB)).status).toBe(401);

    f.session.submittedPrompts.push({ agentId: agentB, clientMessageId: admitted.messageId, turnId });
    await f.engine.reconcileAfterConnect();
    expect(currentB()).toMatchObject({ id: armed.id, status: "running", paseo_agent_id: agentB, spawn_nonce: armed.spawn_nonce });
    expect(await f.call("add_comment", { body: "已核实原投递" }, tokenB)).toMatchObject({ comment: { stageRunId: armed.id } });
  } finally {
    unblockScan.resolve();
    await startup;
    vi.useRealTimers();
  }
});

it("keeps stage identities isolated, and a reused token can send back to an earlier stage", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", provider: "codex/gpt" }, { name: "审查", kind: "agent", provider: "codex/gpt" }]);
  await f.call("deliver_stage", { summary: "执行完成" });
  const review = f.current();
  const reviewToken = f.session.creates[1]!.options.env!.FOLIO_TOKEN!;
  expect(review.paseo_agent_id).not.toBe(f.agentId);
  const human = { kind: "human", name: "Owner" } as const;
  await f.engine.rejectStage(f.id, review.task_stage_id, human, { reason: "再审", expectedRunId: review.id });
  await f.bridge.drain();
  expect(f.current().paseo_agent_id).toBe(review.paseo_agent_id);
  await f.call("reject_stage", { reason: "发现回归", targetStageId: f.first.task_stage_id }, reviewToken);
  await f.bridge.drain();
  expect(f.current().paseo_agent_id).toBe(f.agentId);
  expect((await f.mcp("get_task_context", {}, reviewToken)).status).toBe(401);
  expect(f.session.sends.map(({ id }) => id)).toEqual([review.paseo_agent_id, f.agentId]);
  const { task } = await (await f.request("/tasks", "POST", { projectId: f.project.id, templateId: f.template.id, title: "其他任务" })).json();
  await f.engine.startWorkflow(task.id, human);
  expect(f.session.creates).toHaveLength(3);
  expect(f.store.runs.listStageRuns(task.id)[0]?.paseo_agent_id).toBe(f.session.creates[2]?.agentId);
});

it.each(["applied", "rejected", "unchanged"] as const)("verifies a same-provider config change before sending: %s", async (result) => {
  const f = await setup(true, [{ name: "执行", kind: "agent", provider: "codex/gpt", modeId: "default", thinkingOptionId: "medium" }]);
  f.remote({ provider: "codex", model: "previous", modeId: "unattended", thinkingOptionId: "high" });
  f.session.failSwitch = result === "rejected";
  const send = vi.spyOn(f.session, "send");
  const switching = vi.spyOn(f.session, "switchAgentModel");
  if (result === "applied") switching.mockImplementationOnce(async () => {
    f.remote({ model: "gpt", modeId: "default", thinkingOptionId: "medium" });
  });
  await f.reject();
  expect(switching).toHaveBeenCalledWith(f.agentId, { provider: "codex/gpt", modeId: "default", thinkingOptionId: "medium" });
  if (result !== "applied") {
    expect(send).not.toHaveBeenCalled();
    expect(f.session.creates).toHaveLength(2);
    expect((await f.mcp("get_task_context")).status).toBe(401);
  } else {
    expect(switching.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
    expect(f.current().paseo_agent_id).toBe(f.agentId);
  }
});

it("updates a paused stage when the template removes its explicit mode and does not reuse that agent", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", provider: "codex/gpt", modeId: "unattended", autoAdvance: false }, { name: "验收", kind: "human_only" }]);
  f.remote({ modeId: "unattended" });
  await f.call("deliver_stage", { summary: "暂停以迁移模板" });
  const stages = f.template.stages.map((stage: { kind: string }) => stage.kind === "agent"
    ? { ...stage, modeId: null, modelCandidates: [{ provider: "codex/gpt" }] }
    : stage);
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages })).status).toBe(200);
  const preview = await (await f.request(`/tasks/${f.id}/template-migration/preview`, "POST", {})).json();
  expect(preview.canMigrate).toBe(true);
  expect(preview.planToken).toEqual(expect.any(String));
  expect((await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken: preview.planToken })).status).toBe(200);
  expect(f.store.workflow.listTaskStages(f.id)[0]?.mode_id).toBeNull();
  const task = f.store.tasks.getTask(f.id)!;
  await f.engine.rejectStage(f.id, task.current_stage_id!, { kind: "human", name: "Owner" }, { reason: "用新配置重做", expectedRunId: task.current_run_id });
  await f.bridge.drain();
  expect(f.current().paseo_agent_id).not.toBe(f.agentId);
  expect(f.store.collaboration.listActivity(f.id).some((item) => item.kind === "stage_agent_reuse_skipped" && item.body.includes("无法确认原代理已恢复模型默认设置"))).toBe(true);
});

it("links only a migrated stage with a one-to-one prior identity", async () => {
  const f = await setup(false, [{ name: "执行", kind: "agent", provider: "codex/gpt", autoAdvance: false }, { name: "检查", kind: "human_only" }]);
  await f.call("deliver_stage", { summary: "阶段间暂停" });
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { reuseStageAgent: true })).status).toBe(200);
  const { planToken } = await (await f.request(`/tasks/${f.id}/template-migration/preview`, "POST")).json();
  expect((await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken })).status).toBe(200);
  const task = f.store.tasks.getTask(f.id)!;
  expect(task.current_stage_id).toBe(f.first.task_stage_id);
  await f.engine.rejectStage(f.id, task.current_stage_id!, { kind: "human", name: "Owner" }, { reason: "迁移后重做", expectedRunId: task.current_run_id });
  await f.bridge.drain();
  expect(f.current().paseo_agent_id).toBe(f.agentId);
  expect(f.session.creates).toHaveLength(1);
  expect((await f.mcp("get_task_context")).status).toBe(200);
});

it.each([false, true])("keeps workspace ownership and respects independently enabled Agent archival (%s)", async (archiveAgentOnStageDeliver) => {
  const f = await setup(true, [{ name: "执行", kind: "agent", provider: "codex/gpt", isolateWorkspace: true }, { name: "检查", kind: "human_only" }],
    { archiveAgentOnStageDeliver, archiveWorkspaceOnWorkflowComplete: true });
  await f.call("deliver_stage", { summary: "首轮完成" });
  await f.bridge.drain();
  await f.reject();
  expect(f.current()).toMatchObject({ workspace_created_by_folio: 0, paseo_workspace_id: f.first.paseo_workspace_id });
  expect(f.store.runs.getStageRun(f.first.id)?.workspace_created_by_folio).toBe(1);
  expect(f.session.creates).toHaveLength(archiveAgentOnStageDeliver ? 2 : 1);
  expect(f.session.sends).toHaveLength(archiveAgentOnStageDeliver ? 0 : 1);
  const lastToken = f.session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
  await f.call("deliver_stage", { summary: "复查通过" }, lastToken);
  const review = f.current();
  await f.engine.approveStage(f.id, review.task_stage_id, { kind: "human", name: "Owner" }, { expectedRunId: review.id, summary: "确认" });
  await f.bridge.drain();
  expect(f.session.archivedWorkspaces).toEqual([f.first.paseo_workspace_id]);
});

it("does not resume an Agent while Folio is archiving that same delivery", async () => {
  const f = await setup(true, undefined, { archiveAgentOnStageDeliver: true });
  const started = Promise.withResolvers<void>();
  const archive = Promise.withResolvers<void>();
  f.session.archiveAgentHook = async () => { started.resolve(); await archive.promise; };
  await f.call("deliver_stage", { summary: "首轮完成" });
  await started.promise;
  const settled = vi.fn();
  const launch = f.engine.rejectStage(f.id, f.first.task_stage_id, { kind: "human", name: "Owner" }, {
    reason: "请补最新回归",
    expectedRunId: f.current().id,
  }).then(settled);
  try {
    await setImmediate();
    expect(f.session.sends).toHaveLength(0);
    expect(settled).toHaveBeenCalledOnce();
  } finally {
    archive.resolve();
    await launch;
  }
  await f.bridge.drain();
  await f.engine.reconcileAfterConnect();
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]?.agentId);
  expect(f.session.sends).toHaveLength(0);
});

it("does not treat a receipt from the interrupted old turn as a failure of the new run", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] }]);
  f.remote({ status: "running", activeTurn: { turnId: "previous-turn", startedAt: "2026-01-01" } });
  await f.reject();
  const old = { status: "error", error: "429 quota", lastMessage: null, turnId: "previous-turn" } as const;
  f.session.releaseWait(old); // The former run's wait, which is already invalidated.
  f.session.releaseWait(old); // The new wait can also observe the interrupted turn's terminal state.
  await setImmediate();
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, candidate_index: 0 });
  expect(f.session.creates).toHaveLength(1);
});

it("keeps the admitted reuse when an unrelated directory update replays the old 429", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] },
    { name: "检查", kind: "human_only" }]);
  await f.call("deliver_stage", { summary: "首轮完成" });
  f.remote({ status: "error", lastError: "429 quota from the previous run", activeTurn: null });
  const cached = f.session.agents.find(({ id }) => id === f.agentId)!;
  f.session.emitAgents();
  const originalSend = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementationOnce(async (agentId, text, options) => {
    await originalSend(agentId, text, options);
    f.remote({ status: "running", activeTurn: { turnId: "confirmed-new-turn", startedAt: "2026-01-02" } });
  });
  await f.reject();
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, candidate_index: 0 });
  const live = f.session.agents[0]!;
  // The SDK emits the entire subscription map, not just the changed row.
  f.session.agents = [cached, sampleAgent({ id: "unrelated" })];
  f.session.emitAgents();
  f.session.agents[0] = live;
  await setImmediate();
  expect(f.session.creates.map(({ agentId }) => agentId)).toEqual([f.agentId]);
  expect(f.session.sends.map(({ id }) => id)).toEqual([f.agentId]);
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, candidate_index: 0 });
  await f.call("deliver_stage", { summary: "原代理完成续跑" });
});

it("keeps old error snapshots out of recovery but accepts an identical new 429", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] },
    { name: "检查", kind: "human_only" }]);
  await f.call("deliver_stage", { summary: "首轮完成" });
  f.remote({ status: "error", lastError: "429 quota", activeTurn: null, updatedAt: "2026-01-01" });
  await f.reject();
  // An unrelated metadata edit made updatedAt newer without a new failure.
  f.remote({ title: "renamed", updatedAt: "2026-01-02" });
  await f.engine.reconcileAfterConnect();
  expect(f.session.creates.map(({ agentId }) => agentId)).toEqual([f.agentId]);
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, candidate_index: 0 });
  expect((await f.mcp("get_task_context")).status).toBe(200);

  // An unread badge is not guaranteed. The latest started prompt is this dispatch.
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "new-failed-turn" });
  f.remote({ updatedAt: "2026-01-03" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("omp/backup");
  expect(f.session.creates).toHaveLength(2);
  expect(f.session.sends.map(({ id }) => id)).toEqual([f.agentId]);
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]?.agentId);
});

it.each(["idle", "running"] as const)("does not spend a reused run's fallback on a 429 before its dispatch is admitted (was %s)", async (status) => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] },
    { name: "检查", kind: "human_only" }]);
  await f.call("deliver_stage", { summary: "首轮完成" });
  f.remote({ status, activeTurn: status === "running" ? { turnId: "previous", startedAt: "2026-01-01" } : null, updatedAt: "2026-01-01" });
  await f.reject();
  const resumed = f.current();
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "manual-unrelated", turnId: "unrelated-turn" });
  f.remote({ status: "error", activeTurn: null, updatedAt: "2026-01-03", lastError: "429 quota on another prompt" });
  f.session.emitAgents();
  await setImmediate();
  expect(f.session.creates.map(({ agentId }) => agentId)).toEqual([f.agentId]);
  expect(f.current()).toMatchObject({
    id: resumed.id, status: "running", provider: "codex/gpt", paseo_agent_id: f.agentId, candidate_index: 0,
  });
  expect(f.current().reuse_baseline_json).toEqual(expect.any(String));
});

it.each(["idle", "running"] as const)("switches a reused run when a later admitted turn hits 429 (was %s)", async (status) => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] },
    { name: "检查", kind: "human_only" }]);
  await f.call("deliver_stage", { summary: "首轮完成" });
  f.remote({ status, activeTurn: status === "running" ? { turnId: "previous", startedAt: "2026-01-01" } : null, updatedAt: "2026-01-01" });
  const send = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementationOnce(async (agentId, text, options) => {
    await send(agentId, text, options);
    f.session.submittedPrompts.push({ agentId, clientMessageId: options.messageId, turnId: "folio-dispatch" });
    f.remote({ status: "running", activeTurn: { turnId: "folio-dispatch", startedAt: "2026-01-02" }, updatedAt: "2026-01-02" });
  });
  await f.reject();
  const resumed = f.current();
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "folio-dispatch" });
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "manual-unrelated", turnId: "unrelated-turn" });
  f.remote({ status: "error", activeTurn: null, updatedAt: "2026-01-03", lastError: "429 quota on another prompt" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("omp/backup");
  expect(f.current()).toMatchObject({
    id: resumed.id, candidate_index: 1, paseo_agent_id: f.session.creates[1]?.agentId, reuse_baseline_json: null,
  });
  expect(f.session.creates).toHaveLength(2);
});

it.each([false, true])("parks a reused run after its dispatch is admitted, including a later human turn (later=%s)", async (later) => {
  const f = await setup();
  f.remote({ status: "idle", activeTurn: null });
  await f.reject();
  const resumed = f.current();
  expect(resumed.reuse_baseline_json).toEqual(expect.any(String));
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "folio-dispatch" });
  if (later) f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "manual-unrelated", turnId: "unrelated-turn" });
  f.remote({ status: "idle", activeTurn: null, updatedAt: "2026-11-23T00:00:00.000Z" });
  f.session.releaseWait({ status: "idle", error: null, lastMessage: "previous output" });
  f.session.releaseWait({ status: "idle", error: null, lastMessage: "turn output" });
  await expect.poll(() => f.current().status).toBe("awaiting_delivery");
  expect(f.current()).toMatchObject({ id: resumed.id, status: "awaiting_delivery", paseo_agent_id: f.agentId, reuse_baseline_json: null });
  expect(f.session.creates).toHaveLength(1);
  await f.call("deliver_stage", { summary: "原代理仍可交付" });
});

it("keeps a reused run running when the timeline has not admitted the dispatch", async () => {
  const f = await setup();
  f.remote({ status: "idle", activeTurn: null });
  await f.reject();
  const resumed = f.current();
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "manual-only", turnId: "human-turn" });
  f.remote({ status: "idle", activeTurn: null, updatedAt: "2026-11-23T00:00:00.000Z" });
  f.session.releaseWait({ status: "idle", error: null, lastMessage: "previous output" });
  f.session.releaseWait({ status: "idle", error: null, lastMessage: "someone else" });
  await setImmediate();
  expect(f.current()).toMatchObject({ id: resumed.id, status: "running", paseo_agent_id: f.agentId });
  expect(f.current().reuse_baseline_json).toEqual(expect.any(String));
  expect(f.session.creates).toHaveLength(1);
});

it("recovers a leftover reuse baseline after a later human turn and then allows reject", async () => {
  const f = await setup();
  await f.reject();
  const resumed = f.current();
  const now = "2026-12-08T09:59:40.000Z";
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "folio-dispatch" });
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "human-later", turnId: "human-turn" });
  f.store.runs.updateStageRun(resumed.id, {
    paseo_unreachable_at: now, paseo_unreachable_reason: "与 Paseo 通信中断：Transport closed (code 1006)", updated_at: now,
  });
  f.store.tasks.updateTask(f.id, { status: "blocked", workflow_state: "blocked", updated_at: now });
  await expect(f.reject("打回被中断拦住")).rejects.toMatchObject({ status: 409, code: "paseo_unreachable" });
  f.remote({ status: "closed", activeTurn: null, updatedAt: "2026-12-08T10:00:00.000Z" });
  f.session.emitAgents();
  await expect.poll(() => f.current().paseo_unreachable_at).toBeNull();
  expect(f.current()).toMatchObject({
    id: resumed.id, status: "awaiting_delivery", paseo_agent_id: f.agentId, reuse_baseline_json: null, paseo_runtime_collected: 1,
  });
  expect(f.store.tasks.getTask(f.id)).toMatchObject({ status: "in_progress", workflow_state: "awaiting_delivery" });
  expect(f.store.collaboration.listActivity(f.id).some((row) => row.kind === "paseo_recovered")).toBe(true);
  expect(f.session.creates).toHaveLength(1);
  await f.engine.rejectStage(f.id, resumed.task_stage_id, { kind: "human", name: "Owner" }, {
    reason: "恢复后可以打回", expectedRunId: resumed.id,
  });
  await f.bridge.drain();
});

it("attributes a leftover baseline 429 to the later admitted turn and still records the continuation", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "codex/second" }] }]);
  await f.reject();
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "folio-dispatch" });
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "human-later", turnId: "human-turn" });
  f.remote({ status: "error", activeTurn: null, lastError: "429 usage_limit_reached", updatedAt: "2026-01-04" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("codex/second");
  expect(JSON.parse(f.current().reuse_baseline_json!)).toMatchObject({
    turnId: "human-turn", messageId: f.session.sends.at(-1)!.messageId,
  });
  expect(f.session.creates).toHaveLength(1);
});

it("records an in-place continuation baseline after the reuse fence was already cleared", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "codex/second" }] }]);
  await f.reject();
  const resumed = f.current();
  f.store.runs.updateStageRun(resumed.id, { reuse_baseline_json: null, updated_at: resumed.updated_at });
  f.remote({ status: "error", activeTurn: null, lastError: "429 quota", updatedAt: "2026-01-02" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("codex/second");
  expect(JSON.parse(f.current().reuse_baseline_json!)).toMatchObject({ messageId: f.session.sends.at(-1)!.messageId });
  expect(f.session.creates).toHaveLength(1);
});

it("does not park a reused run on the interrupted turn's anonymous idle receipt", async () => {
  const f = await setup();
  f.remote({ status: "running", activeTurn: { turnId: "previous", startedAt: "2026-01-01" } });
  await f.reject();
  f.remote({ status: "running", activeTurn: { turnId: "current", startedAt: "2026-01-02" } });
  const old = { status: "idle", error: null, lastMessage: "previous output" } as const;
  f.session.releaseWait(old);
  f.session.releaseWait(old);
  await setImmediate();
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, last_message: null });
  expect(f.session.creates).toHaveLength(1);
});

it.each([
  "new anonymous", "in-flight check", "directory during refresh", "directory during proof",
  "live before idle proof", "identified during live check",
  "old anonymous", "different turn", "different prompt", "different prompt after retry",
  "anonymous error", "unproved anonymous error", "late previous binding",
] as const)(
  "accounts by session binding while keeping independent execution proof (%s)", async (scenario) => {
    const f = await setup();
    const usage = { inputTokens: 24, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
      contextWindowUsedTokens: 12, contextWindowMaxTokens: 100 };
    f.remote({ lastUsage: usage, status: "running", activeTurn: { turnId: "previous", startedAt: "2026-01-01" },
      updatedAt: "2026-01-01T00:01:00Z" });
    f.session.emitAgents();
    await f.reject();
    const reusedId = f.current().id;
    const error = scenario === "anonymous error" || scenario === "unproved anonymous error" ? "worker exited" : null;
    const foreignPrompt = scenario === "different prompt" || scenario === "different prompt after retry" || scenario === "unproved anonymous error";
    f.session.submittedPrompts.push({ agentId: f.agentId,
      clientMessageId: foreignPrompt && scenario !== "different prompt after retry" ? "human-message" : f.session.sends[0]!.messageId, turnId: "folio-dispatch" });
    const liveCheck = scenario === "live before idle proof" || scenario === "identified during live check";
    f.remote({ status: liveCheck ? "running" : error ? "error" : "idle", lastError: error, updatedAt: "2026-01-01T00:03:00Z",
      activeTurn: liveCheck ? { turnId: "folio-dispatch", startedAt: "2026-01-01T00:02:00Z" } : null });
    const matchPromptTurn = f.session.matchPromptTurn.bind(f.session);
    const proof = vi.spyOn(f.session, "matchPromptTurn");
    const directoryCheck = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const refreshGoesStale = scenario === "directory during refresh" || scenario === "different prompt after retry";
    const proofGoesStale = scenario === "directory during proof";
    const ignored = { status: "idle", error: null, lastMessage: null } as const;
    await expect.poll(() => f.session.pendingWaitCount()).toBe(2);
    try {
      if (scenario === "in-flight check") {
        const refresh = f.session.refreshAgent.bind(f.session);
        vi.spyOn(f.session, "refreshAgent").mockImplementationOnce(async (id) => {
          entered.resolve();
          await directoryCheck.promise;
          return refresh(id);
        });
        f.session.emitAgents();
        await entered.promise;
      } else if (refreshGoesStale) {
        const refresh = f.session.refreshAgent.bind(f.session);
        vi.spyOn(f.session, "refreshAgent").mockImplementationOnce(async (id) => {
          const stale = await refresh(id);
          entered.resolve();
          await directoryCheck.promise;
          return stale;
        });
      } else if (proofGoesStale) {
        proof.mockImplementationOnce(async (...args) => {
          const stale = await matchPromptTurn(...args);
          entered.resolve();
          await directoryCheck.promise;
          return stale;
        });
      }
      const finish = finishFromWait({ status: error ? "error" : "idle", error, lastMessage: "unattributed output", final: {
        id: f.agentId, status: error ? "error" : "idle", updatedAt: scenario === "old anonymous" ? "2026-01-01T00:00:30Z" : "2026-01-01T00:04:00Z",
        activeTurn: scenario === "different turn" ? { turnId: "previous" }
          : scenario === "identified during live check" ? { turnId: "folio-dispatch" } : null,
        lastUsage: { ...usage, inputTokens: 41, contextWindowUsedTokens: 19 },
      } });
      // Same Agent ID and newer counters are not enough for the previous run's waiter.
      const oldBinding = scenario === "late previous binding";
      f.session.releaseWait(oldBinding ? finish : ignored);
      f.session.releaseWait(oldBinding ? ignored : finish);
      if (refreshGoesStale || proofGoesStale) {
        await entered.promise;
        if (foreignPrompt) f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: "unrelated", turnId: "another-turn" });
        f.remote({ updatedAt: "2026-01-01T00:03:30Z" });
        f.session.emitAgents();
      }
      await setImmediate();
    } finally { directoryCheck.resolve(); }
    if (liveCheck) {
      await expect.poll(() => f.session.pendingWaitCount()).toBe(1);
      expect(f.current().status).toBe("running");
      if (scenario === "live before idle proof") {
        const stillLive = await (await f.request(`/tasks/${f.id}`, "GET")).json();
        expect(stillLive.costSummary.inputTokens).toBe(41);
        f.remote({ status: "idle", activeTurn: null, updatedAt: "2026-01-01T00:03:30Z" });
        f.session.emitAgents();
      }
    }
    const staysRunning = scenario === "different prompt" || scenario === "unproved anonymous error"
      || scenario === "identified during live check";
    if (foreignPrompt) await expect.poll(() => proof.mock.calls.length).toBeGreaterThan(0);
    if (!staysRunning) await expect.poll(() => f.current().status).toBe("awaiting_delivery");
    const detail = await (await f.request(`/tasks/${f.id}`, "GET")).json();
    const accepted = scenario !== "old anonymous" && scenario !== "late previous binding";
    expect(detail.costSummary.inputTokens).toBe(accepted ? 41 : 24);
    expect(detail.runs.find((run: { id: string }) => run.id === reusedId)).toMatchObject({
      status: staysRunning ? "running" : "awaiting_delivery", lastMessage: null,
      usage: { inputTokens: accepted ? 17 : 0, contextWindowUsedTokens: accepted ? 19 : 12 },
    });
  },
);

it("verifies anonymous 429 receipts without dropping real 429 fallback on reuse", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/backup" }] }]);
  f.remote({ status: "running", activeTurn: { turnId: "previous", startedAt: "2026-01-01" } });
  await f.reject();
  f.remote({ status: "running", activeTurn: { turnId: "current", startedAt: "2026-01-02" } });
  const old = { status: "error", error: "429 quota from interrupted turn", lastMessage: null } as const;
  f.session.releaseWait(old);
  f.session.releaseWait(old);
  await setImmediate();
  expect(f.current()).toMatchObject({ status: "running", paseo_agent_id: f.agentId, candidate_index: 0 });
  expect(f.session.creates).toHaveLength(1);
  // The host's terminal snapshot has no activeTurn, but its latest admitted
  // timeline message is the exact Folio dispatch, unlike the stale receipt.
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "current" });
  f.remote({ status: "error", activeTurn: null, lastError: "429 quota from current turn" });
  f.session.releaseWait({ status: "error", error: "429 quota from current turn", lastMessage: null });
  await expect.poll(() => f.current().provider).toBe("omp/backup");
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]?.agentId);
});

it("keeps using prompt ownership after an in-place 429 fallback", async () => {
  const f = await setup(true, [{ name: "执行", kind: "agent", modelCandidates: [
    { provider: "codex/gpt" }, { provider: "codex/second" }, { provider: "omp/backup" },
  ] }]);
  await f.reject();
  const send = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementationOnce(async (agentId, text, options) => {
    await send(agentId, text, options);
    f.remote({ status: "running", activeTurn: { turnId: "second-reuse-turn", startedAt: "2026-01-03" }, updatedAt: "2026-01-03" });
    f.session.emitAgents();
  });
  const failed = { status: "error", activeTurn: null, lastError: "429 quota" } as const;
  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[0]!.messageId, turnId: "first-reuse-turn" });
  f.remote({ ...failed, updatedAt: "2026-01-02" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("codex/second");
  expect(f.session.sends.map(({ id }) => id)).toEqual([f.agentId, f.agentId]);
  expect(f.session.creates).toHaveLength(1);

  // The first candidate's continued error is not proof that the in-place continuation also failed.
  f.remote({ ...failed, updatedAt: "2026-01-04", title: "renamed" });
  f.session.emitAgents();
  await setImmediate();
  expect(f.current()).toMatchObject({ provider: "codex/second", paseo_agent_id: f.agentId, candidate_index: 1 });

  f.session.submittedPrompts.push({ agentId: f.agentId, clientMessageId: f.session.sends[1]!.messageId, turnId: "second-reuse-turn" });
  f.remote({ ...failed, updatedAt: "2026-01-05" });
  f.session.emitAgents();
  await expect.poll(() => f.current().provider).toBe("omp/backup");
  expect(f.session.creates).toHaveLength(2);
  expect(f.current().paseo_agent_id).toBe(f.session.creates[1]?.agentId);
});
