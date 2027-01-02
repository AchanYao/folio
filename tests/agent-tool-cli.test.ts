import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_CONTEXT_RUN_HEADER, FOLIO_CONTEXT_TASK_HEADER } from "../shared/dto/common.js";
import { runToolCli, type ToolCliDeps } from "../cli/agent-tool.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function bufferSink() {
  let text = "";
  return {
    sink: { write: (chunk: string | Uint8Array) => { text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"); return true; } },
    text: () => text,
  };
}

function fakeSecret(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`;
}

function makeDeps(overrides: Partial<ToolCliDeps> & { env?: NodeJS.ProcessEnv; homedir?: string } = {}) {
  const stdout = bufferSink();
  const stderr = bufferSink();
  const deps: ToolCliDeps = {
    env: overrides.env ?? {},
    cwd: overrides.cwd ?? process.cwd(),
    homedir: overrides.homedir ?? "/nonexistent-home",
    stdout: stdout.sink,
    stderr: stderr.sink,
    stdin: overrides.stdin ?? { isTTY: true, readAll: async () => "" },
    fetchImpl: overrides.fetchImpl,
  };
  return { deps, out: stdout.text, err: stderr.text };
}

describe("folio tool CLI", () => {
  it("lists tools, prints tool info, and handles missing tool errors", async () => {
    const token = fakeSecret("desk_", "toolListSecret");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: NonNullable<ToolCliDeps["fetchImpl"]> = async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            { name: "add_comment", description: "Append a comment.\nSecond line.", inputSchema: { type: "object", properties: { body: { type: "string" } } } },
          ],
        },
      });
    };

    const listText = makeDeps({ env: { FOLIO_BASE_URL: "http://folio.test/", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["list"], listText.deps)).toBe(0);
    expect(listText.out()).toBe("add_comment\tAppend a comment.\n");
    expect(calls[0]?.url).toBe("http://folio.test/api/agent/v1/mcp");
    expect(calls[0]?.init.redirect).toBe("error");

    const listJson = makeDeps({ env: { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["list", "--json"], listJson.deps)).toBe(0);
    const expectedTool = {
      name: "add_comment",
      description: "Append a comment.\nSecond line.",
      inputSchema: { type: "object", properties: { body: { type: "string" } } },
    };
    const parsedListJson = JSON.parse(listJson.out()) as Record<string, unknown>;
    expect(parsedListJson).toEqual({ tools: [expectedTool] });
    expect(parsedListJson).not.toHaveProperty("jsonrpc");
    expect(parsedListJson).not.toHaveProperty("result");
    expect(listJson.out()).toBe(`${JSON.stringify({ tools: [expectedTool] })}\n`);

    const infoOk = makeDeps({ env: { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["info", "add_comment"], infoOk.deps)).toBe(0);
    expect(infoOk.out()).toContain("Tool: add_comment");
    expect(infoOk.out()).toContain('"body"');

    const infoMissing = makeDeps({ env: { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["info", "nope"], infoMissing.deps)).toBe(1);
    expect(infoMissing.err()).toContain("nope");

    // Subpath joining and DESK_* deprecation warning routed to stderr without polluting --json stdout
    const legacyToken = fakeSecret("desk_", "legacyListSecret");
    const legacyJson = makeDeps({
      env: { DESK_URL: "http://folio.test/subpath/", DESK_TOKEN: legacyToken },
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [{
              name: "echo",
              description: legacyToken,
              inputSchema: { type: "object", properties: {} },
              _meta: { fixture: legacyToken },
            }],
          },
        });
      },
    });
    expect(await runToolCli(["list", "--json"], legacyJson.deps)).toBe(0);
    expect(calls.at(-1)?.url).toBe("http://folio.test/subpath/api/agent/v1/mcp");
    expect(legacyJson.err()).toContain("deprecated");
    expect(legacyJson.out()).not.toContain(legacyToken);
    expect(legacyJson.out()).toContain("***");
    const legacyParsed = JSON.parse(legacyJson.out()) as Record<string, unknown>;
    expect(legacyParsed).toEqual({
      tools: [{
        name: "echo",
        description: "***",
        inputSchema: { type: "object", properties: {} },
        _meta: { fixture: "***" },
      }],
    });
    expect(legacyParsed).not.toHaveProperty("jsonrpc");
    expect(legacyParsed).not.toHaveProperty("result");
    expect(legacyJson.out()).toBe(`${JSON.stringify(legacyParsed)}\n`);
  });

  it("allows empty tool list JSON and fails closed with empty stdout on invalid list responses or errors", async () => {
    const token = fakeSecret("desk_", "toolListFailureSecret");
    const env = { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token };

    const helpOut = makeDeps({ env, fetchImpl: async () => { throw new Error("Unexpected request"); } });
    expect(await runToolCli(["--help"], helpOut.deps)).toBe(0);
    expect(helpOut.out()).toContain('list 默认显示文字；--json 只输出 {"tools":[...]} JSON 对象，不含 RPC 外层。');

    const emptyList = makeDeps({
      env,
      fetchImpl: async () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
    });
    expect(await runToolCli(["list", "--json"], emptyList.deps)).toBe(0);
    expect(emptyList.out()).toBe('{"tools":[]}\n');

    const badArg = makeDeps({ env, fetchImpl: async () => { throw new Error("Unexpected request"); } });
    expect(await runToolCli(["list", "extra", "--json"], badArg.deps)).toBe(1);
    expect(badArg.out()).toBe("");
    expect(badArg.err()).toContain("list [--json]");

    const cases = [
      { response: () => Response.json({ result: { tools: {} } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { isError: true, tools: [{ name: "add_comment" }] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [null] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [[]] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [{}] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [{ name: 123 }] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [{ name: "" }] } }), message: "工具列表响应格式不合法" },
      { response: () => Response.json({ result: { tools: [{ name: "   " }] } }), message: "工具列表响应格式不合法" },
      { response: () => new Response("not JSON"), message: "不是合法 JSON" },
      { response: () => Response.json({ error: { code: -32603, message: `upstream ${token}` } }), message: "upstream ***" },
      { response: () => new Response(`forbidden ${token}`, { status: 403 }), message: "403" },
    ];
    for (const { response, message } of cases) {
      const actual = makeDeps({ env, fetchImpl: async () => response() });
      expect(await runToolCli(["list", "--json"], actual.deps)).toBe(1);
      expect(actual.out()).toBe("");
      expect(actual.err()).toContain(message);
      expect(actual.err()).not.toContain(token);
    }

    const textError = makeDeps({
      env,
      fetchImpl: async () => Response.json({ result: { isError: true, tools: [{ name: "add_comment" }] } }),
    });
    expect(await runToolCli(["list"], textError.deps)).toBe(1);
    expect(textError.out()).toBe("");
    expect(textError.err()).toContain("工具列表响应格式不合法");
  });

  it("prints only the selected complete tool with --json, preserving default text and redacting secrets", async () => {
    const token = fakeSecret("desk_", "toolInfoSecret");
    const tool = {
      name: "add_comment", description: "Append a comment.\nSecond line.",
      inputSchema: { type: "object", properties: { body: { type: "string" } } },
      _meta: { fixture: token },
    };
    const fetchImpl: NonNullable<ToolCliDeps["fetchImpl"]> = async (_url, init) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ method: "tools/list" });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ ...tool, name: "other" }, tool] } });
    };
    const env = { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token };
    const text = makeDeps({ env, fetchImpl });
    expect(await runToolCli(["info", tool.name], text.deps)).toBe(0);
    expect(text.out()).toBe(`Tool: ${tool.name}\n\nDescription:\n  ${tool.description}\n\nInput Schema:\n${JSON.stringify(tool.inputSchema, null, 2)}\n`);

    const machine = makeDeps({ env: { DESK_URL: env.FOLIO_BASE_URL, DESK_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["info", tool.name, "--json"], machine.deps)).toBe(0);
    expect(machine.out().endsWith("\n")).toBe(true);
    expect(JSON.parse(machine.out())).toEqual({ ...tool, _meta: { fixture: "***" } });
    expect(machine.err()).toContain("deprecated");
    expect(machine.err()).not.toContain(token);
  });

  it("fails tool info --json with no stdout for invalid arguments, absent tools, bad lists, and upstream errors", async () => {
    const token = fakeSecret("desk_", "toolInfoFailureSecret");
    const env = { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token };
    for (const args of [["--json"], ["add_comment", "extra", "--json"]]) {
      const actual = makeDeps({ env, fetchImpl: async () => { throw new Error("Unexpected request"); } });
      expect(await runToolCli(["info", ...args], actual.deps)).toBe(1);
      expect(actual.out()).toBe("");
      expect(actual.err()).toContain("info <toolName> [--json]");
    }
    const cases = [
      { response: Response.json({ result: { tools: [] } }), message: "add_comment" },
      { response: Response.json({ result: { tools: {} } }), message: "响应格式不合法" },
      { response: Response.json({ result: { tools: [{ name: "add_comment" }] } }), message: "响应格式不合法" },
      { response: new Response("not JSON"), message: "不是合法 JSON" },
      { response: Response.json({ error: { code: -32603, message: `upstream ${token}` } }), message: "upstream ***" },
      { response: new Response(`forbidden ${token}`, { status: 403 }), message: "403" },
    ];
    for (const { response, message } of cases) {
      const actual = makeDeps({ env, fetchImpl: async () => response });
      expect(await runToolCli(["info", "add_comment", "--json"], actual.deps)).toBe(1);
      expect(actual.out()).toBe("");
      expect(actual.err()).toContain(message);
      expect(actual.err()).not.toContain(token);
    }
  });

  it("fails closed when an injected stage has FOLIO_TOKEN without FOLIO_BASE_URL and skips context headers for folio_run_ tokens", async () => {
    const runToken = fakeSecret("folio_run_", "stageTokenSecret");
    let called = 0;
    const seenHeaders: Headers[] = [];
    const fetchImpl: NonNullable<ToolCliDeps["fetchImpl"]> = async (_url, init) => {
      called += 1;
      seenHeaders.push(new Headers(init.headers));
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"ok":true}' }] } });
    };

    const missingBase = makeDeps({
      env: { FOLIO_TASK_ID: "tsk_1", FOLIO_STAGE_RUN_ID: "run_1", FOLIO_TOKEN: runToken },
      fetchImpl,
    });
    expect(await runToolCli(["call", "get_task_context"], missingBase.deps)).toBe(1);
    expect(called).toBe(0);
    expect(missingBase.err()).not.toContain(runToken);

    const runCall = makeDeps({
      env: {
        FOLIO_BASE_URL: "http://folio.test",
        FOLIO_TASK_ID: "tsk_1",
        FOLIO_STAGE_RUN_ID: "run_1",
        FOLIO_TOKEN: runToken,
      },
      fetchImpl,
    });
    expect(await runToolCli(["call", "get_task_context"], runCall.deps)).toBe(0);
    expect(seenHeaders[0]?.get(FOLIO_CONTEXT_TASK_HEADER)).toBeNull();
    expect(seenHeaders[0]?.get(FOLIO_CONTEXT_RUN_HEADER)).toBeNull();
  });

  it("supports inline JSON, stdin JSON, invalid args short-circuit, and per-call stage headers", async () => {
    const token = fakeSecret("desk_", "toolCallSecret");
    const seen: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl: NonNullable<ToolCliDeps["fetchImpl"]> = async (_url, init) => {
      seen.push({
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: token }) }] },
      });
    };

    const home = await makeTemp("folio-tool-home-");
    await mkdir(path.join(home, ".config", "folio"), { recursive: true });
    await writeFile(path.join(home, ".config", "folio", "config.json"), JSON.stringify({
      baseUrl: "http://config.folio.test",
      token,
    }));

    // Uninjected stage reads pair from config.json, ignores FOLIO_BASE_URL, and attaches stage headers
    const stageCall = makeDeps({
      homedir: home,
      env: {
        FOLIO_BASE_URL: "http://ignored.stage.test",
        FOLIO_TASK_ID: " tsk_A ",
        FOLIO_STAGE_RUN_ID: " run_A ",
      },
      stdin: { isTTY: false, readAll: async () => '{"taskId":"tsk_B","body":"多行\\n内容"}' },
      fetchImpl,
    });
    expect(await runToolCli(["call", "add_comment"], stageCall.deps)).toBe(0);
    expect(stageCall.out()).not.toContain(token);
    expect(stageCall.out()).toContain("***");
    expect(seen[0]?.headers.get(FOLIO_CONTEXT_TASK_HEADER)).toBe("tsk_A");
    expect(seen[0]?.headers.get(FOLIO_CONTEXT_RUN_HEADER)).toBe("run_A");
    // Does not mutate args.taskId
    expect((seen[0]?.body.params as { arguments: Record<string, unknown> }).arguments).toEqual({
      taskId: "tsk_B",
      body: "多行\n内容",
    });

    // External call (no stage env) sends no context headers
    const externalCall = makeDeps({
      env: { FOLIO_BASE_URL: "http://env.folio.test", FOLIO_TOKEN: token },
      fetchImpl,
    });
    expect(await runToolCli(["call", "add_comment", '{"taskId":"tsk_B","body":"ok"}'], externalCall.deps)).toBe(0);
    expect(seen[1]?.headers.get(FOLIO_CONTEXT_TASK_HEADER)).toBeNull();
    expect(seen[1]?.headers.get(FOLIO_CONTEXT_RUN_HEADER)).toBeNull();

    // Invalid JSON or non-object args fail locally with zero requests
    const badJson = makeDeps({ env: { FOLIO_BASE_URL: "http://env.folio.test", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["call", "add_comment", "{not-json"], badJson.deps)).toBe(1);
    const badArray = makeDeps({ env: { FOLIO_BASE_URL: "http://env.folio.test", FOLIO_TOKEN: token }, fetchImpl });
    expect(await runToolCli(["call", "add_comment", "[]"], badArray.deps)).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it("exits 1 on HTTP error, JSON-RPC error, and tool isError without leaking the token", async () => {
    const token = fakeSecret("desk_", "toolErrorSecret");
    const cases: Array<() => Promise<Response>> = [
      async () => Response.json({ error: { code: "bad_field", message: `bad ${token}` } }, { status: 400 }),
      async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: `unknown ${token}` } }),
      async () => Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: `denied ${token}` }] } }),
    ];
    for (const responder of cases) {
      const ctx = makeDeps({
        env: { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: token },
        fetchImpl: responder,
      });
      expect(await runToolCli(["call", "add_comment", '{"body":"x"}'], ctx.deps)).toBe(1);
      expect(ctx.err()).not.toContain(token);
      expect(ctx.err()).toContain("***");
    }
  });

  it("runs concurrent real folio.mjs subprocesses with isolated stage headers", async () => {
    const token = fakeSecret("desk_", "realProcSecret");
    const home = await makeTemp("folio-tool-proc-");
    await mkdir(path.join(home, ".config", "folio"), { recursive: true });
    const received: Array<{ task: string | null; run: string | null; auth: string | null; args: unknown }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { params?: { arguments?: unknown } };
        received.push({
          task: (req.headers[FOLIO_CONTEXT_TASK_HEADER] as string | undefined) ?? null,
          run: (req.headers[FOLIO_CONTEXT_RUN_HEADER] as string | undefined) ?? null,
          auth: req.headers.authorization ?? null,
          args: payload.params?.arguments ?? null,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    await writeFile(path.join(home, ".config", "folio", "config.json"), JSON.stringify({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token,
    }));

    const runSubprocess = (taskId: string, runId: string) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [path.resolve("cli/folio.mjs"), "tool", "call", "add_comment"], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          USERPROFILE: home,
          FOLIO_CONFIG_PATH: path.join(home, ".config", "folio", "config.json"),
          FOLIO_TASK_ID: taskId,
          FOLIO_STAGE_RUN_ID: runId,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.end(JSON.stringify({ taskId, body: `from ${taskId}` }));
    });

    try {
      const [first, second] = await Promise.all([
        runSubprocess("tsk_one", "run_one"),
        runSubprocess("tsk_two", "run_two"),
      ]);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual({ ok: true });
      expect(JSON.parse(second.stdout)).toEqual({ ok: true });
      expect(received).toHaveLength(2);
      expect(received.map((item) => [item.task, item.run]).sort()).toEqual([
        ["tsk_one", "run_one"],
        ["tsk_two", "run_two"],
      ]);
      expect(received.every((item) => item.auth === `Bearer ${token}`)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
