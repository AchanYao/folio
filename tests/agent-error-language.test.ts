import { afterEach, describe, expect, it, vi } from "vitest";
import { httpError } from "../server/errors.js";
import { AGENT_LANGUAGE, ENGLISH_REQUEST, errorBody } from "../server/i18n.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };

const opened: Array<{ close: () => Promise<void>; root: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isObject(body)) throw new Error("expected JSON object");
  return body;
}

function objectField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = body[key];
  if (!isObject(value)) throw new Error(`expected object field ${key}`);
  return value;
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string") throw new Error(`expected string field ${key}`);
  return value;
}

async function start(session = new FakeSession()): Promise<{ desk: Desk; auth: Auth; token: string }> {
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const response = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "agent-language" }),
  }));
  expect(response.status).toBe(201);
  return { desk, auth, token: stringField(await jsonObject(response), "secret") };
}

async function rpc(desk: Desk, token: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body,
  });
  return { status: response.status, body: await jsonObject(response) };
}

function toolPayload(body: Record<string, unknown>): Record<string, unknown> {
  const result = objectField(body, "result");
  expect(result.isError).toBe(true);
  const content = result.content;
  if (!Array.isArray(content) || !isObject(content[0]) || typeof content[0].text !== "string") {
    throw new Error("expected tool content text");
  }
  const parsed: unknown = JSON.parse(content[0].text);
  if (!isObject(parsed)) throw new Error("expected tool payload object");
  return parsed;
}

describe("agent standard English errors", () => {
  it("renders standard English single-language bodies with optional hints and no translations", () => {
    const keyed = httpError(502, "daemon_capability", "host.daemon_capability", { sdk: "0.20.3", raw: "boom" });
    expect(errorBody(keyed, AGENT_LANGUAGE)).toEqual({
      code: "daemon_capability",
      message: "The daemon lacks a capability required by the current SDK.",
      hint: "This app targets the public API of 0.20.3. Upgrade the local Paseo and try again. Original message: boom",
    });
    expect(errorBody(httpError(404, "not_found", "task.not_found"), AGENT_LANGUAGE)).toEqual({
      code: "not_found",
      message: "Task not found.",
    });
    expect("hint" in errorBody(httpError(404, "not_found", "task.not_found"), AGENT_LANGUAGE)).toBe(false);
    expect(errorBody(keyed, ENGLISH_REQUEST).translations).toEqual({
      "zh-CN": { message: "守护进程缺少当前 SDK 需要的能力。", hint: "本应用按 0.20.3 的公开接口编写。请升级本机 Paseo 后再试。原始信息：boom" },
      en: {
        message: "The daemon lacks a capability required by the current SDK.",
        hint: "This app targets the public API of 0.20.3. Upgrade the local Paseo and try again. Original message: boom",
      },
    });
  });

  it("serves Agent REST in English even when the caller asks for Chinese", async () => {
    const { desk, auth, token } = await start();
    const projectResponse = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Agent English" }),
    }));
    expect(projectResponse.status).toBe(201);
    const headers = { authorization: `Bearer ${token}`, "x-folio-language": "zh-CN", "accept-language": "zh-CN" };

    const invalid = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "" }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: { code: "bad_field", message: "Title cannot be empty." } });

    for (const [body, message] of [
      [{ name: "source", sourceType: "github", enabled: "yes" }, "Enabled must be true or false."],
      [{ name: "source", sourceType: "github", autoStart: "yes" }, "Auto-start must be true or false."],
      [{ name: "source", sourceType: "github", defaultProjectId: 123 }, "Default project must be a string."],
    ] as const) {
      const response = await desk.app.request("http://localhost/api/agent/v1/event-sources", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "bad_field", message } });
    }
  });

  it("turns Folio's auto-start fallback into standard English", async () => {
    const { desk, token } = await start();
    vi.spyOn(desk.engine, "startWorkflow").mockRejectedValueOnce("upstream down");
    const response = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Auto start fallback", autoStart: true }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ started: false, startError: "Failed to start the workflow." });
  });

  it("serves MCP protocol and tool errors in standard English", async () => {
    const { desk, token } = await start();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-folio-language": "zh-CN" };

    const parseError = await rpc(desk, token, "{", { "x-folio-language": "zh-CN" });
    expect(parseError.status).toBe(400);
    expect(parseError.body.error).toEqual({ code: -32700, message: "The request body is not valid JSON." });

    const invalidRequest = await rpc(desk, token, JSON.stringify({ jsonrpc: "1.0" }), { "x-folio-language": "zh-CN" });
    expect(invalidRequest.status).toBe(400);
    expect(invalidRequest.body.error).toEqual({ code: -32600, message: "Invalid JSON-RPC request." });

    const missingMethod = await rpc(desk, token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "nope" }));
    expect(missingMethod.status).toBe(200);
    expect(missingMethod.body.error).toEqual({ code: -32601, message: "Method not found." });

    const missingName = await rpc(desk, token, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }), headers);
    expect(missingName.body.error).toEqual({ code: -32602, message: "Tool name is required." });

    const unknownTool = await rpc(desk, token, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} },
    }));
    expect(unknownTool.body.error).toEqual({ code: -32602, message: "Unknown tool: nope" });

    const notFound = await rpc(desk, token, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task_context", arguments: { taskId: "tsk_missing" } },
    }));
    expect(toolPayload(notFound.body)).toEqual({ status: 404, code: "not_found", message: "Task not found." });

    vi.spyOn(desk.engine, "cancelStageWait").mockRejectedValueOnce(
      httpError(502, "daemon_capability", "host.daemon_capability", { sdk: "0.20.3", raw: "boom" }),
    );
    const hinted = await rpc(desk, token, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cancel_stage_wait", arguments: { taskId: "tsk_any", expectedRunId: null } },
    }));
    expect(toolPayload(hinted.body)).toEqual({
      status: 502,
      code: "daemon_capability",
      message: "The daemon lacks a capability required by the current SDK.",
      hint: "This app targets the public API of 0.20.3. Upgrade the local Paseo and try again. Original message: boom",
    });
  });

  it("serves MCP stage-token permission errors in standard English", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, auth } = await start(session);
    const connectionResponse = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    }));
    expect(connectionResponse.status).toBe(201);
    const connectionId = stringField(objectField(await jsonObject(connectionResponse), "connection"), "id");
    expect((await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const projectResponse = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Stage token", defaultConnectionId: connectionId, defaultCwd: "/work/app" }),
    }));
    expect(projectResponse.status).toBe(201);
    const projectId = stringField(objectField(await jsonObject(projectResponse), "project"), "id");
    const templateResponse = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Stage token template",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{
          name: "实现",
          kind: "agent",
          position: 0,
          promptTemplate: "实现",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
          autoAdvance: true,
        }],
      }),
    }));
    expect(templateResponse.status).toBe(201);
    const templateId = stringField(objectField(await jsonObject(templateResponse), "template"), "id");
    const taskResponse = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId, title: "Stage token task", templateId }),
    }));
    expect(taskResponse.status).toBe(201);
    const taskId = stringField(objectField(await jsonObject(taskResponse), "task"), "id");
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(runToken.startsWith("folio_run_")).toBe(true);

    for (const [name, code, message] of [
      ["spawn_child_tasks", "agent_spawn_disabled", "This stage cannot create child tasks."],
      ["submit_setup_proposal", "setup_proposal_disabled", "This stage cannot submit a setup proposal."],
      ["list_projects", "forbidden", "This token cannot call this tool."],
    ] as const) {
      const response = await rpc(desk, runToken, JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} },
      }), { "x-folio-language": "zh-CN" });
      expect(toolPayload(response.body), name).toEqual({ status: 403, code, message });
    }
  });

  it("validates event routes and inbound events without Chinese field labels", async () => {
    const { desk, token } = await start();
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    for (const [routingRules, message] of [
      [[{ match: { labelsAny: "high" } }], "Labels must be a list of strings."],
      [[{ match: { titleContains: "" } }], "Title contains has the wrong length."],
      [[{ match: { priorities: "high" } }], "Priority must be a list of strings."],
    ] as const) {
      const response = await desk.app.request("http://localhost/api/agent/v1/event-sources", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "source", sourceType: "github", routingRules }),
      });
      expect(response.status, message).toBe(400);
      expect(await response.json(), message).toEqual({ error: { code: "bad_rules", message } });
    }

    const base = { sourceType: "github", externalKey: "ext-1", eventType: "issue.opened", title: "Event title" };
    for (const [extra, message] of [
      [{ sourceId: 123 }, "Event source must be a string."],
      [{ deliveryId: 123 }, "Delivery ID must be a string."],
      [{ body: 123 }, "Body must be a string."],
      [{ externalUrl: 123 }, "External URL must be a string."],
      [{ author: 123 }, "Author must be a string."],
      [{ priority: 123 }, "Priority must be a string."],
    ] as const) {
      const response = await desk.app.request("http://localhost/api/agent/v1/events/ingest", {
        method: "POST",
        headers,
        body: JSON.stringify({ ...base, ...extra }),
      });
      expect(response.status, message).toBe(400);
      expect(await response.json(), message).toEqual({ error: { code: "bad_field", message } });
    }
  });

  it("validates setup proposals without Chinese field labels on REST and MCP", async () => {
    const { desk, auth, token } = await start();
    const taskResponse = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Setup proposal task" }),
    });
    expect(taskResponse.status).toBe(201);
    const taskId = stringField(objectField(await jsonObject(taskResponse), "task"), "id");
    const connectionResponse = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Setup host", url: "ws://127.0.0.1:9/ws" }),
    }));
    expect(connectionResponse.status).toBe(201);
    const connectionId = stringField(objectField(await jsonObject(connectionResponse), "connection"), "id");

    const stage = { name: "人工", kind: "human_only", position: 0, promptTemplate: "" };
    const cases = [
      [{ templates: ["bad"], projects: [] }, "Workflow item is malformed."],
      [{ templates: [{ key: "bad key!", name: "T", stages: [] }], projects: [] }, "Workflow key must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens."],
      [{ templates: [{ key: "same", name: "T1", stages: [stage] }, { key: "same", name: "T2", stages: [stage] }], projects: [] }, "Each Workflow key must be unique."],
      [{ templates: [], projects: ["bad"] }, "Project item is malformed."],
      [{ templates: [], projects: [{ templateKey: "bad key!" }] }, "Default workflow must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens."],
      [{ templates: [], projects: [{ key: "bad key!", connectionId, name: "P", defaultCwd: "/work/p" }] }, "Project key must start with a letter or number and contain only letters, numbers, dots, underscores, and hyphens."],
    ] as const;
    for (const [body, message] of cases) {
      const rest = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/setup-proposal`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(rest.status, message).toBe(400);
      expect(await rest.json(), message).toEqual({ error: { code: "bad_field", message } });

      const mcp = await rpc(desk, token, JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "submit_setup_proposal", arguments: { taskId, ...body } },
      }));
      expect(toolPayload(mcp.body), message).toEqual({ status: 400, code: "bad_field", message });
    }

    for (const [key, label, message] of [
      ["setup.list_required", "所选流程", "Selected workflows must be a list."],
      ["setup.key_duplicate", "所选项目", "Each Selected projects key must be unique."],
    ] as const) {
      expect(errorBody(httpError(400, "bad_field", key, { label }), AGENT_LANGUAGE).message).toBe(message);
    }
  });
});