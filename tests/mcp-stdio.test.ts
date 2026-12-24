import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStdioBuffer, encodeReply, handleStdioMessage, pushStdio } from "../cli/mcp.js";
import { discoverTools, type ToolEnv } from "../cli/mcp-tools.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("mcp stdio", () => {
  it("reads newline JSON and Content-Length frames, and discovers tools by token", async () => {
    const lines = createStdioBuffer();
    const bodies: string[] = [];
    pushStdio(lines, Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n'), (body) => bodies.push(body));
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0] ?? "{}")).toMatchObject({ method: "tools/list" });
    expect(encodeReply(JSON.stringify({ ok: true }), lines.replyMode).endsWith("\n")).toBe(true);
    expect(encodeReply(JSON.stringify({ ok: true }), lines.replyMode).startsWith("Content-Length")).toBe(false);

    const frames = createStdioBuffer();
    const framed: string[] = [];
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" });
    pushStdio(frames, Buffer.from(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`), (body) => framed.push(body));
    expect(framed).toEqual([payload]);
    expect(encodeReply(payload, frames.replyMode).startsWith("Content-Length:")).toBe(true);

    const client: ToolEnv = {
      base: "http://folio.test",
      token: "desk_client",
      fetchImpl: async () => Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [{ name: "get_task_context", inputSchema: { type: "object", properties: {} } }] },
      }),
    };
    expect((await discoverTools(client)).map((tool) => tool.name)).toEqual(["get_task_context"]);
    const emptyRemote: ToolEnv = {
      base: "http://folio.test",
      token: ["desk", "empty", "remote"].join("_"),
      fetchImpl: async () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
    };
    expect(await discoverTools(emptyRemote)).toEqual([]);
    const legacy404: ToolEnv = {
      base: "http://folio.test",
      token: ["desk", "legacy", "404"].join("_"),
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    };
    expect((await discoverTools(legacy404)).map((tool) => tool.name)).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
    const down: ToolEnv = { base: "http://folio.test", token: ["desk", "down"].join("_"), fetchImpl: async () => { throw new Error("down"); } };
    await expect(discoverTools(down)).rejects.toThrow("down");
  });

  it("keeps the legacy tools and forwards a scoped call after initialize and ping", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const root = await mkdtemp(path.join(tmpdir(), "folio-stdio-"));
    const dataDir = path.join(root, "desk");
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30 },
    );
    opened.push({ root, close: () => desk.close() });
    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const connection = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    }));
    const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
    expect((await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const projectResponse = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "原名", defaultConnectionId: connectionId, defaultCwd: "/work/app" }),
    }));
    const projectId = ((await projectResponse.json()) as { project: { id: string } }).project.id;
    const templateResponse = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "stdio",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{ name: "开发", kind: "agent", position: 0, modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }], autoAdvance: true }],
      }),
    }));
    const templateId = ((await templateResponse.json()) as { template: { id: string } }).template.id;
    const taskResponse = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId, title: "stdio", templateId }),
    }));
    const taskId = ((await taskResponse.json()) as { task: { id: string } }).task.id;
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const tokenResponse = await desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "管家" }),
    }));
    const admin = ((await tokenResponse.json()) as { secret: string }).secret;
    const fetchImpl: typeof fetch = (input, init) => Promise.resolve(desk.app.request(input as string | URL | Request, init));
    const runEnv: ToolEnv = { base: "http://localhost", token: runToken, fetchImpl };
    const adminEnv: ToolEnv = { base: "http://localhost", token: admin, fetchImpl };
    const ask = async (env: ToolEnv, message: unknown) => {
      let payload: string | null = null;
      await handleStdioMessage(JSON.stringify(message), (text) => { payload = text; }, env);
      return payload === null ? null : JSON.parse(payload) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }> }; error?: { code?: number } };
    };
    expect(await ask(runEnv, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).toMatchObject({ result: { protocolVersion: "2025-03-26" } });
    expect(await ask(runEnv, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await ask(runEnv, { jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    const listed = await ask(runEnv, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const names = listed?.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toEqual(expect.arrayContaining(["get_task_context", "add_artifact", "deliver_stage"]));
    expect(names).not.toContain("submit_for_review");
    expect(names).not.toContain("list_my_tasks");
    expect(names).not.toContain("delete_template");
    const called = await ask(runEnv, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_task_context", arguments: {} } });
    expect(called?.result?.content?.[0]?.text ?? "").toContain(taskId);
    const stageRead = await ask(runEnv, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_task_context", arguments: { mode: "stage" } } });
    expect(JSON.parse(stageRead?.result?.content?.[0]?.text ?? "{}")).toMatchObject({ task: { id: taskId }, currentStage: { name: "开发" }, rejection: null, handoff: null });
    const renamed = await ask(adminEnv, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "update_project", arguments: { projectId, name: "改完的项目", version: 0 } } });
    expect(renamed?.result?.content?.[0]?.text ?? "").toContain("改完的项目");
    const adminListed = await ask(adminEnv, { jsonrpc: "2.0", id: 7, method: "tools/list" });
    expect(adminListed?.result?.tools?.map((tool) => tool.name)).toContain("delete_template");
    const denied = await ask(runEnv, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "delete_template", arguments: { id: templateId } } });
    const deniedBody = denied as { result?: { isError?: boolean; content?: Array<{ text?: string }> } } | null;
    expect(deniedBody?.result?.isError).toBe(true);
    expect(JSON.parse(deniedBody?.result?.content?.[0]?.text ?? "{}")).toMatchObject({ status: 403, code: "forbidden" });
    expect(desk.store.templates.getWorkflowTemplate(templateId)).toBeTruthy();
    const removed = await ask(adminEnv, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "delete_template", arguments: { templateId } } });
    expect(JSON.parse(removed?.result?.content?.[0]?.text ?? "{}")).toMatchObject({ ok: true, deleted: { id: templateId } });
    expect(desk.store.templates.getWorkflowTemplate(templateId)).toBeNull();
  });
});
