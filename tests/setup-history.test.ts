import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { authed, boot, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("setup history", () => {
  it("returns metadata only until the task body allows bodies, and drops excluded or own sessions", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const live = await watchHost(desk, auth, "本机");
    const offline = insertHost(desk, "离线");
    session.failConnect = Object.assign(new Error("password=offline-secret"), { code: "connect_failed" });
    const secret = `folio_run_${"sampletoken"}`;
    const now = new Date().toISOString();
    const old = "2020-01-01T00:00:00.000Z";
    session.historyRecords = [
      record("agt_app", "整理仓库", "/work/app", "Contract", now, { "folio.task_id": "tsk_other" }),
      record("agt_secret", `title ${secret}`, "/work/secret/repo", "Secret", now),
      record("agt_old", "旧会话", "/work/old", "Old", old),
      record("agt_self", "自己的阶段", "/work/app", "Contract", now, { "folio.task_id": "tsk_placeholder" }),
    ];
    session.timelineItems.set("agt_app", [
      { type: "user_message", text: `请处理 ${secret}`, timestamp: now },
      { type: "assistant_message", text: "好的", timestamp: now },
      { type: "tool_call", text: "tool output hidden", timestamp: now },
      { type: "reasoning", text: "reasoning hidden", timestamp: now },
    ]);
    const created = await send(desk, auth, "POST", "/api/setup-task", {});
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    session.historyRecords = session.historyRecords.map((item) => item.agent.id === "agt_self"
      ? { ...item, agent: { ...item.agent, labels: { "folio.task_id": taskId } } }
      : item);
    const admin = await adminToken(desk, auth);

    const listed = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/sessions`, {});
    expect(listed.status).toBe(200);
    const body = await listed.json() as HistoryBody;
    expect(body.sessions.map((item) => item.agentId).sort()).toEqual(["agt_app", "agt_secret"]);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(body.sessions)).not.toContain("请处理");
    expect(body.hosts.find((host) => host.connectionId === offline)?.status).toBe("unreachable");
    expect(body.hosts.find((host) => host.connectionId === live)?.status).toBe("ok");
    expect(body.excludedCount).toBe(0);
    expect(body.summary.total).toBe(2);
    expect(body.summary.folioCount).toBe(1);

    const blocked = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/session`, {
      connectionId: live, agentId: "agt_app",
    });
    expect(blocked.status).toBe(403);
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe("setup_history_body_disabled");

    desk.store.tasks.updateTask(taskId, {
      description: `${desk.store.tasks.getTask(taskId)?.description}\n- 读取会话正文：是\n- 排除项目或目录：/work/secret`,
      updated_at: new Date().toISOString(),
    });
    const openedBody = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/session`, {
      connectionId: live, agentId: "agt_app",
    });
    expect(openedBody.status).toBe(200);
    const excerpt = await openedBody.json() as { entries: Array<{ role: string; text: string }>; truncated: boolean };
    expect(excerpt.entries.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(excerpt.entries[0]?.text).toContain("[REDACTED]");
    expect(JSON.stringify(excerpt)).not.toContain(secret);
    expect(JSON.stringify(excerpt)).not.toContain("tool output hidden");
    expect(JSON.stringify(excerpt)).not.toContain("reasoning hidden");

    const excluded = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/session`, {
      connectionId: live, agentId: "agt_secret",
    });
    expect(excluded.status).toBe(403);
    expect((await excluded.json() as { error: { code: string } }).error.code).toBe("setup_history_excluded");
    const again = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/sessions`, {});
    expect((await again.json() as HistoryBody).excludedCount).toBe(1);

    desk.store.tasks.updateTask(taskId, {
      description: "- 允许读取历史会话：否",
      updated_at: new Date().toISOString(),
    });
    const closed = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/sessions`, {});
    expect(closed.status).toBe(403);
    expect((await closed.json() as { error: { code: string } }).error.code).toBe("setup_history_disabled");
    const closedBody = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal/history/session`, {
      connectionId: live, agentId: "agt_app",
    });
    expect((await closedBody.json() as { error: { code: string } }).error.code).toBe("setup_history_disabled");
  });

  it("hides history tools from an ordinary stage and redacts a setup-stage comment", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth, "本机");
    const plain = await send(desk, auth, "POST", "/api/templates", {
      name: "普通",
      catalogConnectionId: host,
      stages: [{ name: "开发", kind: "agent", position: 0, promptTemplate: "做", modelCandidates: [{ provider: "omp/test-model" }], connectionId: host, cwd: "/work/app" }],
    });
    expect(plain.status).toBe(201);
    const templateId = ((await plain.json()) as { template: { id: string } }).template.id;
    const project = await send(desk, auth, "POST", "/api/projects", { name: "普通项目", defaultConnectionId: host, defaultCwd: "/work/app" });
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const task = await send(desk, auth, "POST", "/api/tasks", { projectId, title: "普通任务", templateId });
    const plainTask = ((await task.json()) as { task: { id: string } }).task.id;
    expect((await send(desk, auth, "POST", `/api/tasks/${plainTask}/start`, {})).status).toBe(200);
    const plainToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const names = toolNames(await rpc(desk, plainToken, "tools/list", {}));
    expect(names).not.toContain("list_setup_history");
    expect(names).not.toContain("create_setup_task");
    const denied = await rpc(desk, plainToken, "tools/call", { name: "list_setup_history", arguments: { taskId: plainTask } });
    expect(toolCode(denied)).toBe("setup_proposal_disabled");

    const setup = await send(desk, auth, "POST", "/api/setup-task", {
      connectionId: host, cwd: "/work/app", modelCandidates: [{ provider: "omp/test-model" }], autoStart: true,
    });
    expect(setup.status).toBe(201);
    const setupTask = ((await setup.json()) as { task: { id: string } }).task.id;
    const setupToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    expect(toolNames(await rpc(desk, setupToken, "tools/list", {}))).toEqual(expect.arrayContaining([
      "list_setup_history", "read_setup_history_session", "submit_setup_proposal",
    ]));
    expect(toolNames(await rpc(desk, setupToken, "tools/list", {}))).not.toContain("create_setup_task");
    const secret = `folio_run_${"commenttoken"}`;
    const commented = await rpc(desk, setupToken, "tools/call", { name: "add_comment", arguments: { body: `报告 ${secret}` } });
    expect(JSON.stringify(commented)).not.toContain(secret);
    expect(JSON.stringify(commented)).toContain("[REDACTED]");
    const edited = await rpc(desk, setupToken, "tools/call", { name: "update_task", arguments: { description: "改范围", reason: "不行" } });
    expect(toolCode(edited)).toBe("agent_edit_task_disabled");
    expect(desk.store.tasks.getTask(setupTask)?.project_id).toBe(DEFAULT_PROJECT_ID);
  });
});

type HistoryBody = {
  sessions: Array<{ agentId: string }>;
  hosts: Array<{ connectionId: string; status: string }>;
  excludedCount: number;
  summary: { total: number; folioCount: number };
};

function record(id: string, title: string, cwd: string, projectName: string, updatedAt: string, labels?: Record<string, string>) {
  return {
    agent: sampleAgent({ id, title, cwd, updatedAt, provider: "omp", model: "test-model", labels }),
    project: { projectName, rootPath: cwd },
  };
}

async function watchHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

function insertHost(desk: OpenedFolio, name: string): string {
  const now = new Date().toISOString();
  const id = `con_${Math.random().toString(36).slice(2, 8)}`;
  desk.store.connections.insertConnection({
    id, name, url: "ws://127.0.0.1:9/ws", transport: "direct", relay_security: null,
    watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "", server_id: null, endpoint_generation: 0, created_at: now, updated_at: now,
  });
  return id;
}

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  }));
}

function rpc(desk: OpenedFolio, token: string, method: string, params: unknown): Promise<unknown> {
  return agent(desk, token, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method, params }).then(async (response) => {
    expect(response.status).toBe(200);
    return response.json();
  });
}

function toolNames(body: unknown): string[] {
  const result = body as { result?: { tools?: Array<{ name: string }> } };
  return result.result?.tools?.map((tool) => tool.name) ?? [];
}

function toolCode(body: unknown): string | undefined {
  const result = body as { result?: { content?: Array<{ text?: string }> } };
  const text = result.result?.content?.[0]?.text;
  if (!text) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || !("code" in parsed) || typeof parsed.code !== "string") return undefined;
  return parsed.code;
}
