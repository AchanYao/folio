import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStdioBuffer, encodeReply, handleStdioMessage, pushStdio } from "../cli/mcp.js";
import { callTool, discoverTools, toolEnvFromProcess, type ToolEnv } from "../cli/mcp-tools.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const legacyNames = ["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"];

type StdioReply = {
  result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }>; isError?: boolean };
};

async function ask(env: ToolEnv, message: unknown): Promise<StdioReply | null> {
  const replies: string[] = [];
  await handleStdioMessage(JSON.stringify(message), (text) => replies.push(text), env);
  if (replies.length === 0) return null;
  expect(replies).toHaveLength(1);
  return JSON.parse(replies[0]!) as StdioReply;
}

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("mcp stdio", () => {
  it.each(["lines", "frames"] as const)("round-trips fragmented %s requests with UTF-8 byte lengths and preserves order", async (mode) => {
    const env: ToolEnv = { base: "http://folio.test", token: "" };
    const state = createStdioBuffer();
    const first = JSON.stringify({ jsonrpc: "2.0", id: "你好", method: "ping" });
    const second = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const third = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" });
    const frame = (body: string) => mode === "frames"
      ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
      : `${body}\n`;
    const firstRequest = Buffer.from(frame(first));
    const requests = Buffer.concat([firstRequest, Buffer.from(frame(second) + frame(third))]);
    const split = requests.indexOf(Buffer.from("你好")) + 1;
    const bodies: string[] = [];
    const receive = (body: string) => bodies.push(body);
    pushStdio(state, requests.subarray(0, 7), receive);
    pushStdio(state, requests.subarray(7, split), receive);
    expect(bodies).toEqual([]);
    pushStdio(state, requests.subarray(split, firstRequest.length + 7), receive);
    expect(bodies).toEqual([first]);
    pushStdio(state, requests.subarray(firstRequest.length + 7), receive);
    expect(bodies).toEqual([first, second, third]);

    const replies: unknown[] = [];
    for (const body of bodies) {
      await handleStdioMessage(body, (reply) => {
        expect(encodeReply(reply, state.replyMode)).toBe(frame(reply));
        replies.push(JSON.parse(reply) as unknown);
      }, env);
    }
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: "你好", result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
  });

  const discoveryFailures = [
    ["RPC -32601", () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found." } }), "Method not found.", true],
    ...[404, 405, 501].flatMap((status) => [
      [`HTTP ${status} JSON`, () => Response.json({ error: { code: "not_supported", message: "MCP unavailable." } }, { status }), "MCP unavailable.", true] as const,
      [`HTTP ${status} text`, () => new Response("MCP unavailable.", { status }), `HTTP ${status}`, true] as const,
    ]),
    ["HTTP 401", () => new Response(null, { status: 401 }), "HTTP 401", false],
    ["HTTP 403", () => new Response(null, { status: 403 }), "HTTP 403", false],
    ["HTTP 500", () => new Response(null, { status: 500 }), "HTTP 500", false],
    ["HTTP 503", () => new Response(null, { status: 503 }), "HTTP 503", false],
    ["other RPC error", () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params." } }), "Invalid params.", false],
    ["network error", () => { throw new Error("Network unavailable."); }, "Network unavailable.", false],
  ] as const;

  describe.each(["desk", "folio_run", "folio_watch"])("discovery with %s tokens", (family) => {
    it.each(discoveryFailures)("does not repeat discovery after %s and limits legacy fallback", async (label, respond, message, legacyAllowed) => {
      const requests: Array<{ url: string; method?: string; body: unknown }> = [];
      const token = `${family}_discovery_${label.replaceAll(" ", "_")}`;
      const id = "list-catalog";
      const reply = await ask({
        base: "http://folio.test",
        token,
        warn: () => {},
        fetchImpl: async (input, init) => {
          requests.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) as unknown });
          return respond();
        },
      }, { jsonrpc: "2.0", id, method: "tools/list" });
      expect(requests).toEqual([{
        url: "http://folio.test/api/agent/v1/mcp",
        method: "POST",
        body: expect.objectContaining({ jsonrpc: "2.0", method: "tools/list" }),
      }]);
      if (family === "desk" && legacyAllowed) {
        expect(reply).toMatchObject({ jsonrpc: "2.0", id, result: { tools: legacyNames.map((name) => ({ name })) } });
        expect(reply).not.toHaveProperty("error");
      } else {
        expect(reply).toEqual({
          jsonrpc: "2.0", id,
          error: { code: -32000, message: family === "desk" ? message : "The stage tool catalog is temporarily unavailable." },
        });
      }
    });
  });

  it.each([
    { label: "remote order", token: "desk_ordered_catalog", tools: [{ name: "get_task_context" }, { name: "add_artifact" }] },
    { label: "empty catalog", token: "desk_empty_catalog", tools: [] },
  ])("returns the $label unchanged", async ({ token, tools }) => {
    const reply = await ask({
      base: "http://folio.test",
      token,
      fetchImpl: async () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools } }),
    }, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(reply).toEqual({ jsonrpc: "2.0", id: 2, result: { tools } });
  });

  it.each([404, 501])("does not treat HTTP %i with an unreadable body as fallback evidence", async (status) => {
    const token = "desk_unreadable_body";
    const requests: string[] = [];
    const env: ToolEnv = {
      base: "http://folio.test",
      token,
      warn: () => {},
      fetchImpl: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return new Response(new ReadableStream({ start: (controller) => controller.error(new Error(`Stream failed for ${token}.`)) }), { status });
      },
    };
    const failure = { status, message: "Stream failed for ***." };
    await expect(discoverTools(env)).rejects.toMatchObject(failure);
    await expect(callTool("add_artifact", { taskId: "tsk_local" }, env)).rejects.toMatchObject(failure);
    expect(requests).toEqual(["/api/agent/v1/mcp", "/api/agent/v1/mcp"]);
  });

  const token = " desk_failure_fixture ";
  const detail = `Failure [${token}] [${token.trim()}].`;
  const redactedDetail = "Failure [***] [***].";
  const rpcFailure = { error: { code: -32601, message: detail } };
  const toolFailure = { result: { isError: true, content: [{ type: "text", text: detail }] } };

  it.each([
    { label: "transport", respond: () => { throw new Error(detail); }, message: redactedDetail },
    { label: "HTTP JSON", respond: () => Response.json({ error: { message: detail } }, { status: 500 }), message: redactedDetail },
    { label: "HTTP text", respond: () => new Response(detail, { status: 500 }), message: "HTTP 500" },
    { label: "RPC error", respond: () => Response.json({ error: { code: -32602, message: detail } }), message: redactedDetail },
    { label: "MCP tool error", respond: () => Response.json(toolFailure), message: redactedDetail },
  ])("redacts known credentials at both stdio error exits for $label", async ({ respond, message }) => {
    const requests: string[] = [];
    const env: ToolEnv = {
      base: "http://folio.test",
      token,
      fetchImpl: async (input) => { requests.push(new URL(String(input)).pathname); return respond(); },
    };
    expect(await ask(env, { id: 1, method: "tools/list" })).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } });
    expect(await ask(env, { id: 2, method: "tools/call", params: { name: "add_artifact", arguments: { taskId: "tsk_local" } } })).toEqual({
      jsonrpc: "2.0", id: 2, result: { isError: true, content: [{ type: "text", text: message }] },
    });
    expect(requests).toEqual(["/api/agent/v1/mcp", "/api/agent/v1/mcp"]);
  });

  it.each([404, 501].flatMap((status) => [
    { status, kind: "numeric RPC", body: rpcFailure },
    { status, kind: "JSON-RPC envelope", body: { jsonrpc: "2.0", error: { message: detail } } },
    { status, kind: "MCP result", body: toolFailure },
    // JSON.stringify cannot preserve 1e400 as a numeric JSON literal.
    { status, kind: "overflowing numeric RPC", body: '{"error":{"code":1e400,"message":"upstream"}}' },
  ]))("preserves HTTP $status but does not downgrade a $kind failure", async ({ status, body }) => {
    const requests: string[] = [];
    const env: ToolEnv = {
      base: "http://folio.test",
      token,
      warn: () => {},
      fetchImpl: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
      },
    };
    const failure = { status, message: typeof body === "string" ? "upstream" : redactedDetail };
    await expect(discoverTools(env)).rejects.toMatchObject(failure);
    await expect(callTool("add_artifact", { taskId: "tsk_local" }, env)).rejects.toMatchObject(failure);
    expect(requests).toEqual(["/api/agent/v1/mcp", "/api/agent/v1/mcp"]);
  });

  it.each([
    { label: "404 fallback", status: 404, withMessage: true, body: { jsonrpc: "2.0", error: { code: -32603 } }, failure: "Failure for ***." },
    { label: "501 fallback without an error message", status: 501, body: { jsonrpc: "2.0", error: { code: -32603 } }, failure: "Tool call failed." },
    { label: "cached legacy", status: 404, cached: true, withMessage: true, body: { jsonrpc: "2.0", error: { code: -32603 } }, failure: "Failure for ***." },
    { label: "ordinary REST success with a numeric error field", status: 404, body: { id: "art_local", error: { code: 1 } } },
    { label: "ordinary REST success with a nonnumeric RPC code", status: 404, body: { id: "art_local", jsonrpc: "2.0", error: { code: "warning" } } },
  ])("classifies HTTP 200 from $label without replaying a write", async ({ label, status, cached, withMessage, body, failure }) => {
    const requests: string[] = [];
    const rest = "/api/agent/v1/tasks/tsk_local/artifacts";
    const mcp = "/api/agent/v1/mcp";
    const caseToken = `${token.trim()}_${status}_${label.replaceAll(" ", "_")}`;
    const env: ToolEnv = {
      base: "http://folio.test", token: caseToken, warn: () => {},
      fetchImpl: async (input) => {
        const path = new URL(String(input)).pathname;
        requests.push(path);
        if (path === mcp) return new Response(null, { status });
        return Response.json(withMessage ? { ...body, error: { ...body.error, message: `Failure for ${caseToken}.` } } : body);
      },
    };
    if (cached) {
      expect(await discoverTools(env)).toEqual(expect.arrayContaining([expect.objectContaining({ name: "add_artifact" })]));
      expect(requests.splice(0)).toEqual([mcp]);
    }
    const reply = await ask(env, { id: 2, method: "tools/call", params: { name: "add_artifact", arguments: { taskId: "tsk_local" } } });
    if (failure) {
      expect(reply).toEqual({ jsonrpc: "2.0", id: 2, result: { isError: true, content: [{ type: "text", text: failure }] } });
    } else {
      expect(reply?.result?.isError).not.toBe(true);
      expect(JSON.parse(reply?.result?.content?.[0]?.text ?? "null")).toEqual(body);
    }
    expect(requests).toEqual(cached ? [rest] : [mcp, rest]);
  });

  it.each(["folio_run", "folio_watch"])("never downgrades a whitespace-padded %s token or adds attribution", async (family) => {
    const requests: Request[] = [];
    const env: ToolEnv = {
      base: "http://folio.test",
      token: ` \t${family}_padded\n`,
      stageTaskId: "tsk_local", stageRunId: "run_local", sourceAgentId: "agt_local",
      warn: () => {},
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init));
        return new Response("Not found.", { status: 404 });
      },
    };
    await expect(discoverTools(env)).rejects.toThrow("The stage tool catalog is temporarily unavailable.");
    await expect(callTool("add_artifact", { taskId: "tsk_local" }, env)).rejects.toThrow("HTTP 404");
    expect(requests.map((request) => [
      new URL(request.url).pathname, request.headers.get("authorization"), request.headers.get("x-folio-task-id"),
      request.headers.get("x-folio-stage-run-id"), request.headers.get("x-folio-source-agent-id"),
    ])).toEqual(Array.from({ length: 2 }, () => ["/api/agent/v1/mcp", `Bearer ${family}_padded`, null, null, null]));
  });

  it("does not cache legacy after a catalog result conflicts with HTTP 405", async () => {
    const requests: string[] = [];
    const env: ToolEnv = {
      base: "http://folio.test", token: "desk_conflicting_catalog", warn: () => {},
      fetchImpl: async (input, init) => {
        const route = new URL(String(input)).pathname;
        requests.push(route);
        return JSON.parse(String(init?.body)).method === "tools/list"
          ? Response.json({ result: { tools: [] } }, { status: 405 })
          : Response.json({ result: { content: [{ type: "text", text: "" }] } });
      },
    };
    await expect(discoverTools(env)).rejects.toMatchObject({ status: 405, message: "HTTP 405 conflicts with the MCP result." });
    await expect(callTool("add_artifact", { taskId: "tsk_local" }, env)).resolves.toBe("");
    expect(requests).toEqual(["/api/agent/v1/mcp", "/api/agent/v1/mcp"]);
  });

  it.each([
    { label: "absent tools", result: {} },
    { label: "null tool", result: { tools: [null] } },
    { label: "non-string name", result: { tools: [{ name: 1 }] } },
  ])("rejects a catalog with $label", async ({ result }) => {
    const reply = await ask({
      base: "http://folio.test", token: "desk_invalid_catalog",
      fetchImpl: async () => Response.json({ result }),
    }, { id: 1, method: "tools/list" });
    expect(reply).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "The tool catalog is unavailable." } });
  });

  it("sanitizes unexpected errors from legacy warning callbacks at the module exits", async () => {
    const env: ToolEnv = {
      base: "http://folio.test", token,
      fetchImpl: async () => new Response(null, { status: 404 }),
      warn: () => { throw new Error(detail); },
    };
    await expect(discoverTools(env)).rejects.toThrow(redactedDetail);
    await expect(callTool("list_my_tasks", {}, env)).rejects.toThrow(redactedDetail);
  });

  it.each([
    { name: "FOLIO before DESK", env: { FOLIO_BASE_URL: "http://folio.test/", FOLIO_TOKEN: "desk_canonical", DESK_URL: "http://legacy.test/", DESK_TOKEN: "desk_legacy" }, base: "http://folio.test", token: "desk_canonical" },
    { name: "DESK aliases for empty FOLIO values", env: { FOLIO_BASE_URL: "", FOLIO_TOKEN: "", DESK_URL: "http://legacy.test/", DESK_TOKEN: "desk_legacy" }, base: "http://legacy.test", token: "desk_legacy" },
    { name: "separate address and token selection", env: { FOLIO_BASE_URL: "http://folio.test/", DESK_TOKEN: "desk_legacy" }, base: "http://folio.test", token: "desk_legacy" },
    { name: "local default address", env: { FOLIO_TOKEN: "desk_canonical" }, base: "http://127.0.0.1:47321", token: "desk_canonical" },
  ])("uses $name on the MCP request", async ({ env, base, token }) => {
    const requests: Request[] = [];
    const reply = await ask({
      ...toolEnvFromProcess({ ...env, FOLIO_TASK_ID: " tsk_caller ", FOLIO_STAGE_RUN_ID: " run_caller " }),
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
      },
    }, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(reply).toEqual({ jsonrpc: "2.0", id: 3, result: { tools: [] } });
    expect(requests.map((request) => [
      request.url, request.headers.get("authorization"), request.headers.get("x-folio-task-id"), request.headers.get("x-folio-stage-run-id"),
    ])).toEqual([[`${base}/api/agent/v1/mcp`, `Bearer ${token}`, "tsk_caller", "run_caller"]]);
  });

  it("matches HTTP initialize and forwards scoped and admin calls with their distinct permissions", async () => {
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
    for (const [requested, negotiated] of [
      ["2025-03-26", "2025-03-26"], ["2024-11-05", "2024-11-05"], ["2099-01-01", "2025-03-26"], [undefined, "2025-03-26"],
    ]) {
      const message = { jsonrpc: "2.0", id: 1, method: "initialize", params: requested === undefined ? undefined : { protocolVersion: requested } };
      const http = await desk.app.request("http://localhost/api/agent/v1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
        body: JSON.stringify(message),
      });
      expect(http.status).toBe(200);
      const httpReply: unknown = await http.json();
      expect(httpReply).toMatchObject({ result: { protocolVersion: negotiated, serverInfo: { name: "folio", version: expect.stringMatching(/^\d+\.\d+\.\d+/) } } });
      expect(await ask(runEnv, message)).toEqual(httpReply);
    }
    expect(await ask(runEnv, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await ask(runEnv, { jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(await ask(runEnv, { jsonrpc: "2.0", id: 10, method: "unsupported" })).toEqual({ jsonrpc: "2.0", id: 10, error: { code: -32601, message: "Method not found." } });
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
    expect(denied?.result?.isError).toBe(true);
    expect(JSON.parse(denied?.result?.content?.[0]?.text ?? "{}")).toMatchObject({ status: 403, code: "forbidden" });
    expect(desk.store.templates.getWorkflowTemplate(templateId)).toBeTruthy();
    const removed = await ask(adminEnv, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "delete_template", arguments: { templateId } } });
    expect(JSON.parse(removed?.result?.content?.[0]?.text ?? "{}")).toMatchObject({ ok: true, deleted: { id: templateId } });
    expect(desk.store.templates.getWorkflowTemplate(templateId)).toBeNull();
  });
});
