import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcceptanceAction, TaskDto } from "@shared/dto/task.js";
import type { ActivityDto } from "@shared/dto/collaboration.js";
import type { DispatchDto } from "@shared/dto/connection.js";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { authed, boot, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("dispatch and reconnect", () => {
  it("sends once, moves only to review, and does not approve permission", async () => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent()];
    desk.session.waits.push({ status: "idle", error: null, lastMessage: "补丁在分支上" });
    const ready = await prepare(desk);
    const first = await dispatch(desk, ready, "idem_once_01", false);
    expect(first.status).toBe(200);
    await desk.bridge.drain();
    const second = await dispatch(desk, ready, "idem_once_01", false);
    expect(second.status).toBe(200);
    expect(desk.session.sends).toHaveLength(1);
    expect(desk.session.sends[0]?.behavior).toBe("steer");
    expect(desk.session.sends[0]?.messageId).toBe("idem_once_01");
    const sent = desk.session.sends[0]!.text;
    expect(sent).toContain(`[Folio] 修一个边界\nProject: 派发\nTask ID: ${ready.taskId}`);
    expect(sent).toMatch(/Description\n看幂等[\s\S]*Acceptance criteria[^\n]*\n人验收/);
    expect(sent).toMatch(/permission requests.*Paseo.*human/i);
    expect(sent).not.toMatch(/folio_run_|desk_/);
    expect(desk.store.tasks.getDispatchByKey("idem_once_01")?.prompt).toBe(sent);
    expect(desk.session.permissionCalls).toBe(0);
    const task = await taskOf(desk, ready);
    expect(task.status).toBe("awaiting_review");
  });

  it("does not send a legacy dispatch if workflow binding wins while looking up the Agent", async () => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent()];
    const ready = await prepare(desk);
    const template = await json<{ template: { id: string } }>(desk.app.request("http://localhost/api/templates", authed(ready.auth, {
      method: "POST",
      body: JSON.stringify({ name: "人工流程", stages: [{ name: "验收", kind: "human_only" }] }),
    })));
    vi.spyOn(desk.bridge, "inspect").mockImplementationOnce(async () => {
      const start = await desk.app.request(`http://localhost/api/tasks/${ready.taskId}/start`, authed(ready.auth, {
        method: "POST", body: JSON.stringify({ templateId: template.template.id }),
      }));
      expect(start.status).toBe(200);
      return sampleAgent();
    });
    const refused = await dispatch(desk, ready, "idem_bind_01", false);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "workflow_managed" } });
    expect(desk.session.sends).toHaveLength(0);
    expect((await detailOf(desk, ready)).dispatches).toEqual([]);
  });

  it.each([
    { receipt: "idle", stage: { kind: "delay", name: "定时等待", delaySeconds: 3600 }, beforeStatus: "awaiting_review",
      workflowState: "waiting_timer", dispatchState: "turn_finished", error: null },
    { receipt: "error", stage: { kind: "human_only", name: "人工验收" }, beforeStatus: "awaiting_review",
      workflowState: "waiting_human", dispatchState: "error", error: "旧回合失败" },
  ] as const)("records a late $receipt receipt without changing a bound $stage.kind stage", async (scenario) => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent()];
    const ready = await prepare(desk);
    const template = await json<{ template: { id: string } }>(desk.app.request("http://localhost/api/templates", authed(ready.auth, {
      method: "POST",
      body: JSON.stringify({ name: scenario.stage.name, stages: [scenario.stage] }),
    })));
    desk.session.holdWaits = true;
    const result = { status: scenario.receipt, error: scenario.error, lastMessage: "旧回合输出" };
    let before: DispatchDetail;
    try {
      const sent = await json<{ dispatch: DispatchDto }>(dispatch(desk, ready, "idem_late_01", false));
      expect(sent.dispatch.state).toBe("running");
      expect((await detailOf(desk, ready)).stages).toEqual([]);
      await json(desk.app.request(`http://localhost/api/tasks/${ready.taskId}/start`, authed(ready.auth, {
        method: "POST", body: JSON.stringify({ templateId: template.template.id }),
      })));
      before = await detailOf(desk, ready);
      expect(before.task).toMatchObject({ status: scenario.beforeStatus, workflowState: scenario.workflowState });
      expect(before.stages).toHaveLength(1);
      expect(before.acceptanceAction?.kind).toBe("approve_final_stage");
    } finally {
      desk.session.releaseWait(result);
      await desk.bridge.drain();
    }
    const after = await detailOf(desk, ready);
    expect(after.dispatches).toEqual([expect.objectContaining({ state: scenario.dispatchState, paseoStatus: scenario.receipt,
      lastMessage: result.lastMessage, error: result.error })]);
    expect(after.task).toEqual(before.task);
    expect(after.stages).toEqual(before.stages);
    expect(after.runs).toEqual(before.runs);
    expect(after.acceptanceAction).toEqual(before.acceptanceAction);
    const previousActivityIds = new Set(before.activity.map(({ id }) => id));
    const receiptActivity = after.activity.filter(({ id, kind }) => kind === "dispatch" && !previousActivityIds.has(id));
    expect(receiptActivity).toEqual([expect.objectContaining({ body: expect.stringContaining("任务状态未更改") })]);
    expect(receiptActivity[0]?.body).not.toMatch(/任务进入待验收|任务改为受阻/);
  });

  it("does not send to a busy or permission-blocked agent", async () => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent({ status: "running", activeTurn: { turnId: "turn_live", startedAt: null } })];
    const ready = await prepare(desk);
    const busy = await dispatch(desk, ready, "idem_busy_01", false);
    expect(busy.status).toBe(200);
    const busyBody = (await busy.json()) as { dispatch: { state: string } };
    expect(busyBody.dispatch.state).toBe("rejected_busy");
    expect(desk.session.sends).toHaveLength(0);
    desk.session.agents = [sampleAgent({
      pendingPermissions: [{ id: "perm_1", name: "bash", kind: "tool", title: "跑测试", description: null }],
    })];
    const permission = await dispatch(desk, ready, "idem_busy_01", true);
    const permissionBody = (await permission.json()) as { dispatch: { state: string; error: string } };
    expect(permissionBody.dispatch.state).toBe("rejected_permission");
    expect(permissionBody.dispatch.error).toContain("不会代为批准");
    expect(desk.session.sends).toHaveLength(0);
    expect(desk.session.permissionCalls).toBe(0);
  });

  it("maps timeout and error without completing the task", async () => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent()];
    desk.session.waits.push({ status: "timeout", error: null, lastMessage: null });
    const ready = await prepare(desk);
    expect((await dispatch(desk, ready, "idem_time_01", false)).status).toBe(200);
    await desk.bridge.drain();
    expect((await taskOf(desk, ready)).status).toBe("in_progress");
    const detail = await detailOf(desk, ready);
    expect(detail.dispatches[0]?.state).toBe("timeout");

    desk.session.waits.push({ status: "error", error: "provider failed", lastMessage: null });
    expect((await dispatch(desk, ready, "idem_err_0001", false)).status).toBe(200);
    await desk.bridge.drain();
    expect((await taskOf(desk, ready)).status).toBe("blocked");
    const after = await detailOf(desk, ready);
    expect(after.dispatches.some((item) => item.state === "error")).toBe(true);
    expect(after.task.status).not.toBe("done");
  });

  it("marks a lost delivery unknown and does not send it again", async () => {
    const desk = await boot();
    opened.push(desk);
    desk.session.agents = [sampleAgent()];
    desk.session.failSend = Object.assign(new Error("socket dropped"), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
    const ready = await prepare(desk);
    const lost = await dispatch(desk, ready, "idem_lost_01", false);
    expect(lost.status).toBe(200);
    const body = (await lost.json()) as { dispatch: { state: string } };
    expect(body.dispatch.state).toBe("unknown");
    expect(desk.session.sends).toHaveLength(0);
    desk.session.failSend = null;
    const retry = await dispatch(desk, ready, "idem_lost_01", false);
    const retryBody = (await retry.json()) as { dispatch: { state: string } };
    expect(retryBody.dispatch.state).toBe("unknown");
    expect(desk.session.sends).toHaveLength(0);
  });

  it("refreshes a stale directory after reconnect and does not invent agents while idle", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const before = await desk.app.request("http://localhost/api/connections", authed(auth));
    const empty = (await before.json()) as { connections: unknown[] };
    expect(empty.connections).toEqual([]);
    const created = await json<{ connection: { id: string; agents: unknown[]; freshness: string } }>(desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    })));
    expect(created.connection.agents).toEqual([]);
    expect(created.connection.freshness).toBe("none");
    desk.session.agents = [sampleAgent({ status: "running", activeTurn: { turnId: "turn_z", startedAt: null } })];
    const watched = await desk.app.request(`http://localhost/api/connections/${created.connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }));
    expect(watched.status).toBe(200);
    let view = desk.bridge.viewOne(created.connection.id);
    expect(view.freshness).toBe("live");
    expect(view.agents[0]?.execution).toBe("running");
    desk.session.state = { status: "disconnected", reason: "socket closed" };
    await desk.bridge.pollOnce(created.connection.id);
    view = desk.bridge.viewOne(created.connection.id);
    expect(view.freshness).toBe("stale");
    expect(view.agents[0]?.execution).toBe("unconfirmed");
    desk.session.state = { status: "connected" };
    desk.session.agents = [sampleAgent({ status: "idle", attentionReason: "finished", requiresAttention: true })];
    const listsBefore = desk.session.listCalls;
    await desk.bridge.pollOnce(created.connection.id);
    view = desk.bridge.viewOne(created.connection.id);
    expect(desk.session.listCalls).toBeGreaterThan(listsBefore);
    expect(view.freshness).toBe("live");
    expect(view.agents[0]?.execution).toBe("finished_turn");
    expect(desk.session.sends).toHaveLength(0);
  });

  it("keeps watch_enabled and retries with backoff capped at 60s after Server disconnected, but stops on auth error or unwatch", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json<{ connection: { id: string } }>(desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "远端", url: "ws://127.0.0.1:6767/ws" }),
    })));
    const id = created.connection.id;

    vi.useFakeTimers();
    try {
      let attempts = 0;
      const session = new FakeSession();
      session.agents = [sampleAgent()];
      const bridge = new PaseoBridge(desk.store, desk.secrets, () => {
        attempts += 1;
        // Fail initial + 6 retries so backoff reaches and caps at 60_000ms, then succeed on attempt 8.
        session.failConnect = attempts < 8 ? new Error("Server disconnected") : null;
        return session;
      });
      try {
        const start = Date.now();
        await expect(bridge.watch(id)).rejects.toThrow("连接失败");
        expect(desk.store.connections.getConnection(id)?.watch_enabled).toBe(1);
        expect(bridge.viewOne(id).retrying).toBe(true);
        expect(bridge.viewOne(id).retryAttempt).toBe(1);
        expect(Date.parse(bridge.viewOne(id).nextRetryAt!) - start).toBe(2_000);

        const expectedDelays = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
        for (let idx = 0; idx < expectedDelays.length; idx += 1) {
          await vi.advanceTimersByTimeAsync(expectedDelays[idx]!);
          await bridge.drain();
          if (idx < expectedDelays.length - 1) {
            expect(bridge.isLive(id)).toBe(false);
            const nextExpected = expectedDelays[idx + 1]!;
            const scheduledDelta = Date.parse(bridge.viewOne(id).nextRetryAt!) - Date.now();
            expect(scheduledDelta).toBe(nextExpected);
          }
        }
        expect(attempts).toBe(8);
        expect(bridge.isLive(id)).toBe(true);
        expect(bridge.viewOne(id).retrying).toBe(false);
        expect(bridge.viewOne(id).retryAttempt).toBe(0);

        // Auth error is terminal: stops retrying and clears watch_enabled
        const authSession = new FakeSession();
        authSession.failConnect = new Error("401 unauthorized");
        const authBridge = new PaseoBridge(desk.store, desk.secrets, () => authSession);
        try {
          await expect(authBridge.watch(id)).rejects.toThrow("认证");
          expect(desk.store.connections.getConnection(id)?.watch_enabled).toBe(0);
          expect(authBridge.viewOne(id).retrying).toBe(false);
        } finally {
          await authBridge.shutdown();
        }
      } finally {
        await bridge.shutdown();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

async function prepare(desk: Awaited<ReturnType<typeof boot>>) {
  const auth = await login(desk.app, desk.passphrase);
  const project = await json<{ project: { id: string } }>(desk.app.request("http://localhost/api/projects", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "派发", summary: "" }),
  })));
  const task = await json<{ task: { id: string } }>(desk.app.request("http://localhost/api/tasks", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      projectId: project.project.id,
      title: "修一个边界",
      description: "看幂等",
      acceptanceCriteria: "人验收",
      status: "backlog",
    }),
  })));
  const connection = await json<{ connection: { id: string } }>(desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
  })));
  const watched = await desk.app.request(`http://localhost/api/connections/${connection.connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }));
  expect(watched.status).toBe(200);
  const linked = await desk.app.request(`http://localhost/api/tasks/${task.task.id}/associations`, authed(auth, {
    method: "POST",
    body: JSON.stringify({ connectionId: connection.connection.id, agentId: "agent_1" }),
  }));
  expect(linked.status).toBe(201);
  return { auth, taskId: task.task.id, connectionId: connection.connection.id };
}

function dispatch(desk: Awaited<ReturnType<typeof boot>>, ready: Awaited<ReturnType<typeof prepare>>, key: string, allowInterrupt: boolean) {
  return desk.app.request(`http://localhost/api/tasks/${ready.taskId}/dispatch`, authed(ready.auth, {
    method: "POST",
    body: JSON.stringify({ connectionId: ready.connectionId, agentId: "agent_1", idempotencyKey: key, allowInterrupt }),
  }));
}

async function taskOf(desk: Awaited<ReturnType<typeof boot>>, ready: Awaited<ReturnType<typeof prepare>>) {
  const detail = await detailOf(desk, ready);
  return detail.task;
}

type DispatchDetail = {
  task: TaskDto;
  dispatches: DispatchDto[];
  activity: ActivityDto[];
  stages: TaskStageDto[];
  runs: StageRunDto[];
  acceptanceAction: AcceptanceAction | null;
};

async function detailOf(desk: Awaited<ReturnType<typeof boot>>, ready: Awaited<ReturnType<typeof prepare>>): Promise<DispatchDetail> {
  const response = await desk.app.request(`http://localhost/api/tasks/${ready.taskId}`, authed(ready.auth));
  return json<DispatchDetail>(response);
}

async function json<T>(response: Response | Promise<Response>): Promise<T> {
  const resolved = await response;
  expect(resolved.ok).toBe(true);
  return resolved.json() as Promise<T>;
}
