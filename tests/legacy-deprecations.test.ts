import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli/folioctl.js";
import { handleStdioMessage } from "../cli/mcp.js";
import { callTool, discoverTools, type ToolEnv } from "../cli/mcp-tools.js";
import { legacyAttachmentEnvWarning, legacyCliEnvWarning } from "../shared/env-contract.js";
import { authed, boot, cleanup, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const roots: string[] = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
  while (roots.length) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe("legacy compatibility deprecations", () => {
  it("adds deprecation headers to legacy progress and submit routes without marking artifacts", async () => {
    const desk = await boot();
    opened.push({ root: desk.root, close: () => desk.close() });
    const auth = await login(desk.app, desk.passphrase);
    const connection = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    }));
    const connectionBody = (await connection.json()) as { connection: { id: string } };
    const connectionId = connectionBody.connection.id;
    expect((await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const project = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "弃用路由", defaultConnectionId: connectionId, defaultCwd: "/work/app" }),
    }));
    const projectBody = (await project.json()) as { project: { id: string } };
    const projectId = projectBody.project.id;
    const task = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId, title: "弃用路由任务" }),
    }));
    const taskBody = (await task.json()) as { task: { id: string } };
    const taskId = taskBody.task.id;
    const issued = await desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "弃用路由令牌" }),
    }));
    const issuedBody = (await issued.json()) as { secret: string };
    const token = issuedBody.secret;
    const agent = (method: string, pathname: string, body: unknown) => desk.app.request(`http://localhost${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const artifact = await agent("POST", `/api/agent/v1/tasks/${taskId}/artifacts`, { label: "diff", href: "https://example.invalid/diff" });
    expect(artifact.status).toBe(201);
    expect(artifact.headers.get("deprecation")).toBeNull();
    expect(artifact.headers.get("warning")).toBeNull();
    expect((await artifact.json()) as unknown).toMatchObject({ artifact: { label: "diff" } });

    const progress = await agent("POST", `/api/agent/v1/tasks/${taskId}/progress`, { note: "还在写", nextAction: "补测试" });
    expect(progress.status).toBe(200);
    expect(progress.headers.get("deprecation")).toBe("true");
    expect(progress.headers.get("warning")).toMatch(/^299 - ".+"$/);
    expect(progress.headers.get("warning")).toContain("/api/agent/v1/tasks/:id/comments");
    expect(progress.headers.get("warning")).toContain("PATCH /api/agent/v1/tasks/:id");
    expect((await progress.json()) as unknown).toMatchObject({ task: { id: taskId, status: "in_progress", nextAction: "补测试" } });

    const submit = await agent("POST", `/api/agent/v1/tasks/${taskId}/submit`, { note: "请验收" });
    expect(submit.status).toBe(200);
    expect(submit.headers.get("deprecation")).toBe("true");
    expect(submit.headers.get("warning")).toMatch(/^299 - ".+"$/);
    expect(submit.headers.get("warning")).toContain("PATCH /api/agent/v1/tasks/:id");
    expect(submit.headers.get("warning")).toContain("/api/agent/v1/tasks/:id/deliver");
    expect((await submit.json()) as unknown).toMatchObject({ task: { id: taskId, status: "awaiting_review" } });
  });

  it("warns once on stdio legacy discovery and legacy tools without warning for forwarded add_artifact", async () => {
    const discoveryWarnings: string[] = [];
    const down: ToolEnv = {
      base: "http://folio.test",
      token: "desk_legacy_discovery_case",
      warn: (message) => discoveryWarnings.push(message),
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    };
    expect((await discoverTools(down)).map((tool) => tool.name)).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
    expect(discoveryWarnings).toHaveLength(1);
    expect(discoveryWarnings[0]).toMatch(/deprecated|弃用/i);
    expect(discoveryWarnings[0]).toContain("legacy");
    expect(discoveryWarnings[0]).toContain("/api/agent/v1/mcp");
    await discoverTools(down);
    expect(discoveryWarnings).toHaveLength(1);

    const calls: string[] = [];
    const toolWarnings: string[] = [];
    const legacyTools: ToolEnv = {
      base: "http://folio.test",
      token: "desk_legacy_tools_case",
      warn: (message) => toolWarnings.push(message),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        return Response.json({ ok: true });
      },
    };
    expect(await callTool("list_my_tasks", {}, legacyTools)).toContain("ok");
    expect(await callTool("post_progress", { taskId: "tsk_1", note: "进度" }, legacyTools)).toContain("ok");
    expect(await callTool("submit_for_review", { taskId: "tsk_1", note: "请验收" }, legacyTools)).toContain("ok");
    expect(calls).toEqual([
      "GET /api/agent/v1/tasks",
      "POST /api/agent/v1/tasks/tsk_1/progress",
      "POST /api/agent/v1/tasks/tsk_1/submit",
    ]);
    expect(toolWarnings).toHaveLength(3);
    for (const warning of toolWarnings) {
      expect(warning).toMatch(/deprecated|弃用/i);
      expect(warning).toContain("/api/agent/v1/mcp");
    }
    expect(toolWarnings[0]).toContain("list_tasks");
    expect(toolWarnings[1]).toContain("add_comment");
    expect(toolWarnings[2]).toContain("deliver_stage");
    await callTool("list_my_tasks", {}, legacyTools);
    expect(toolWarnings).toHaveLength(3);

    const forwarded: unknown[] = [];
    const forwardWarnings: string[] = [];
    const forwardEnv: ToolEnv = {
      base: "http://folio.test",
      token: "desk_artifact_forward_case",
      warn: (message) => forwardWarnings.push(message),
      fetchImpl: async (_input, init) => {
        forwarded.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({ result: { content: [{ type: "text", text: "artifact-forwarded" }] } });
      },
    };
    expect(await callTool("add_artifact", { taskId: "tsk_1", label: "diff", href: "https://example.invalid/diff" }, forwardEnv)).toBe("artifact-forwarded");
    expect(forwarded[0]).toMatchObject({ method: "tools/call", params: { name: "add_artifact" } });
    expect(forwardWarnings).toEqual([]);
  });

  it("warns for add_artifact only when the legacy REST fallback is actually used", async () => {
    const missingMcpWarnings: string[] = [];
    let fallbackHits = 0;
    const fallbackEnv: ToolEnv = {
      base: "http://folio.test",
      token: "desk_artifact_fallback_case",
      warn: (message) => missingMcpWarnings.push(message),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/agent/v1/mcp") {
          return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
        }
        expect(url.pathname).toBe("/api/agent/v1/tasks/tsk_1/artifacts");
        fallbackHits += 1;
        return Response.json({ artifact: { id: "art_1" } }, { status: 201 });
      },
    };
    expect(await callTool("add_artifact", { taskId: "tsk_1", label: "diff", href: "https://example.invalid/diff" }, fallbackEnv)).toContain("art_1");
    expect(fallbackHits).toBe(1);
    expect(missingMcpWarnings).toHaveLength(1);
    expect(missingMcpWarnings[0]).toMatch(/deprecated|弃用/i);
    expect(missingMcpWarnings[0]).toContain("add_artifact");
    expect(missingMcpWarnings[0]).toContain("/api/agent/v1/mcp");

    const legacyWarnings: string[] = [];
    let legacyHits = 0;
    const legacyEnv: ToolEnv = {
      base: "http://folio.test",
      token: "desk_artifact_legacy_case",
      warn: (message) => legacyWarnings.push(message),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/agent/v1/mcp") {
          return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
        }
        legacyHits += 1;
        return Response.json({ artifact: { id: "art_legacy" } }, { status: 201 });
      },
    };
    expect((await discoverTools(legacyEnv)).map((tool) => tool.name)).toContain("add_artifact");
    expect(legacyWarnings).toHaveLength(1);
    expect(await callTool("add_artifact", { taskId: "tsk_1", label: "diff", href: "https://example.invalid/diff" }, legacyEnv)).toContain("art_legacy");
    expect(legacyHits).toBe(1);
    expect(legacyWarnings).toHaveLength(2);
    expect(legacyWarnings[1]).toContain("add_artifact");

    const runWarnings: string[] = [];
    const runEnv: ToolEnv = {
      base: "http://folio.test",
      token: "folio_run_stage_case",
      warn: (message) => runWarnings.push(message),
      fetchImpl: async () => { throw new Error("down"); },
    };
    await expect(discoverTools(runEnv)).rejects.toThrow();
    expect(runWarnings).toEqual([]);
  });

  it("keeps stdio JSON-RPC stdout clean while warning on stderr for legacy discovery and env aliases", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const result = await runNode(["--import", "tsx", "cli/mcp.ts"], {
        env: {
          ...process.env,
          FOLIO_BASE_URL: "",
          FOLIO_TOKEN: "",
          FOLIO_TASK_ID: "",
          FOLIO_STAGE_RUN_ID: "",
          DESK_URL: `http://127.0.0.1:${port}`,
          DESK_TOKEN: ["desk", "secret", "stdio", "value"].join("_"),
        },
        input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
      });
      expect(result.code).toBe(0);
      const lines = result.stdout.split("\n").filter(Boolean);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        const reply = JSON.parse(line) as { result?: { tools?: Array<{ name: string }> } };
        expect(reply.result?.tools?.map((tool) => tool.name)).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
      }
      expect(result.stderr).toMatch(/deprecated|弃用/i);
      expect(result.stderr).toContain("legacy");
      expect(result.stderr).toContain("DESK_URL");
      expect(result.stderr).toContain("DESK_TOKEN");
      expect(result.stderr).toContain("/api/agent/v1/mcp");
      expect((result.stderr.match(/DESK_URL/g) ?? []).length).toBe(1);
      expect((result.stderr.match(/legacy/g) ?? []).length).toBe(1);
      expect(result.stderr).not.toContain(["desk", "secret", "stdio", "value"].join("_"));
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  }, 15_000);

  it("warns old npm run desk on stderr while keeping stdout format and exit code", async () => {
    let authorization = "";
    const server = createServer((req, res) => {
      authorization = req.headers.authorization ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tasks: [{ status: "backlog", id: "tsk_1", title: "旧命令", nextAction: "" }] }));
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const result = await runNode(["--import", "tsx", "cli/desk.ts", "tasks", "list"], {
        env: {
          ...process.env,
          FOLIO_BASE_URL: "",
          FOLIO_TOKEN: "",
          FOLIO_TASK_ID: "",
          FOLIO_STAGE_RUN_ID: "",
          DESK_URL: `http://127.0.0.1:${port}`,
          DESK_TOKEN: "desk_secret_desk_value",
        },
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("backlog\ttsk_1\t旧命令\t\n");
      expect(authorization).toBe("Bearer desk_secret_desk_value");
      expect(result.stderr).toContain("npm run desk");
      expect(result.stderr).toContain("/api/agent/v1/mcp");
      expect(result.stderr).toContain("DESK_URL");
      expect(result.stderr).toContain("DESK_TOKEN");
      expect(result.stderr).not.toContain("desk_secret_desk_value");
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  }, 15_000);

  it("warns when the attachment CLI falls back to DESK_URL or DESK_TOKEN and stays quiet otherwise", async () => {
    expect(legacyCliEnvWarning({ DESK_URL: "http://desk.example", DESK_TOKEN: "first-secret" })).toMatch(/DESK_URL.*DESK_TOKEN/);
    expect(legacyCliEnvWarning({ FOLIO_BASE_URL: "http://folio.example", DESK_URL: "http://desk.example", FOLIO_TOKEN: "folio-token", DESK_TOKEN: "desk-token" })).toBeNull();
    expect(legacyCliEnvWarning({ FOLIO_TASK_ID: "tsk_1", DESK_URL: "http://desk.example", DESK_TOKEN: "desk-token" })).toBeNull();
    expect(legacyAttachmentEnvWarning({ FOLIO_BASE_URL: "  ", DESK_URL: " http://desk.example " })).toContain("DESK_URL");
    expect(legacyAttachmentEnvWarning({ FOLIO_TOKEN: "folio-token", DESK_TOKEN: "desk-token" })).toBeNull();
    expect(legacyCliEnvWarning({ DESK_TOKEN: "do-not-print-this-token" })).not.toContain("do-not-print-this-token");

    const root = await mkdtemp(path.join(tmpdir(), "folio-legacy-env-"));
    roots.push(root);
    const cwd = path.join(root, "work");
    await mkdir(cwd, { recursive: true });
    const file = path.join(cwd, "note.txt");
    await writeFile(file, "hi");

    const run = async (env: NodeJS.ProcessEnv) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const code = await runCli(["upload", "tsk_1", file], {
        env,
        cwd,
        homedir: root,
        stdout: { write(chunk) { out.push(Buffer.from(chunk)); } },
        stderr: { write(chunk) { err.push(Buffer.from(chunk)); } },
        fetchImpl: async () => new Response(JSON.stringify({
          attachment: { id: "att_1", filename: "note.txt", sizeBytes: 2, sha256: "abc" },
        }), { status: 201, headers: { "content-type": "application/json" } }),
      });
      return { code, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") };
    };

    const legacy = await run({ DESK_URL: "http://desk.example", DESK_TOKEN: "desk_secret_attachment_value" });
    expect(legacy.code).toBe(0);
    expect(legacy.out).toContain("att_1");
    expect(legacy.err).toMatch(/deprecated|弃用/i);
    expect(legacy.err).toContain("DESK_URL");
    expect(legacy.err).toContain("DESK_TOKEN");
    expect(legacy.err).toContain("FOLIO_BASE_URL");
    expect(legacy.err).toContain("FOLIO_TOKEN");
    expect(`${legacy.out}${legacy.err}`).not.toContain("desk_secret_attachment_value");

    const canonical = await run({
      FOLIO_BASE_URL: "http://folio.example",
      FOLIO_TOKEN: "folio_secret_value",
      DESK_URL: "http://desk.example",
      DESK_TOKEN: "desk_secret_attachment_value",
    });
    expect(canonical.code).toBe(0);
    expect(canonical.err).not.toMatch(/deprecated|弃用/i);
    expect(canonical.err).not.toContain("DESK_URL");
    expect(canonical.err).not.toContain("DESK_TOKEN");

    const staged = await run({
      FOLIO_TASK_ID: "tsk_1",
      FOLIO_BASE_URL: "http://stage.example",
      FOLIO_TOKEN: "folio_secret_value",
      DESK_URL: "http://desk.example",
      DESK_TOKEN: "desk_secret_attachment_value",
    });
    expect(staged.code).toBe(0);
    expect(staged.err).not.toMatch(/deprecated|弃用/i);
    expect(staged.err).not.toContain("DESK_URL");
    expect(staged.err).not.toContain("DESK_TOKEN");
  });

  it("prints stdio deprecation warnings through the ToolEnv warn hook instead of stdout", async () => {
    const warnings: string[] = [];
    const env: ToolEnv = {
      base: "http://folio.test",
      token: "desk_warn_once_case",
      warn: (message) => warnings.push(message),
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    };
    await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), () => {}, env);
    await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), () => {}, env);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("legacy");
  });
});

function runNode(args: string[], options: { env: NodeJS.ProcessEnv; input?: string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string }>();
  const child = spawn(process.execPath, args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.on("error", reject);
  child.on("close", (code) => resolve({
    code,
    stdout: Buffer.concat(out).toString("utf8"),
    stderr: Buffer.concat(err).toString("utf8"),
  }));
  child.stdin.end(options.input ?? "");
  return promise;
}