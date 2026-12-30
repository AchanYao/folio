import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { inboxBadge } from "@/lib/labels";
import { FolioStore } from "../server/store/index.js";
import { seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID } from "../server/store/templates.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { finishFromWait } from "../server/paseo/official.js";
import { activeRunningTaskCount, fixturePassphrase, authed, catalogConnectionFor, cleanup, expectedStartupPrompt, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const DELIVERY_DETAIL = "代理已经停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回；不会自动进入下一阶段。";
const PARK_ACTIVITY = "代理已停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回。";
const MODE_LINE = /complete this stage independently.*end your reply.*delivery summary/i;
const CLARIFY_PROMPT = "先在 Paseo 里和人确认需求口径，达成一致后再交付。";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("unified agent stage", () => {
  it("releases the slot and asks for delivery when an agent stops without delivering", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "单槽", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0), stage("验收", 1, "human_only")]);
    const first = await makeTask(desk, auth, project, "先跑", templateId);
    const second = await makeTask(desk, auth, project, "排队", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(session.creates).toHaveLength(1);

    const parkedAgent = session.agents[0];
    if (!parkedAgent) throw new Error("missing agent");
    parkedAgent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "没交付" });
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    const detail = await load(desk, auth, first);
    expect(detail.task.status).toBe("in_progress");
    expect(detail.task.workflowState).toBe("awaiting_delivery");
    expect(detail.runs[0]?.status).toBe("awaiting_delivery");
    expect(detail.stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
    expect(detail.activity.some((item) => item.kind === "awaiting_delivery" && item.body === PARK_ACTIVITY)).toBe(true);

    const inbox = await inboxItems(desk, auth);
    const item = inbox.find((entry) => entry.taskId === first);
    expect(item).toMatchObject({ reason: "awaiting_delivery", detail: DELIVERY_DETAIL, stageKind: "agent" });
    expect(inboxBadge({ reason: "awaiting_delivery", stageKind: "agent" })).toBe("待补交付");
  });

  it("resumes a parked agent, ignores a plain idle snapshot, and drains again on the next idle", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "恢复", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const parked = await makeTask(desk, auth, project, "停下", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${parked}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(desk, auth, parked)).task.workflowState === "awaiting_delivery");

    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.status = "idle";
    agent.updatedAt = "2026-11-23T00:00:00.000Z";
    session.emitAgents();
    expect((await load(desk, auth, parked)).task.workflowState).toBe("awaiting_delivery");
    expect((await load(desk, auth, parked)).runs[0]?.status).toBe("awaiting_delivery");

    agent.status = "running";
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, parked)).task.workflowState === "running");
    const resumed = await load(desk, auth, parked);
    expect(resumed.runs[0]?.status).toBe("running");
    expect(resumed.task.status).toBe("in_progress");
    expect(resumed.activity.some((item) => item.kind === "stage_resumed")).toBe(true);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);

    const queued = await makeTask(desk, auth, project, "再排队", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, queued)).task.workflowState).toBe("waiting_slot");
    expect(session.creates).toHaveLength(1);

    session.releaseWait({ status: "idle", error: null, lastMessage: "又停" });
    await until(async () => (await load(desk, auth, parked)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, queued)).task.workflowState === "running");
    expect((await load(desk, auth, parked)).runs[0]?.status).toBe("awaiting_delivery");
    expect(session.creates).toHaveLength(2);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
  });

  it("does not park when a newer running turn is already visible and the previous idle arrives late", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "乱序运行", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const first = await makeTask(desk, auth, project, "先跑", templateId);
    const second = await makeTask(desk, auth, project, "候补", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");

    agent.status = "running";
    agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    session.releaseWait({ status: "idle", error: null, lastMessage: "上一回合", turnId: "turn-1" });
    await drainQueue();

    const held = await load(desk, auth, first);
    expect(held.task.workflowState).toBe("running");
    expect(held.task.status).toBe("in_progress");
    expect(held.runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(session.pendingWaitCount()).toBe(1);
    expect(held.activity.some((item) => item.kind === "awaiting_delivery")).toBe(false);

    session.emitAgents();
    await drainQueue();
    expect((await load(desk, auth, first)).task.workflowState).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(session.pendingWaitCount()).toBe(1);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);

    agent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "这一回合", turnId: "turn-2" });
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect((await load(desk, auth, first)).runs[0]?.status).toBe("awaiting_delivery");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("does not let a late idle clear a newer permission turn or its slot", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "乱序权限", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const first = await makeTask(desk, auth, project, "先跑", templateId);
    const second = await makeTask(desk, auth, project, "候补", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");

    agent.status = "running";
    agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    agent.pendingPermissions = [{
      id: "perm_late",
      name: "write",
      kind: "filesystem",
      title: "需要批准写文件",
      description: null,
    }];
    session.emitAgents();
    await until(async () => (await load(desk, auth, first)).task.workflowState === "blocked");
    session.releaseWait({ status: "idle", error: null, lastMessage: "上一回合", turnId: "turn-1" });
    await drainQueue();

    const blocked = await load(desk, auth, first);
    expect(blocked.task.workflowState).toBe("blocked");
    expect(blocked.task.status).toBe("blocked");
    expect(blocked.runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(session.pendingWaitCount()).toBe(1);
    expect((await inboxItems(desk, auth)).find((item) => item.taskId === first)?.reason).toBe("permission");

    session.emitAgents();
    await drainQueue();
    expect((await load(desk, auth, first)).task.workflowState).toBe("blocked");
    expect((await load(desk, auth, first)).runs[0]?.status).toBe("running");
    expect(session.pendingWaitCount()).toBe(1);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);

    agent.pendingPermissions = [];
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:03.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");

    agent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "这一回合", turnId: "turn-2" });
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    const parked = await load(desk, auth, first);
    expect(parked.runs[0]?.status).toBe("awaiting_delivery");
    expect(parked.task.status).toBe("in_progress");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("does not park when the first visible snapshot is a later turn whose final is still running", async () => {
    const rig = await queuedPair("首见仍在跑");
    const { session, desk, auth, project, first, second, agent } = rig;
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await drainQueue();
    expect(session.pendingWaitCount()).toBe(1);

    const stale = finishFromWait({
      status: "idle",
      error: null,
      lastMessage: "上一回合",
      final: {
        id: agent.id,
        status: "running",
        updatedAt: "2026-11-23T00:00:02.000Z",
        activeTurn: { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" },
      },
    });
    expect(stale.turnId ?? null).toBeNull();
    expect(stale.finalActivity).toEqual({ status: "running", turnId: "turn-2", permissions: 0 });
    session.releaseWait(stale);
    await drainQueue();
    await expectHeld(rig);

    session.emitAgents();
    await drainQueue();
    await expectHeld(rig);
    expect(desk.store.runs.getStageRun((await load(desk, auth, first)).runs[0]?.id ?? "")?.last_message ?? null).toBeNull();

    await finishLiveTurn(session, agent, "turn-2");
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect((await load(desk, auth, first)).runs[0]?.status).toBe("awaiting_delivery");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("keeps the slot when an unbound wait idles without a turn id, and replaces itself after a mismatched idle", async () => {
    const rig = await queuedPair("无回合号");
    const { session, desk, auth, project, first, second, agent } = rig;
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await drainQueue();
    expect(session.pendingWaitCount()).toBe(1);

    session.releaseWait({ status: "idle", error: null, lastMessage: "没有回合号", turnId: null });
    await drainQueue();
    await expectHeld(rig);
    expect(desk.store.runs.getStageRun((await load(desk, auth, first)).runs[0]?.id ?? "")?.last_message ?? null).toBeNull();

    session.releaseWait({ status: "idle", error: null, lastMessage: "更旧的回合", turnId: "turn-1" });
    await drainQueue();
    await expectHeld(rig);

    await finishLiveTurn(session, agent, "turn-2");
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect((await load(desk, auth, first)).runs[0]?.status).toBe("awaiting_delivery");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("does not leave a blocker when finishFromWait drops the turn id of an old permission", async () => {
    const rig = await queuedPair("旧权限");
    const { session, desk, auth, project, first, second, agent } = rig;
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await drainQueue();

    const stale = finishFromWait({
      status: "idle",
      error: null,
      lastMessage: "旧权限正文",
      final: {
        id: agent.id,
        status: "idle",
        updatedAt: "2026-11-23T00:00:01.000Z",
        activeTurn: { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" },
        pendingPermissions: [{
          id: "perm_old",
          name: "write",
          kind: "filesystem",
          title: "上一回合要批准写文件",
        }],
      },
    });
    expect(stale.status).toBe("permission");
    expect(stale.error).toBe("上一回合要批准写文件");
    expect(stale.turnId ?? null).toBeNull();
    expect(stale.finalActivity).toEqual({ status: "idle", turnId: "turn-1", permissions: 1 });
    session.releaseWait(stale);
    await drainQueue();

    const held = await load(desk, auth, first);
    expect(held.task.workflowState).toBe("running");
    expect(held.task.status).toBe("in_progress");
    expect(held.runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(session.pendingWaitCount()).toBe(1);
    expect(desk.store.runs.getStageRun(held.runs[0]?.id ?? "")?.last_message ?? null).toBeNull();

    await finishLiveTurn(session, agent, "turn-2");
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
  });

  it("does not fail the run when a newer turn starts while an older error is still being inspected", async () => {
    const rig = await queuedPair("报错在途");
    const { session, desk, auth, project, first, second, agent } = rig;
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:01.000Z" };
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    await drainQueue();
    let releaseInspect = (): void => {};
    session.refreshGate = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });
    session.releaseWait({ status: "error", error: "旧回合崩了", lastMessage: "旧报错正文", turnId: "turn-1" });
    await until(() => session.refreshCalls >= 1);

    agent.status = "running";
    agent.lastError = null;
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await drainQueue();
    expect(session.pendingWaitCount()).toBe(1);

    releaseInspect();
    session.refreshGate = null;
    await drainQueue();

    const held = await load(desk, auth, first);
    const runId = held.runs[0]?.id ?? "";
    expect(held.task.workflowState).toBe("running");
    expect(held.task.status).toBe("in_progress");
    expect(held.runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(session.pendingWaitCount()).toBe(1);
    expect(desk.store.auth.activeRunTokens(runId)).toHaveLength(1);
    expect(desk.store.runs.getStageRun(runId)?.last_message ?? null).toBeNull();
    expect(desk.store.runs.getStageRun(runId)?.error ?? null).toBeNull();

    await finishLiveTurn(session, agent, "turn-2");
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("does not fail the run when finishFromWait reports an error beside a still-running final", async () => {
    const rig = await queuedPair("旧错误回执");
    const { session, desk, auth, project, first, second, agent } = rig;
    agent.status = "running";
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" };
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await drainQueue();

    const stale = finishFromWait({
      status: "error",
      error: "旧回合崩了",
      lastMessage: "旧报错正文",
      final: {
        id: agent.id,
        status: "running",
        updatedAt: "2026-11-23T00:00:02.000Z",
        activeTurn: { turnId: "turn-2", startedAt: "2026-11-23T00:00:02.000Z" },
      },
    });
    expect(stale.status).toBe("error");
    expect(stale.error).toBe("旧回合崩了");
    expect(stale.turnId ?? null).toBeNull();
    expect(stale.finalActivity).toEqual({ status: "running", turnId: "turn-2", permissions: 0 });
    session.releaseWait(stale);
    await drainQueue();

    const held = await load(desk, auth, first);
    const runId = held.runs[0]?.id ?? "";
    expect(held.task.workflowState).toBe("running");
    expect(held.task.status).toBe("in_progress");
    expect(held.runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(session.pendingWaitCount()).toBe(1);
    expect(desk.store.auth.activeRunTokens(runId)).toHaveLength(1);
    expect(desk.store.runs.getStageRun(runId)?.last_message ?? null).toBeNull();
    expect(desk.store.runs.getStageRun(runId)?.error ?? null).toBeNull();

    await finishLiveTurn(session, agent, "turn-2");
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);
  });

  it("resumes a parked agent over the concurrency cap without starting the queued task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "超限", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const first = await makeTask(desk, auth, project, "先跑", templateId);
    const second = await makeTask(desk, auth, project, "占槽", templateId);
    const third = await makeTask(desk, auth, project, "再排队", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    session.releaseWait({ status: "idle", error: null, lastMessage: "先停" });
    const firstAgent = session.agents[0];
    if (!firstAgent) throw new Error("missing agent");
    firstAgent.status = "idle";
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect((await json(desk, auth, "POST", `/api/tasks/${third}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, third)).task.workflowState).toBe("waiting_slot");
    expect(session.creates).toHaveLength(2);
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);

    firstAgent.status = "running";
    firstAgent.activeTurn = { turnId: "turn-resume", startedAt: "2026-11-23T00:00:04.000Z" };
    firstAgent.updatedAt = "2026-11-23T00:00:04.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
    expect((await load(desk, auth, first)).runs[0]?.status).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("running");
    expect((await load(desk, auth, third)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(2);
    expect(session.creates).toHaveLength(2);

    const secondAgent = session.agents[1];
    if (!secondAgent) throw new Error("missing second agent");
    secondAgent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "占槽的停下" });
    await until(async () => (await load(desk, auth, second)).task.workflowState === "awaiting_delivery");
    await drainQueue();
    expect((await load(desk, auth, first)).task.workflowState).toBe("running");
    expect((await load(desk, auth, third)).task.workflowState).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(2);

    firstAgent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "恢复的再停" });
    await until(async () => (await load(desk, auth, first)).task.workflowState === "awaiting_delivery");
    await until(async () => (await load(desk, auth, third)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(session.creates).toHaveLength(3);
  });

  it("switches a parked agent on quota, parks an exhausted candidate with its token, and reoccupies a slot for a permission", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const switched = await startAgent(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    session.releaseWait({ status: "idle", error: null, lastMessage: "停在配额前" });
    await until(async () => (await load(desk, auth, switched)).task.workflowState === "awaiting_delivery");
    const switchAgent = session.agents[0];
    if (!switchAgent) throw new Error("missing agent");
    switchAgent.status = "error";
    switchAgent.lastError = "HTTP 429 rate limit";
    switchAgent.updatedAt = "2026-11-23T01:00:00.000Z";
    session.emitAgents();
    await until(() => session.switches.length === 1);
    const switchedDetail = await load(desk, auth, switched);
    expect(switchedDetail.runs[0]?.fallbackHistory[0]).toMatchObject({ mode: "in_place", toProvider: "omp/cursor/grok-4.7" });
    expect(switchedDetail.runs[0]?.candidateIndex).toBe(1);

    const failedSession = new FakeSession();
    failedSession.holdWaits = true;
    const failedDesk = await boot(failedSession);
    const failedAuth = await login(failedDesk.app, failedDesk.passphrase);
    const failedTask = await startAgent(failedDesk, failedAuth, failedSession, ["omp/viate/grok-4.7"]);
    failedSession.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(failedDesk, failedAuth, failedTask)).task.workflowState === "awaiting_delivery");
    const failedRun = failedDesk.store.tasks.getTask(failedTask)?.current_run_id ?? "";
    const failedTokens = failedDesk.store.auth.activeRunTokens(failedRun).map((row) => row.id);
    expect(failedTokens).toHaveLength(1);
    const failedAgent = failedSession.agents[0];
    if (!failedAgent) throw new Error("missing agent");
    failedAgent.status = "error";
    failedAgent.lastError = "429 insufficient_quota";
    failedAgent.updatedAt = "2026-11-23T02:00:00.000Z";
    failedSession.emitAgents();
    await until(() => (failedDesk.store.runs.getStageRun(failedRun)?.error ?? null) !== null);
    const exhausted = await load(failedDesk, failedAuth, failedTask);
    expect(exhausted.task.workflowState).toBe("awaiting_delivery");
    expect(exhausted.runs[0]?.status).toBe("awaiting_delivery");
    expect(failedDesk.store.runs.getStageRun(failedRun)).toMatchObject({
      status: "awaiting_delivery",
      candidate_index: 0,
    });
    const exhaustedError = failedDesk.store.runs.getStageRun(failedRun)?.error ?? "";
    expect(exhaustedError).toContain("429 insufficient_quota");
    expect(exhaustedError).toContain("没有可切换的目标模型");
    expect(failedDesk.store.auth.activeRunTokens(failedRun).map((row) => row.id)).toEqual(failedTokens);

    const permissionSession = new FakeSession();
    permissionSession.holdWaits = true;
    const permissionDesk = await boot(permissionSession);
    const permissionAuth = await login(permissionDesk.app, permissionDesk.passphrase);
    const connectionId = await connect(permissionDesk, permissionAuth);
    const project = await makeProject(permissionDesk, permissionAuth, "权限", connectionId, 1);
    const templateId = await makeTemplate(permissionDesk, permissionAuth, [stage("开发", 0, "agent", ["omp/viate/grok-4.7"])]);
    const permissionTask = await makeTask(permissionDesk, permissionAuth, project, "要权限", templateId);
    expect((await json(permissionDesk, permissionAuth, "POST", `/api/tasks/${permissionTask}/start`, {})).status).toBe(200);
    permissionSession.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(permissionDesk, permissionAuth, permissionTask)).task.workflowState === "awaiting_delivery");
    expect(activeRunningTaskCount(permissionDesk.store, project)).toBe(0);
    const permissionAgent = permissionSession.agents[0];
    if (!permissionAgent) throw new Error("missing agent");
    permissionAgent.status = "idle";
    permissionAgent.updatedAt = "2026-11-23T03:00:00.000Z";
    permissionAgent.pendingPermissions = [{
      id: "perm_1",
      name: "write",
      kind: "filesystem",
      title: "需要批准写文件",
      description: null,
    }];
    permissionSession.emitAgents();
    await until(async () => (await load(permissionDesk, permissionAuth, permissionTask)).task.workflowState === "blocked");
    const blocked = await load(permissionDesk, permissionAuth, permissionTask);
    expect(blocked.task.status).toBe("blocked");
    expect(blocked.runs[0]?.status).toBe("running");
    expect(activeRunningTaskCount(permissionDesk.store, project)).toBe(1);
  });

  it("leaves an auto-reject park frozen and still lets a person approve it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "挂起", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", 0),
      stage("审查", 1),
      stage("验收", 2, "human_only"),
    ]);
    const taskId = await makeTask(desk, auth, project, "到顶", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const dev = (await load(desk, auth, taskId)).runs[0];
    if (!dev) throw new Error("missing dev run");
    await desk.engine.deliverStage(taskId, dev.id, { kind: "agent", name: "开发 #1", stageRunId: dev.id }, { summary: "开发完成" });
    await desk.bridge.drain();
    const review = await load(desk, auth, taskId);
    const reviewRun = review.runs.find((run) => run.status === "running");
    const reviewStage = review.stages.find((item) => item.name === "审查");
    if (!reviewRun || !reviewStage) throw new Error("missing review");
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2, max_rejects = 1 WHERE id = ?").run(taskId);
    desk.store.db.prepare("UPDATE task_stages SET default_reject_position = 0 WHERE id = ?").run(reviewStage.id);
    const token = desk.store.auth.activeRunTokens(reviewRun.id)[0];
    if (!token) throw new Error("missing review token");
    const creates = session.creates.length;
    await expect(desk.engine.rejectByRunToken(
      { taskId, stageRunId: reviewRun.id, tokenId: token.id, name: "审查 #1" },
      { reason: "到顶" },
    )).rejects.toMatchObject({ status: 409, code: "auto_reject_limit" });
    const parked = await load(desk, auth, taskId);
    expect(parked.task.workflowState).toBe("waiting_human");
    expect(parked.runs.find((run) => run.id === reviewRun.id)?.status).toBe("waiting_human");
    expect(desk.store.runs.getStageRun(reviewRun.id)?.auto_reject_parked).toBe(1);

    const agent = session.agents.at(-1);
    if (!agent) throw new Error("missing review agent");
    agent.status = "running";
    agent.updatedAt = "2026-11-23T04:00:00.000Z";
    session.emitAgents();
    agent.pendingPermissions = [{ id: "perm_park", name: "write", kind: "filesystem", title: "不该恢复", description: null }];
    agent.updatedAt = "2026-11-23T04:00:01.000Z";
    session.emitAgents();
    agent.pendingPermissions = [];
    agent.status = "error";
    agent.lastError = "HTTP 429 rate limit";
    agent.updatedAt = "2026-11-23T04:00:02.000Z";
    session.emitAgents();
    const frozen = await load(desk, auth, taskId);
    expect(frozen.task.workflowState).toBe("waiting_human");
    expect(frozen.task.status).toBe("awaiting_review");
    expect(desk.store.runs.getStageRun(reviewRun.id)?.status).toBe("waiting_human");
    expect(desk.store.runs.getStageRun(reviewRun.id)?.auto_reject_parked).toBe(1);
    expect(session.creates).toHaveLength(creates);
    expect(session.switches).toHaveLength(0);

    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${reviewStage.id}/approve`, {
      summary: "人通过挂起的审查",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    const next = await load(desk, auth, taskId);
    expect(next.stages.map((item) => item.status)).toEqual(["delivered", "delivered", "active"]);
    expect(next.task.workflowState).toBe("waiting_human");
    expect(next.runs.find((run) => run.status === "waiting_human")?.kind).toBe("human_only");
  });

  it("lets a person or the agent deliver a running or awaiting_delivery agent", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "通过", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0), stage("验收", 1, "human_only")]);

    const runningId = await makeTask(desk, auth, project, "跑着通过", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${runningId}/start`, {})).status).toBe(200);
    const running = await load(desk, auth, runningId);
    expect(running.runs[0]?.status).toBe("running");
    const approvedRunning = await json(desk, auth, "POST", `/api/tasks/${runningId}/stages/${running.stages[0]!.id}/approve`, {
      summary: "人在运行中通过",
      expectedRunId: desk.store.tasks.getTask(runningId)?.current_run_id,
    });
    expect(approvedRunning.status).toBe(200);
    expect((await load(desk, auth, runningId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);

    const parkedId = await makeTask(desk, auth, project, "停下通过", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${parkedId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(desk, auth, parkedId)).task.workflowState === "awaiting_delivery");
    const parked = await load(desk, auth, parkedId);
    const approvedParked = await json(desk, auth, "POST", `/api/tasks/${parkedId}/stages/${parked.stages[0]!.id}/approve`, {
      summary: "人在待补交付通过",
      expectedRunId: desk.store.tasks.getTask(parkedId)?.current_run_id,
    });
    expect(approvedParked.status).toBe(200);
    expect((await load(desk, auth, parkedId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);

    const deliveredId = await makeTask(desk, auth, project, "代理交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${deliveredId}/start`, {})).status).toBe(200);
    const live = await load(desk, auth, deliveredId);
    await desk.engine.deliverStage(
      deliveredId,
      live.runs[0]!.id,
      { kind: "agent", name: "开发 #1", stageRunId: live.runs[0]!.id },
      { summary: "代理交付" },
    );
    expect((await load(desk, auth, deliveredId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);
  });

  it("maps both legacy agent kinds and leaves every other stage_run column alone", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-agent-kind-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.pragma("foreign_keys = ON");
    raw.exec(OLD_KIND_SCHEMA);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧', '', 't0', 't0')").run();
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '说明', 't0', 't0')").run();
    const stageRows = [
      ["stg_auto", 0, "自动", "agent_auto", "自动指令"],
      ["stg_human", 1, "人机", "agent_human", "不要改写角色指令"],
      ["stg_only", 2, "人工", "human_only", "人工指令"],
      ["stg_delay", 3, "等待", "delay", "定时指令"],
    ];
    for (const [id, position, name, kind, prompt] of stageRows) {
      raw.prepare(`INSERT INTO workflow_stages(
        id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace,
        delay_seconds, auto_advance, allow_agent_reject, max_rejects, created_at, updated_at
      ) VALUES (?, 'tpl_old', ?, ?, ?, ?, '[{"provider":"omp/keep"}]', 0, NULL, 1, 1, 3, 't0', 't0')`).run(id, position, name, kind, prompt);
    }
    const runs = [
      runSeed("run_wait", "tsk_wait", "tstg_wait", "stg_auto", "agent_auto", "waiting_human", 0, null, 1),
      runSeed("run_parked", "tsk_parked", "tstg_parked", "stg_human", "agent_human", "waiting_human", 1, null, 2),
      runSeed("run_await", "tsk_await", "tstg_await", "stg_auto", "agent_auto", "awaiting_delivery", 0, null, 3),
      runSeed("run_running", "tsk_running", "tstg_running", "stg_human", "agent_human", "running", 0, null, 4),
      runSeed("run_timer", "tsk_timer", "tstg_timer", "stg_delay", "delay", "waiting_timer", 0, "2026-12-01T00:00:00.000Z", 5),
      runSeed("run_done", "tsk_done", "tstg_done", "stg_only", "human_only", "delivered", 0, null, 6),
    ];
    for (const run of runs) {
      raw.prepare(`INSERT INTO tasks(
        id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action,
        acceptance_criteria, created_at, updated_at
      ) VALUES (?, 'prj_old', ?, '', 'in_progress', 'human', '负责人', '负责人', '', '', ?, ?)`).run(run.taskId, run.taskId, run.startedAt, run.updatedAt);
      raw.prepare(`INSERT INTO task_stages(
        id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace,
        auto_advance, allow_agent_reject, max_rejects, status, created_at, updated_at
      ) VALUES (?, ?, ?, 0, ?, ?, ?, '[{"provider":"omp/keep"}]', 0, 1, 1, 3, 'active', ?, ?)`).run(
        run.stageId,
        run.taskId,
        run.sourceId,
        run.stageId,
        run.kind,
        `角色-${run.id}`,
        run.startedAt,
        run.updatedAt,
      );
      raw.prepare(`INSERT INTO stage_runs(
        id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_agent_title,
        paseo_workspace_id, provider, candidate_index, fallback_history_json, spawn_nonce, unreconciled_nonce,
        pending_switch_json, cwd, wake_at, delivery_summary, delivered_by, last_message, error, started_at,
        finished_at, updated_at, auto_reject_parked
      ) VALUES (?, ?, ?, 1, ?, ?, 'con_old', ?, ?, 'ws_old', 'omp/keep', ?, ?, 'nonce', NULL, NULL, '/work', ?, ?, '人', ?, ?, ?, ?, ?, ?)`).run(
        run.id,
        run.taskId,
        run.stageId,
        run.kind,
        run.status,
        `agt_${run.id}`,
        `标题-${run.id}`,
        run.candidateIndex,
        run.history,
        run.wakeAt,
        run.summary,
        run.lastMessage,
        run.error,
        run.startedAt,
        run.finishedAt,
        run.updatedAt,
        run.parked,
      );
    }
    raw.prepare(`INSERT INTO run_tokens(id, stage_run_id, task_id, token_hash, actor_name, created_at, revoked_at)
      VALUES ('rtok_old', 'run_running', 'tsk_running', 'hash_old', '开发 #1', 't0', NULL)`).run();
    raw.prepare(`INSERT INTO comments(id, task_id, stage_run_id, actor_type, actor_name, body, created_at)
      VALUES ('cmt_old', 'tsk_running', 'run_running', 'human', '负责人', '还在', 't0')`).run();
    const before = {
      stages: raw.prepare("SELECT * FROM workflow_stages ORDER BY id").all() as Array<Record<string, unknown>>,
      taskStages: raw.prepare("SELECT * FROM task_stages ORDER BY id").all() as Array<Record<string, unknown>>,
      runs: raw.prepare("SELECT * FROM stage_runs ORDER BY id").all() as Array<Record<string, unknown>>,
    };
    raw.close();

    const store = new FolioStore(file);
    expect(store.db.pragma("foreign_key_check")).toEqual([]);
    expect(store.db.pragma("foreign_keys", { simple: true })).toBe(1);
    assertKindMapped(before.stages, store.db.prepare("SELECT * FROM workflow_stages ORDER BY id").all() as Array<Record<string, unknown>>);
    assertKindMapped(before.taskStages, store.db.prepare("SELECT * FROM task_stages ORDER BY id").all() as Array<Record<string, unknown>>);
    assertKindMapped(before.runs, store.db.prepare("SELECT * FROM stage_runs ORDER BY id").all() as Array<Record<string, unknown>>);
    expect(store.runs.getStageRun("run_wait")?.status).toBe("waiting_human");
    expect(store.runs.getStageRun("run_wait")?.auto_reject_parked).toBe(0);
    expect(store.runs.getStageRun("run_parked")?.status).toBe("waiting_human");
    expect(store.runs.getStageRun("run_parked")?.auto_reject_parked).toBe(1);
    expect(store.runs.getStageRun("run_timer")?.wake_at).toBe("2026-12-01T00:00:00.000Z");
    expect(store.templates.listWorkflowStages("tpl_old").find((stage) => stage.position === 1)?.prompt_template).toBe("不要改写角色指令");
    expect(() => store.db.prepare(`INSERT INTO workflow_stages(
      id, template_id, position, name, kind, created_at, updated_at
    ) VALUES ('stg_nope', 'tpl_old', 9, '坏', 'agent_auto', 't9', 't9')`).run()).toThrow(/CHECK constraint failed/);
    store.db.exec("CREATE INDEX idx_agent_kind_probe ON workflow_stages(name)");
    store.close();

    const again = new FolioStore(file);
    expect(again.db.pragma("foreign_key_check")).toEqual([]);
    expect(again.runs.getStageRun("run_running")?.status).toBe("running");
    expect(again.runs.getStageRun("run_done")?.status).toBe("delivered");
    expect(again.runs.getStageRun("run_await")?.kind).toBe("agent");
    expect(again.collaboration.getComment("cmt_old")?.body).toBe("还在");
    expect(again.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_kind_probe'").get()).toEqual({
      name: "idx_agent_kind_probe",
    });
    expect(again.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%delay_rebuild%'").all()).toEqual([]);
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("treats a leftover unparked waiting_human agent run as awaiting delivery", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "遗留", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("澄清", 0), stage("验收", 1, "human_only")]);
    const taskId = await makeTask(desk, auth, project, "旧人机", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "先停" });
    await until(async () => (await load(desk, auth, taskId)).runs[0]?.status === "awaiting_delivery");
    const runId = (await load(desk, auth, taskId)).runs[0]!.id;
    desk.store.db.prepare("UPDATE stage_runs SET status = 'waiting_human' WHERE id = ?").run(runId);
    desk.store.db.prepare("UPDATE tasks SET workflow_state = 'waiting_human', status = 'awaiting_review' WHERE id = ?").run(taskId);
    expect(desk.store.runs.getStageRun(runId)?.kind).toBe("agent");
    expect(activeRunningTaskCount(desk.store, project)).toBe(0);
    const inbox = await inboxItems(desk, auth);
    expect(inbox.find((item) => item.taskId === taskId)).toMatchObject({
      reason: "awaiting_delivery",
      detail: DELIVERY_DETAIL,
    });
    expect(inboxBadge({ reason: "awaiting_delivery", stageKind: "agent" })).toBe("待补交付");

    const firstAgent = session.agents[0];
    if (!firstAgent) throw new Error("missing agent");
    firstAgent.status = "idle";
    const resumeId = await makeTask(desk, auth, project, "还能恢复", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${resumeId}/start`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(2);
    const resumeRun = (await load(desk, auth, resumeId)).runs[0]!;
    session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(desk, auth, resumeId)).runs.some((run) => run.id === resumeRun.id && run.status === "awaiting_delivery"));
    desk.store.db.prepare("UPDATE stage_runs SET status = 'waiting_human' WHERE id = ?").run(resumeRun.id);
    desk.store.db.prepare("UPDATE tasks SET workflow_state = 'waiting_human', status = 'awaiting_review' WHERE id = ?").run(resumeId);
    const agent = session.agents[1];
    if (!agent) throw new Error("missing second agent");
    agent.status = "running";
    agent.updatedAt = "2026-11-23T05:00:00.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, resumeId)).task.workflowState === "running");
    expect((await load(desk, auth, resumeId)).runs[0]?.status).toBe("running");
    expect((await load(desk, auth, resumeId)).activity.some((item) => item.kind === "stage_resumed")).toBe(true);

    const stageId = (await load(desk, auth, taskId)).stages[0]!.id;
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, {
      summary: "人通过遗留等待",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    expect((await load(desk, auth, taskId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);
  });

  it("rejects the old agent kind names and echoes agent", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const before = desk.store.templates.listWorkflowTemplates().length;
    for (const kind of ["agent_auto", "agent_human"]) {
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `旧类型-${kind}`,
        stages: [{ name: "开发", kind, position: 0, provider: "omp/viate/grok-4.7" }],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "bad_kind", message: "阶段类型只能是 agent、human_only 或 delay。" },
      });
    }
    expect(desk.store.templates.listWorkflowTemplates()).toHaveLength(before);

    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "新 Agent",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/viate/grok-4.7" }],
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { template: { id: string; stages: Array<{ kind: string }> } };
    expect(createdBody.template.stages.map((item) => item.kind)).toEqual(["agent"]);
    const loaded = await json(desk, auth, "GET", `/api/templates/${createdBody.template.id}`, undefined);
    expect(loaded.status).toBe(200);
    expect((await loaded.json() as { template: { stages: Array<{ kind: string }> } }).template.stages[0]?.kind).toBe("agent");

    const human = await json(desk, auth, "POST", "/api/templates", {
      name: "纯人工仍可用",
      stages: [{ name: "验收", kind: "human_only", position: 0 }],
    });
    expect(human.status).toBe(201);

    const token = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
    const secret = ((await token.json()) as { secret: string }).secret;
    for (const kind of ["agent_auto", "agent_human"]) {
      const mcp = await mcpCall(desk, secret, { name: `MCP-${kind}`, stages: [{ name: "开发", kind, position: 0 }] });
      expect(mcp.isError).toBe(true);
      expect(mcp.body).toMatchObject({ status: 400, code: "bad_kind" });
    }
    expect(desk.store.templates.listWorkflowTemplates().filter((item) => item.name.startsWith("MCP-") || item.name.startsWith("旧类型-"))).toEqual([]);
    const ok = await mcpCall(desk, secret, {
      name: "MCP Agent",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/viate/grok-4.7" }],
    });
    expect(ok.isError).toBe(false);
    expect(ok.body.template?.stages?.[0]?.kind).toBe("agent");
  });

  it("uses one neutral mode sentence for injected and uninjected agents", async () => {
    const on = new FakeSession();
    on.holdWaits = true;
    const onDesk = await boot(on);
    const onAuth = await login(onDesk.app, onDesk.passphrase);
    await startAgent(onDesk, onAuth, on, ["omp/viate/grok-4.7"]);
    const onOptions = on.creates[0]!.options;
    const onPrompt = onOptions.prompt;
    expect(onPrompt).not.toMatch(MODE_LINE);
    const onRead = await onDesk.app.request(`http://localhost/api/agent/v1/tasks/${onOptions.env!.FOLIO_TASK_ID}/context?mode=stage`, { headers: { authorization: `Bearer ${onOptions.env!.FOLIO_TOKEN}` } });
    const onBody = await onRead.json() as { currentStage: { kind: string; promptTemplateInPrompt?: boolean }; rules: { modeGuidance?: string; deliveryGuidance: string } };
    expect(onBody).toMatchObject({ currentStage: { kind: "agent", promptTemplateInPrompt: true }, rules: { deliveryGuidance: expect.stringContaining("deliver_stage") } });
    expect(onBody.rules.modeGuidance).toBeUndefined();
    expect(onPrompt).not.toContain("本宿主机未注入 Folio MCP");
    expect(onPrompt).not.toContain("本阶段请在 Paseo 里和人确认口径或方案");

    const off = new FakeSession();
    off.holdWaits = true;
    const offDesk = await boot(off);
    const offAuth = await login(offDesk.app, offDesk.passphrase);
    const connectionId = await connect(offDesk, offAuth);
    expect((await json(offDesk, offAuth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(offDesk, offAuth, "关闭", connectionId, 0);
    const templateId = await makeTemplate(offDesk, offAuth, [stage("开发", 0)]);
    const taskId = await makeTask(offDesk, offAuth, project, "切换", templateId);
    expect((await json(offDesk, offAuth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const offPrompt = off.creates[0]?.options.prompt ?? "";
    expect(offPrompt).toBe(onPrompt.replace(onOptions.env!.FOLIO_TASK_ID!, taskId));
    expect(offPrompt).not.toMatch(/did not inject Folio MCP or a stage token|pre-authorized/i);
    expect(onPrompt).not.toMatch(/did not inject Folio MCP or a stage token|pre-authorized/i);
    expect(offPrompt).toBe(expectedStartupPrompt(taskId, "切换"));
    expect(onPrompt).toBe(expectedStartupPrompt(onOptions.env!.FOLIO_TASK_ID!, "切换"));
    expect(onOptions.systemPrompt).toContain("<stage-instructions>\n开发角色\n</stage-instructions>");
    expect(off.creates[0]?.options.systemPrompt).toBe(onOptions.systemPrompt);
  });

  it("omits the stage-instructions block when the stage prompt is empty", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "空提示", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [{ ...stage("开发", 0), promptTemplate: "   " }]);
    const taskId = await makeTask(desk, auth, project, "空白", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const prompt = session.creates[0]?.options.prompt ?? "";
    expect(prompt).toBe(expectedStartupPrompt(taskId, "空白"));
    expect(prompt.split("\n")).toHaveLength(4);
    expect(prompt).not.toContain("Stage instructions:");
    expect(session.creates[0]?.options.systemPrompt).toBeUndefined();
  });

  it("writes the clarify role prompt only when the standard template is inserted", () => {
    const store = new FolioStore(":memory:");
    const first = seedStandardWorkflowTemplate(store.templates);
    expect(first).toEqual({ id: STANDARD_TEMPLATE_ID, created: true });
    const stages = store.templates.listWorkflowStages(first.id);
    expect(stages.map((stage) => stage.kind)).toEqual(["agent", "agent", "agent", "agent", "human_only"]);
    expect(stages[0]?.prompt_template).toBe(CLARIFY_PROMPT);
    expect(stages.slice(1).map((stage) => stage.prompt_template)).toEqual(["", "", "", ""]);
    store.db.prepare("UPDATE workflow_stages SET prompt_template = '别回写' WHERE template_id = ? AND position = 0").run(first.id);
    expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: false });
    expect(store.templates.listWorkflowStages(first.id)[0]?.prompt_template).toBe("别回写");
    store.close();
  });
});

function assertKindMapped(before: Array<Record<string, unknown>>, after: Array<Record<string, unknown>>): void {
  expect(after).toHaveLength(before.length);
  for (const [index, row] of before.entries()) {
    const next = after[index];
    if (!next) throw new Error("missing migrated row");
    for (const [key, value] of Object.entries(row)) {
      if (key === "allow_agent_reject" || key === "max_rejects") {
        expect(Object.hasOwn(next, key), `${String(row.id)}.${key}`).toBe(false);
        continue;
      }
      if (key === "kind") {
        const mapped = value === "agent_auto" || value === "agent_human" ? "agent" : value;
        expect(next.kind, String(row.id)).toBe(mapped);
        continue;
      }
      expect(next[key], `${String(row.id)}.${key}`).toEqual(value);
    }
  }
}

function runSeed(
  id: string,
  taskId: string,
  stageId: string,
  sourceId: string,
  kind: string,
  status: string,
  parked: number,
  wakeAt: string | null,
  index: number,
) {
  return {
    id,
    taskId,
    stageId,
    sourceId,
    kind,
    status,
    parked,
    wakeAt,
    candidateIndex: index,
    history: JSON.stringify([{ mode: "in_place", marker: id }]),
    summary: `摘要-${id}`,
    lastMessage: `输出-${id}`,
    error: status === "delivered" ? null : `错误-${id}`,
    startedAt: `2026-01-01T00:00:0${index}.000Z`,
    finishedAt: status === "delivered" ? "2026-02-01T00:00:00.000Z" : null,
    updatedAt: `2026-03-01T00:00:0${index}.000Z`,
  };
}

const OLD_KIND_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  reviewer_name TEXT NOT NULL,
  next_action TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_stages (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  delay_seconds INTEGER,
  wait_until TEXT,
  wait_until_time TEXT,
  wait_timezone TEXT,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  default_reject_position INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_stage_id TEXT,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  delay_seconds INTEGER,
  wait_until TEXT,
  wait_until_time TEXT,
  wait_timezone TEXT,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  default_reject_position INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'delivered', 'rejected', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE stage_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery', 'delivered', 'rejected', 'error', 'canceled')),
  connection_id TEXT,
  paseo_agent_id TEXT,
  paseo_agent_title TEXT,
  paseo_workspace_id TEXT,
  provider TEXT,
  candidate_index INTEGER NOT NULL DEFAULT 0,
  fallback_history_json TEXT NOT NULL DEFAULT '[]',
  spawn_nonce TEXT,
  unreconciled_nonce TEXT,
  pending_switch_json TEXT,
  cwd TEXT,
  wake_at TEXT,
  delivery_summary TEXT,
  delivered_by TEXT,
  last_message TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  auto_reject_parked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE run_tokens (
  id TEXT PRIMARY KEY,
  stage_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  actor_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage_run_id TEXT REFERENCES stage_runs(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('human', 'agent', 'system')),
  actor_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function stage(name: string, position: number, kind: "agent" | "human_only" = "agent", providers = ["omp/viate/grok-4.7"]) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: kind === "agent" ? providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })) : [],
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

type StageDraft = {
  name: string;
  kind: "agent" | "human_only";
  position: number;
  promptTemplate: string;
  modelCandidates: Array<{ provider: string; modeId: null; thinkingOptionId: null }>;
  autoAdvance: boolean;
  isolateWorkspace: boolean;
};

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-agent-kind-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function makeProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
  connectionId: string,
  maxConcurrency: number,
): Promise<string> {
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

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: StageDraft[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    catalogConnectionId: stages.some((item) => item.kind === "agent") ? catalogConnectionFor(desk.store) : undefined,
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "把功能做完",
    acceptanceCriteria: "人能验收",
    templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function startAgent(desk: OpenedFolio, auth: { cookie: string; csrf: string }, session: FakeSession, providers: string[]): Promise<string> {
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
  const templateId = await makeTemplate(desk, auth, [stage("开发", 0, "agent", providers)]);
  const taskId = await makeTask(desk, auth, project, "切换", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  expect(session.creates.length).toBeGreaterThan(0);
  return taskId;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{
      id: string;
      kind: string;
      status: string;
      candidateIndex: number;
      fallbackHistory: Array<{ mode: string; toProvider?: string }>;
    }>;
    activity: Array<{ kind: string; body: string }>;
  }>;
}

async function inboxItems(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const response = await desk.app.request("http://localhost/api/inbox", authed(auth));
  expect(response.status).toBe(200);
  return ((await response.json()) as { items: Array<{ taskId: string; reason: string; detail: string; stageKind: string | null }> }).items;
}

function json(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  method: string,
  pathname: string,
  body: unknown,
): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function mcpCall(
  desk: OpenedFolio,
  secret: string,
  arguments_: { name: string; catalogConnectionId?: string; stages: unknown[] },
): Promise<{ isError: boolean; body: { status?: number; code?: string; template?: { stages?: Array<{ kind?: string }> } } }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_template", arguments: arguments_ },
    }),
  });
  const payload = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  const text = payload.result?.content?.[0]?.text ?? "{}";
  return { isError: payload.result?.isError === true, body: JSON.parse(text) as { status?: number; code?: string; template?: { stages?: Array<{ kind?: string }> } } };
}

type HeldRig = {
  session: FakeSession;
  desk: OpenedFolio & { root: string; passphrase: string };
  auth: { cookie: string; csrf: string };
  project: string;
  first: string;
  second: string;
  agent: NonNullable<FakeSession["agents"][number]>;
};

async function queuedPair(label: string): Promise<HeldRig> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, label, connectionId, 1);
  const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
  const first = await makeTask(desk, auth, project, "先跑", templateId);
  const second = await makeTask(desk, auth, project, "候补", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
  expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
  const agent = session.agents[0];
  if (!agent) throw new Error("missing agent");
  return { session, desk, auth, project, first, second, agent };
}

async function expectHeld(rig: HeldRig): Promise<void> {
  const held = await load(rig.desk, rig.auth, rig.first);
  expect(held.task.workflowState).toBe("running");
  expect(held.task.status).toBe("in_progress");
  expect(held.runs[0]?.status).toBe("running");
  expect((await load(rig.desk, rig.auth, rig.second)).task.workflowState).toBe("waiting_slot");
  expect(activeRunningTaskCount(rig.desk.store, rig.project)).toBe(1);
  expect(rig.session.creates).toHaveLength(1);
  expect(rig.session.pendingWaitCount()).toBe(1);
  expect(held.activity.some((item) => item.kind === "awaiting_delivery")).toBe(false);
}

async function finishLiveTurn(session: FakeSession, agent: HeldRig["agent"], turnId: string): Promise<void> {
  agent.status = "idle";
  agent.activeTurn = null;
  agent.pendingPermissions = [];
  agent.lastError = null;
  agent.updatedAt = "2026-11-23T00:00:09.000Z";
  session.emitAgents();
  session.releaseWait({ status: "idle", error: null, lastMessage: "这一回合结束", turnId });
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Platform clock: stage waits are real timers. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function drainQueue(): Promise<void> {
  // Terminal receipts and slot drains sit on the promise queue. Yielding lets that
  // chain finish; a wall-clock sleep would only guess that a stale idle was ignored.
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}
