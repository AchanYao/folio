import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { DeskStore } from "../server/db.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { WorkflowEngine } from "../server/domain/workflow.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import type { OpenConfig } from "../server/paseo/official.js";
import { extendedTools, tools as cliTools } from "../cli/mcp-tools.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "add_artifact",
  "deliver_stage",
];
const MODE_LINE = "请独立完成本阶段，结束时在回复末尾写清交付摘要。";

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("inject folio mcp", () => {
  it("turns the column on for an old host and defaults a new host to injected", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-mcp-old-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'direct',
      relay_security TEXT,
      watch_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    raw.prepare(
      "INSERT INTO connections(id, name, url, transport, relay_security, watch_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("con_old", "旧宿主机", "ws://127.0.0.1:6767/ws", "direct", null, 1, "t", "t");
    raw.close();

    const store = new DeskStore(file);
    const columns = store.db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "inject_folio_mcp")).toBe(true);
    expect(store.getConnection("con_old")?.inject_folio_mcp).toBe(1);
    store.close();

    const again = new DeskStore(file);
    expect(again.getConnection("con_old")?.inject_folio_mcp).toBe(1);
    again.close();
    rmSync(root, { recursive: true, force: true });

    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", { name: "新宿主机", url: "ws://127.0.0.1:6767/ws" });
    expect(created.status).toBe(201);
    const body = await created.json() as { connection: { id: string; injectFolioMcp: boolean } };
    expect(body.connection.injectFolioMcp).toBe(true);
    const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
    const connections = ((await listed.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(connections.find((item) => item.id === body.connection.id)?.injectFolioMcp).toBe(true);
  });

  it("persists a boolean switch without unwatching, and rejects non-booleans", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect(session.state.status).toBe("connected");
    const before = calls(session);

    const turnedOff = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false });
    expect(turnedOff.status).toBe(200);
    const offBody = await turnedOff.json() as { connection: { injectFolioMcp: boolean; watchEnabled: boolean } };
    expect(offBody.connection.injectFolioMcp).toBe(false);
    expect(offBody.connection.watchEnabled).toBe(true);
    expect(session.state.status).toBe("connected");
    expect(calls(session)).toEqual(before);
    expect(desk.store.getConnection(connectionId)?.inject_folio_mcp).toBe(0);

    const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
    const live = ((await listed.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(live.find((item) => item.id === connectionId)?.injectFolioMcp).toBe(false);

    for (const injectFolioMcp of ["false", 0, null]) {
      const rejected = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp });
      expect(rejected.status).toBe(400);
      const error = await rejected.json() as { error: { code: string } };
      expect(error.error.code).toBe("bad_field");
      expect(desk.store.getConnection(connectionId)?.inject_folio_mcp).toBe(0);
      expect(session.state.status).toBe("connected");
    }

    const badCreate = await json(desk, auth, "POST", "/api/connections", {
      name: "坏布尔",
      url: "ws://127.0.0.1:6767/ws",
      injectFolioMcp: "true",
    });
    expect(badCreate.status).toBe(400);
    expect(desk.store.listConnections().some((row) => row.name === "坏布尔")).toBe(false);

    const explicit = await json(desk, auth, "POST", "/api/connections", {
      name: "显式关闭",
      url: "ws://127.0.0.1:6768/ws",
      injectFolioMcp: false,
    });
    expect(explicit.status).toBe(201);
    expect(((await explicit.json()) as { connection: { injectFolioMcp: boolean } }).connection.injectFolioMcp).toBe(false);

    const worker = await issue(desk, auth, "worker", "task_worker");
    const agentPatch = await desk.app.request(`http://localhost/api/connections/${connectionId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${worker}`, "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ injectFolioMcp: true }),
    });
    expect(agentPatch.status).toBe(401);
    expect(desk.store.getConnection(connectionId)?.inject_folio_mcp).toBe(0);

    const dataDir = desk.dataDir;
    const passphrase = desk.passphrase;
    await desk.close();
    opened.pop();
    const nextSession = new FakeSession();
    const next = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => nextSession, waitTimeoutMs: 30 },
    );
    opened.push({ root: desk.root, close: next.close });
    const nextAuth = await login(next.app, passphrase);
    const reread = await next.app.request("http://localhost/api/connections", authed(nextAuth));
    const stored = ((await reread.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(stored.find((item) => item.id === connectionId)?.injectFolioMcp).toBe(false);
  });

  it("keeps an endpoint edit and a switch-off that overlap", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const nextUrl = "ws://127.0.0.1:6791/ws";
    const closeGate = holdClose(session);

    const endpointEdit = json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: nextUrl });
    await closeGate.entered;
    const turnedOff = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false });
    expect(turnedOff.status).toBe(200);
    closeGate.release();
    const edited = await endpointEdit;
    expect(edited.status).toBe(200);

    const row = desk.store.getConnection(connectionId);
    expect(row?.url).toBe(nextUrl);
    expect(row?.inject_folio_mcp).toBe(0);
    expect(row?.name).toBe("本机");
    const body = await edited.json() as { connection: { url: string; injectFolioMcp: boolean; name: string } };
    expect(body.connection.url).toBe(nextUrl);
    expect(body.connection.injectFolioMcp).toBe(false);
    expect(body.connection.name).toBe("本机");
  });

  it("keeps a switch-off and an endpoint edit that overlap the other way", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const nextUrl = "ws://127.0.0.1:6792/ws";
    const held = holdJson({ injectFolioMcp: false });
    const turnedOff = desk.app.request(
      new Request(`http://localhost/api/connections/${connectionId}`, {
        method: "PATCH",
        headers: {
          cookie: auth.cookie,
          origin: "http://localhost",
          "x-desk-csrf": auth.csrf,
          "content-type": "application/json",
        },
        body: held.stream,
        duplex: "half",
      } as RequestInit),
    );
    await held.started;
    const edited = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { name: "改过的名字", url: nextUrl });
    expect(edited.status).toBe(200);
    held.release();
    const switched = await turnedOff;
    expect(switched.status).toBe(200);

    const row = desk.store.getConnection(connectionId);
    expect(row?.name).toBe("改过的名字");
    expect(row?.url).toBe(nextUrl);
    expect(row?.transport).toBe("direct");
    expect(row?.inject_folio_mcp).toBe(0);
  });

  it("omits folio mcp and the run token when the host is off, and a person can still advance", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "关闭注入", connectionId);
    const docs = await makeProject(desk, auth, "文档", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      stage("验收", "human_only", 2, []),
    ]);
    const linked = await makeTask(desk, auth, docs, "关联文档", null);
    const taskId = await makeTask(desk, auth, project, "不注入", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "口径写在评论里" })).status).toBe(201);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: linked, relation: "relates_to" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    expect(session.creates).toHaveLength(1);
    assertNotInjected(session.creates[0]?.options);
    expect(session.creates[0]?.options.prompt).toContain("口径写在评论里");
    expect(session.creates[0]?.options.prompt).toContain("notes.txt");
    expect(session.creates[0]?.options.prompt).toContain("关联文档");
    expect(desk.store.db.prepare("SELECT COUNT(*) AS n FROM run_tokens WHERE revoked_at IS NULL").get()).toMatchObject({ n: 1 });

    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: detail.runs[0]!.id }, { summary: "澄清完成" });
    expect(session.creates).toHaveLength(2);
    assertNotInjected(session.creates[1]?.options);
    expect(session.creates[1]?.options.prompt).toContain("<summary>澄清完成</summary>");

    session.releaseWait({ status: "idle", error: null, lastMessage: "澄清回合结束" });
    session.releaseWait({ status: "idle", error: null, lastMessage: "做完了但没交付" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    detail = await load(desk, auth, taskId);
    expect(detail.activity.some((item) => item.body === "代理已停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回。")).toBe(true);
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[1]!.id}/approve`, {
      summary: "人通过开发",
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    detail = await load(desk, auth, taskId);
    expect(detail.stages.map((item) => item.status)).toEqual(["delivered", "delivered", "active"]);
    expect(detail.task.workflowState).toBe("waiting_human");
    expect(session.creates).toHaveLength(2);
  });

  it("keeps the current folio injection, including reject_stage when the stage may reject", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect(desk.store.getConnection(connectionId)?.inject_folio_mcp).toBe(1);
    const project = await makeProject(desk, auth, "开启注入", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "保持注入", templateId);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    assertInjected(session.creates[0]?.options, STAGE_TOOLS);
    expect(session.creates[0]?.options.prompt).toContain("MCP folio");
    expect(session.creates[0]?.options.prompt).toContain("/api/agent/v1/");
    expect(session.creates[0]?.options.prompt).not.toContain("reject_stage");

    const detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: detail.runs[0]!.id }, { summary: "澄清完成" });
    assertInjected(session.creates[1]?.options, [...STAGE_TOOLS, "reject_stage"]);
    expect(session.creates[1]?.options.prompt).toContain("reject_stage");
    expect(session.creates[1]?.options.prompt).toContain("必须填写 targetStageId");
    expect(session.creates[1]?.options.prompt).toContain("本任务已打回 0 次，提示阈值 3 次，硬上限 6 次");

    const yolo = new FakeSession();
    yolo.holdWaits = true;
    const yoloDesk = await boot(yolo);
    const yoloAuth = await login(yoloDesk.app, yoloDesk.passphrase);
    const yoloConnection = await connect(yoloDesk, yoloAuth);
    const yoloProject = await makeProject(yoloDesk, yoloAuth, "无人值守", yoloConnection);
    const yoloTemplate = await makeTemplate(yoloDesk, yoloAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"], "full"),
    ]);
    const yoloTask = await makeTask(yoloDesk, yoloAuth, yoloProject, "full 模式", yoloTemplate);
    expect((await json(yoloDesk, yoloAuth, "POST", `/api/tasks/${yoloTask}/start`, {})).status).toBe(200);
    const yoloOptions = yolo.creates[0]?.options;
    expect(yoloOptions?.toolPolicy).toBeUndefined();
    expect(yoloOptions?.mcpServers).toMatchObject({
      folio: { type: "http", url: "http://folio.test/api/agent/v1/mcp" },
    });
    expect(yoloOptions?.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
    expect(yoloOptions?.prompt).not.toContain("reject_stage");
  });

  it("lets only a stage with an earlier stage list and call reject_stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "可打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const firstListed = await rpc(desk, firstToken, "tools/list", {});
    expect(toolNames(firstListed.body)).toEqual(STAGE_TOOLS);
    const blocked = await rpc(desk, firstToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "太早", targetStageId: "stg_missing" },
    });
    expect(blocked.body.result?.isError).toBe(true);
    expect(toolJson(blocked.body).status).toBe(400);
    expect((await load(desk, auth, taskId)).stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(toolJson((await rpc(desk, firstToken, "tools/call", { name: "get_task_context", arguments: {} })).body).task?.id).toBe(taskId);

    const started = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, started.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: started.runs[0]!.id }, { summary: "澄清完成" });
    const secondToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    const listed = await rpc(desk, secondToken, "tools/list", {});
    expect(toolNames(listed.body)).toEqual([...STAGE_TOOLS, "reject_stage"]);
    const rejectTool = (listed.body.result?.tools ?? []).find((tool) => tool.name === "reject_stage");
    expect(rejectTool?.description).not.toContain("仅 admin");
    expect(rejectTool?.inputSchema?.type).toBe("object");
    expect(rejectTool?.inputSchema).not.toHaveProperty("oneOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("anyOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("allOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("not");
    expect(rejectTool?.inputSchema?.required).toEqual(["reason"]);

    const current = await load(desk, auth, taskId);
    const earlierId = current.stages[0]!.id;
    const currentId = current.stages[1]!.id;
    const missingTarget = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "没写目标" },
    });
    expect(toolJson(missingTarget.body).status).toBe(400);
    const currentTarget = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "打回自己", targetStageId: currentId },
    });
    expect(toolJson(currentTarget.body).status).toBe(400);
    expect((await load(desk, auth, taskId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);
    expect(toolJson((await rpc(desk, secondToken, "tools/call", { name: "get_task_context", arguments: {} })).body).task?.id).toBe(taskId);

    const rejected = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "口径不对", targetStageId: earlierId },
    });
    expect(rejected.body.result?.isError).not.toBe(true);
    expect(session.creates).toHaveLength(3);
    expect(session.creates[2]?.options.prompt).toContain("口径不对");
    expect(session.creates[2]?.options.prompt).not.toContain("reject_stage");
    expect(preapprovedTools(session.creates[2]?.options.toolPolicy)).toEqual(STAGE_TOOLS);
    const after = await load(desk, auth, taskId);
    expect(after.stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(after.activity.some((item) => item.body.includes("打回到澄清：口径不对"))).toBe(true);
    const revoked = await rpc(desk, secondToken, "tools/call", { name: "get_task_context", arguments: {} });
    expect(revoked.status).toBe(401);

    const worker = await issue(desk, auth, "工人", "task_worker");
    expect(toolNames((await rpc(desk, worker, "tools/list", {})).body)).not.toContain("reject_stage");
    const admin = await issue(desk, auth, "管家", "admin");
    const adminTools = (await rpc(desk, admin, "tools/list", {})).body.result?.tools ?? [];
    expect(adminTools.find((tool) => tool.name === "reject_stage")?.description).toContain("仅 admin");
    expect(adminTools.find((tool) => tool.name === "reset_reject_count")?.inputSchema?.required).toEqual(["taskId"]);
  });

  it("does not touch a running agent when the switch flips, and the next spawn follows the new value", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "切换中", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
      stage("复查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "跑着关掉", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(firstToken).toMatch(/^folio_run_/);
    const before = calls(session);

    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    expect(calls(session)).toEqual(before);
    expect(session.state.status).toBe("connected");
    const still = await rpc(desk, firstToken, "tools/call", { name: "get_task_context", arguments: {} });
    expect(still.body.result?.isError).not.toBe(true);
    expect(toolJson(still.body).task?.id).toBe(taskId);
    const tokenRow = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(firstToken)) as { revoked_at: string | null };
    expect(tokenRow.revoked_at).toBeNull();

    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "写到一半" });
    await until(() => session.creates.length === 2);
    assertNotInjected(session.creates[1]?.options);
    expect(session.creates[1]?.options.prompt).toContain("429");

    const same = new FakeSession();
    same.holdWaits = true;
    const sameDesk = await boot(same);
    const sameAuth = await login(sameDesk.app, sameDesk.passphrase);
    const sameConnection = await connect(sameDesk, sameAuth);
    const sameProject = await makeProject(sameDesk, sameAuth, "原地切换", sameConnection);
    const sameTemplate = await makeTemplate(sameDesk, sameAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const sameTask = await makeTask(sameDesk, sameAuth, sameProject, "续跑文案", sameTemplate);
    expect((await json(sameDesk, sameAuth, "POST", `/api/tasks/${sameTask}/start`, {})).status).toBe(200);
    expect((await json(sameDesk, sameAuth, "PATCH", `/api/connections/${sameConnection}`, { injectFolioMcp: false })).status).toBe(200);
    same.releaseWait({ status: "error", error: "HTTP 429 rate limit", lastMessage: "中断" });
    await until(() => same.sends.length === 1);
    expect(same.creates).toHaveLength(1);
    expect(same.sends[0]?.text).toContain("请从中断处继续完成本阶段。");
    expect(same.sends[0]?.text).not.toContain("deliver_stage");
  });

  it("rebuilds a lost start on the original host after the project default host changes", async () => {
    const hostA = new FakeSession();
    const hostB = new FakeSession();
    hostA.holdWaits = true;
    hostB.holdWaits = true;
    const desk = await boot(hostA, (config) => (config.url.includes("6768") ? hostB : hostA));
    const auth = await login(desk.app, desk.passphrase);
    const connectionA = await connect(desk, auth, "ws://127.0.0.1:6767/ws", "甲");
    const connectionB = await connect(desk, auth, "ws://127.0.0.1:6768/ws", "乙");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionA}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "原宿主", connectionA);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "对账重建", templateId);
    expect(desk.store.listTaskStages(taskId)[0]?.connection_id).toBeNull();
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(hostA.creates).toHaveLength(1);
    expect(hostB.creates).toHaveLength(0);
    assertNotInjected(hostA.creates[0]?.options);
    const original = desk.store.listStageRuns(taskId)[0];
    expect(original?.connection_id).toBe(connectionA);
    await desk.engine.close();
    desk.store.revokeRunTokens(original?.id ?? "", new Date().toISOString());
    desk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(original?.id);
    expect((await json(desk, auth, "PATCH", `/api/projects/${project}`, { defaultConnectionId: connectionB })).status).toBe(200);
    expect(desk.store.getProject(project)?.default_connection_id).toBe(connectionB);

    const rebuildA = new FakeSession();
    const rebuildB = new FakeSession();
    rebuildA.holdWaits = true;
    rebuildB.holdWaits = true;
    const bridge = new PaseoBridge(desk.store, desk.secrets, (config) => (config.url.includes("6768") ? rebuildB : rebuildA));
    const engine = new WorkflowEngine(desk.store, bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await bridge.watch(connectionA);
      await bridge.watch(connectionB);
      await engine.start();
      expect(rebuildB.creates).toHaveLength(0);
      expect(rebuildA.creates).toHaveLength(1);
      assertNotInjected(rebuildA.creates[0]?.options);
      const runs = desk.store.listStageRuns(taskId);
      expect(runs.find((run) => run.id === original?.id)?.status).toBe("canceled");
      const revived = runs.find((run) => run.status === "running");
      expect(revived?.connection_id).toBe(connectionA);
      expect(revived?.id).not.toBe(original?.id);
    } finally {
      await engine.close();
      await bridge.shutdown();
    }
  });

  it("does not ask an uninjected session to deliver after the host is turned on", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "先关后开", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "无 MCP 续跑", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.labels?.["folio.mcp"]).toBeUndefined();
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: true })).status).toBe(200);
    session.releaseWait({ status: "error", error: "HTTP 429 rate limit", lastMessage: "中断" });
    await until(() => session.sends.length === 1);
    expect(session.creates).toHaveLength(1);
    expect(session.switches).toHaveLength(1);
    expect(session.sends[0]?.id).toBe(session.creates[0]?.agentId);
    expect(session.sends[0]?.text).toContain("请从中断处继续完成本阶段。");
    expect(session.sends[0]?.text).not.toContain("deliver_stage");

    const injected = new FakeSession();
    injected.holdWaits = true;
    const injectedDesk = await boot(injected);
    const injectedAuth = await login(injectedDesk.app, injectedDesk.passphrase);
    const injectedConnection = await connect(injectedDesk, injectedAuth);
    const injectedProject = await makeProject(injectedDesk, injectedAuth, "一直开着", injectedConnection);
    const injectedTemplate = await makeTemplate(injectedDesk, injectedAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const injectedTask = await makeTask(injectedDesk, injectedAuth, injectedProject, "有 MCP 续跑", injectedTemplate);
    expect((await json(injectedDesk, injectedAuth, "POST", `/api/tasks/${injectedTask}/start`, {})).status).toBe(200);
    expect(injected.creates[0]?.options.labels?.["folio.mcp"]).toBe("1");
    injected.releaseWait({ status: "error", error: "HTTP 429 rate limit", lastMessage: "中断" });
    await until(() => injected.sends.length === 1);
    expect(injected.creates).toHaveLength(1);
    expect(injected.sends[0]?.id).toBe(injected.creates[0]?.agentId);
    expect(injected.sends[0]?.text).toContain("请从中断处继续完成本阶段，并调用 deliver_stage 交付。");
  });

  it("lists object tool schemas and rejects the removed upload tool", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "目录", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "校验附件", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const worker = await issue(desk, auth, "目录工人", "task_worker");
    const admin = await issue(desk, auth, "目录管家", "admin");

    for (const token of [runToken, worker, admin]) {
      const listed = await rpc(desk, token, "tools/list", {});
      const tools = listed.body.result?.tools ?? [];
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.inputSchema?.type).toBe("object");
        expect(tool.inputSchema).not.toHaveProperty("oneOf");
        expect(tool.inputSchema).not.toHaveProperty("anyOf");
        expect(tool.inputSchema).not.toHaveProperty("allOf");
        expect(tool.inputSchema).not.toHaveProperty("not");
      }
    }
    for (const tool of [...cliTools, ...extendedTools]) {
      const schema = tool.inputSchema as { type?: string };
      expect(schema.type).toBe("object");
      expect(schema).not.toHaveProperty("oneOf");
      expect(schema).not.toHaveProperty("anyOf");
      expect(schema).not.toHaveProperty("allOf");
      expect(schema).not.toHaveProperty("not");
    }

    const before = desk.store.listAttachments(taskId).length;
    for (const token of [runToken, worker, admin]) {
      const names = toolNames((await rpc(desk, token, "tools/list", {})).body);
      expect(names).not.toContain("upload_attachment");
    }
    expect([...cliTools, ...extendedTools].map((tool) => tool.name)).not.toContain("upload_attachment");
    const failed = await rpc(desk, runToken, "tools/call", {
      name: "upload_attachment",
      arguments: { filename: "both.txt", contentText: "hello", contentBase64: Buffer.from("hello").toString("base64") },
    });
    expect(failed.body.error?.code).toBe(-32602);
    expect(failed.body.error?.message).toContain("没有这个工具");
    expect(desk.store.listAttachments(taskId)).toHaveLength(before);
  });
});

function assertNotInjected(
  options: { prompt?: string; env?: Record<string, string>; mcpServers?: unknown; toolPolicy?: unknown } | undefined,
): void {
  expect(options?.mcpServers).toBeUndefined();
  expect(options?.toolPolicy).toBeUndefined();
  expect(options?.env?.FOLIO_TOKEN).toBeUndefined();
  expect(options?.env).toMatchObject({
    FOLIO_BASE_URL: "http://folio.test",
    FOLIO_TASK_ID: expect.any(String),
    FOLIO_STAGE_RUN_ID: expect.any(String),
  });
  expect(Object.keys(options?.env ?? {}).sort()).toEqual(["FOLIO_BASE_URL", "FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
  const packed = JSON.stringify(options);
  expect(packed).not.toContain("folio_run_");
  expect(packed).not.toContain("mcpServers");
  expect(options?.prompt).not.toContain("deliver_stage");
  expect(options?.prompt).not.toContain("MCP folio");
  expect(options?.prompt).not.toContain("/api/agent/v1/");
  expect(options?.prompt).not.toContain("reject_stage");
  expect(options?.prompt).toContain("（agent）");
  expectModeLine(options?.prompt);
}

function assertInjected(
  options: {
    prompt?: string;
    env?: Record<string, string>;
    mcpServers?: { folio?: { type?: string; url?: string; headers?: { Authorization?: string } } };
    toolPolicy?: unknown;
  } | undefined,
  tools: string[],
): void {
  expect(options?.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
  expect(options?.env).toMatchObject({
    FOLIO_BASE_URL: "http://folio.test",
    FOLIO_TASK_ID: expect.any(String),
    FOLIO_STAGE_RUN_ID: expect.any(String),
  });
  expect(options?.mcpServers?.folio).toMatchObject({
    type: "http",
    url: "http://folio.test/api/agent/v1/mcp",
    headers: { Authorization: `Bearer ${options?.env?.FOLIO_TOKEN}` },
  });
  expect(preapprovedTools(options?.toolPolicy)).toEqual(tools);
  expect(options?.prompt).toContain("deliver_stage");
  expectModeLine(options?.prompt);
}

function expectModeLine(prompt: string | undefined): void {
  expect(prompt).toContain(MODE_LINE);
  expect(prompt).not.toContain("本宿主机未注入 Folio MCP");
  expect(prompt).not.toContain("由人在 Folio 里通过或打回");
  expect(prompt).not.toContain("请在 Paseo 里和人确认口径或方案");
}

function preapprovedTools(policy: unknown): string[] {
  if (!policy || typeof policy !== "object" || !("preapproved" in policy) || !Array.isArray(policy.preapproved)) return [];
  return policy.preapproved.flatMap((item) => {
    if (!item || typeof item !== "object" || !("tool" in item) || typeof item.tool !== "string") return [];
    return [item.tool];
  });
}

function calls(session: FakeSession): { creates: number; sends: number; switches: number; lists: number } {
  return {
    creates: session.creates.length,
    sends: session.sends.length,
    switches: session.switches.length,
    lists: session.listCalls,
  };
}

async function boot(
  session: FakeSession,
  opener?: (config: OpenConfig) => FakeSession,
): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-inject-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: opener ?? (() => session), waitTimeoutMs: 30 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(
  desk: OpenedDesk,
  auth: { cookie: string; csrf: string },
  url = "ws://127.0.0.1:6767/ws",
  name = "本机",
): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name, url });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string; injectFolioMcp?: boolean } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

type StageDraft = {
  name: string;
  kind: "agent" | "human_only";
  position: number;
  promptTemplate: string;
  modelCandidates: Array<{ provider: string; modeId: string | null; thinkingOptionId: null }>;
  autoAdvance: boolean;
  isolateWorkspace: boolean;
};

function stage(
  name: string,
  kind: "agent" | "human_only",
  position: number,
  providers: string[],
  modeId: string | null = null,
): StageDraft {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

async function makeTemplate(
  desk: OpenedDesk,
  auth: { cookie: string; csrf: string },
  stages: StageDraft[],
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    stages,
    catalogConnectionId: catalogConnectionFor(desk.store),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "把功能做完",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function issue(
  desk: OpenedDesk,
  auth: { cookie: string; csrf: string },
  name: string,
  scope: "task_worker" | "admin",
): Promise<string> {
  const identity = await json(desk, auth, "POST", "/api/identities", { displayName: name });
  expect(identity.status).toBe(201);
  const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
  const token = await json(desk, auth, "POST", "/api/tokens", { agentKey, name, scope, canApproveHumanStages: false });
  expect(token.status).toBe(201);
  return ((await token.json()) as { secret: string }).secret;
}

async function upload(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new TextEncoder().encode("notes")], "notes.txt", { type: "text/plain" }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, { method: "POST", headers, body: form });
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{ id: string; status: string }>;
    activity: Array<{ body: string }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

function holdClose(session: FakeSession): { entered: Promise<void>; release: () => void } {
  const original = session.close.bind(session);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  session.close = async () => {
    entered();
    await gate;
    return original();
  };
  return { entered: ready, release };
}

function holdJson(value: unknown): { stream: ReadableStream<Uint8Array>; started: Promise<void>; release: () => void } {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let release!: () => void;
  let mark!: () => void;
  const started = new Promise<void>((resolve) => {
    mark = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) return;
      mark();
      await opened;
      sent = true;
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return { stream, started, release };
}

async function rpc(desk: OpenedDesk, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json() as {
    result?: {
      isError?: boolean;
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
      content?: Array<{ text?: string }>;
    };
    error?: { code?: number; message?: string };
  };
  return { status: response.status, body };
}

function toolJson(body: { result?: { content?: Array<{ text?: string }> } }): { task?: { id?: string }; status?: number } {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as { task?: { id?: string }; status?: number };
}

function toolNames(body: { result?: { tools?: Array<{ name: string }> } }): string[] {
  return (body.result?.tools ?? []).map((tool) => tool.name);
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage parking is a real async turn, not a timer. Polling the observable state matches the other workflow tests.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
