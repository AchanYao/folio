import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { mkdtemp, open, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runCli, type CliDeps } from "../cli/folioctl.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, login } from "./helpers.js";

const SECRET = "folio-token-should-not-leak";
const ADMIN_SECRET = "admin-config-token-should-not-leak";
const MCP_SECRET = "mcp-token-should-not-leak";
const LIMIT = 25 * 1024 * 1024;
const FOLIO = path.resolve("cli/folio");

const roots: string[] = [];

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe("folioctl config", () => {
  it("prefers env over the config file and never reads mcp_servers.json", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(home, "mcp_servers.json"), JSON.stringify({ folio: { token: MCP_SECRET, baseUrl: "http://mcp.invalid" } }));
    mkdirSync(path.join(home, ".config", "mcp"), { recursive: true });
    await writeFile(path.join(home, ".config", "mcp", "mcp_servers.json"), JSON.stringify({
      folio: { url: "http://mcp.invalid", headers: { Authorization: `Bearer ${MCP_SECRET}` } },
    }));
    mkdirSync(path.join(home, ".config", "folio"), { recursive: true });
    await writeFile(path.join(home, ".config", "folio", "config.json"), JSON.stringify({
      baseUrl: "http://from-file.example/",
      token: "file-token",
    }));
    const seen = await captureUpload(home, cwd, { FOLIO_BASE_URL: "http://from-env.example/", FOLIO_TOKEN: SECRET, DESK_URL: "http://desk.example", DESK_TOKEN: "desk-token" });
    expect(seen.code).toBe(0);
    expect(seen.url).toBe("http://from-env.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(seen.authorization).toBe(`Bearer ${SECRET}`);
    expect(seen.out).not.toContain(SECRET);
    expect(seen.err).not.toContain(SECRET);
    expect(`${seen.out}${seen.err}${seen.authorization}`).not.toContain(MCP_SECRET);
  });

  it("uses DESK_* when FOLIO_* are empty and a partial env overrides only that field", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(home, ".config", "folio"), { recursive: true });
    await writeFile(path.join(home, ".config", "folio", "config.json"), JSON.stringify({
      baseUrl: "http://from-file.example",
      token: "file-token",
    }));
    const desk = await captureUpload(home, cwd, { FOLIO_BASE_URL: "  ", DESK_URL: "http://desk.example/", DESK_TOKEN: SECRET });
    expect(desk.url).toBe("http://desk.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(desk.authorization).toBe(`Bearer ${SECRET}`);
    const mixed = await captureUpload(home, cwd, { FOLIO_TOKEN: SECRET });
    expect(mixed.url).toBe("http://from-file.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(mixed.authorization).toBe(`Bearer ${SECRET}`);
    expect(mixed.out).not.toContain(SECRET);
  });

  it("fails closed when only mcp_servers.json has credentials", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "hi");
    mkdirSync(path.join(home, ".config", "mcp"), { recursive: true });
    await writeFile(path.join(home, ".config", "mcp", "mcp_servers.json"), JSON.stringify({ token: MCP_SECRET, baseUrl: "http://mcp.invalid" }));
    let called = false;
    const io = ioFor(home, cwd, {}, async () => {
      called = true;
      return new Response("no");
    });
    const code = await runCli(["upload", "tsk_1", path.join(cwd, "note.txt")], io.deps);
    const text = io.text();
    expect(code).not.toBe(0);
    expect(called).toBe(false);
    expect(text.err).toContain("FOLIO_TOKEN");
    expect(text.err).toContain("config.json");
    expect(text.err).not.toContain(MCP_SECRET);
    expect(text.out).not.toContain(MCP_SECRET);
  });

  it("rejects a bad config file and a non-http address without printing the token", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const configPath = path.join(home, "broken.json");
    await writeFile(configPath, `{"token":"${SECRET}"`);
    const broken = ioFor(home, cwd, { FOLIO_CONFIG_PATH: configPath, FOLIO_BASE_URL: "http://ok.example", FOLIO_TOKEN: SECRET });
    expect(await runCli(["upload", "tsk", path.join(cwd, "missing.txt")], broken.deps)).not.toBe(0);
    expect(broken.text().err).toContain("找不到文件");
    expect(broken.text().err).not.toContain("不是合法的 JSON");
    expect(broken.text().err).not.toContain(SECRET);
    const partial = ioFor(home, cwd, { FOLIO_CONFIG_PATH: configPath, FOLIO_BASE_URL: "http://ok.example" });
    expect(await runCli(["upload", "tsk", path.join(cwd, "missing.txt")], partial.deps)).not.toBe(0);
    expect(partial.text().err).toContain("不是合法的 JSON");
    expect(partial.text().err).not.toContain(SECRET);
    const ftp = ioFor(home, cwd, { FOLIO_BASE_URL: "ftp://files.example/folio", FOLIO_TOKEN: SECRET });
    expect(await runCli(["--help"], ftp.deps)).toBe(0);
    expect(ftp.text().out).toContain("folio attachment upload");
    expect(ftp.text().out).toContain("未注入 FOLIO_TOKEN");
    expect(ftp.text().out).not.toContain("不会改用个人配置");
    expect(ftp.text().out).not.toContain(SECRET);
    expect(await runCli(["upload", "tsk", path.join(cwd, "missing.txt")], ftp.deps)).not.toBe(0);
    expect(ftp.text().err).toContain("http://");
    expect(ftp.text().err).not.toContain(SECRET);
  });

  it("uses the personal config as a pair when a stage has no token", async () => {
    const home = await temp("folioctl-stage-fallback-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(home, ".config", "folio"), { recursive: true });
    const defaultConfig = path.join(home, ".config", "folio", "config.json");
    const customConfig = path.join(home, "custom.json");
    const file = JSON.stringify({ baseUrl: "http://from-file.example/", token: ADMIN_SECRET });
    await writeFile(defaultConfig, file);
    await writeFile(customConfig, file);
    const stage = {
      FOLIO_BASE_URL: "http://stage.example",
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      DESK_URL: "http://desk.example",
      DESK_TOKEN: SECRET,
      FOLIO_TOKEN: "   ",
    };
    for (const [label, extra, configPath] of [
      ["default", {}, defaultConfig],
      ["override", { FOLIO_CONFIG_PATH: customConfig }, customConfig],
    ] as const) {
      const seen = await captureUpload(home, cwd, { ...stage, ...extra });
      expect(seen.code, label).toBe(0);
      expect(seen.url, label).toBe("http://from-file.example/api/agent/v1/tasks/tsk_1/attachments");
      expect(seen.authorization, label).toBe(`Bearer ${ADMIN_SECRET}`);
      expect(JSON.parse(seen.out).attachment.id, label).toBe("att_fake");
      expect(seen.err, label).toContain("未注入 FOLIO_TOKEN");
      expect(seen.err, label).toContain(configPath);
      expect(seen.out, label).not.toContain(SECRET);
      expect(seen.out, label).not.toContain(ADMIN_SECRET);
      expect(seen.err, label).not.toContain(SECRET);
      expect(seen.err, label).not.toContain(ADMIN_SECRET);
    }
  });

  it("uses the personal config when an uninjected stage has only task and run ids", async () => {
    const home = await temp("folioctl-stage-ids-only-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const configPath = path.join(home, "config.json");
    await writeFile(configPath, JSON.stringify({ baseUrl: "http://from-file.example/", token: ADMIN_SECRET }));
    const seen = await captureUpload(home, cwd, {
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      FOLIO_CONFIG_PATH: configPath,
    });
    expect(seen.code).toBe(0);
    expect(seen.url).toBe("http://from-file.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(seen.authorization).toBe(`Bearer ${ADMIN_SECRET}`);
    expect(seen.err).toContain("未注入 FOLIO_TOKEN");
    expect(seen.err).toContain(configPath);
    expect(seen.out).not.toContain(ADMIN_SECRET);
    expect(seen.err).not.toContain(ADMIN_SECRET);
  });

  it("downloads the exact bytes when a stage falls back to the personal config", async () => {
    const home = await temp("folioctl-stage-dl-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const configPath = path.join(home, "custom.json");
    await writeFile(configPath, JSON.stringify({ baseUrl: "http://from-file.example/", token: ADMIN_SECRET }));
    const payload = Buffer.from([0, 255, 10, 13, 65, 0]);
    let method = "";
    let url = "";
    let authorization = "";
    const io = ioFor(home, cwd, {
      FOLIO_BASE_URL: "http://stage.example",
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      FOLIO_CONFIG_PATH: configPath,
      DESK_URL: "http://desk.example",
      DESK_TOKEN: SECRET,
    }, async (input, init) => {
      method = init.method ?? "";
      url = String(input);
      authorization = new Headers(init.headers).get("authorization") ?? "";
      return new Response(payload, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(payload.length),
        },
      });
    });
    const code = await runCli(["download", "tsk_stage", "att_1", "-o", "-"], io.deps);
    const text = io.text();
    expect(code).toBe(0);
    expect(method).toBe("GET");
    expect(url).toBe("http://from-file.example/api/agent/v1/tasks/tsk_stage/attachments/att_1");
    expect(authorization).toBe(`Bearer ${ADMIN_SECRET}`);
    expect(Buffer.compare(io.bytes(), payload)).toBe(0);
    expect(text.err).toContain("未注入 FOLIO_TOKEN");
    expect(text.err).toContain(configPath);
    expect(text.err).not.toContain(SECRET);
    expect(text.err).not.toContain(ADMIN_SECRET);
    expect(text.out).not.toContain(SECRET);
    expect(text.out).not.toContain(ADMIN_SECRET);
  });

  it("does not call the server when a stage has no token and no personal config", async () => {
    const home = await temp("folioctl-stage-missing-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "stage");
    let called = false;
    const io = ioFor(home, cwd, {
      FOLIO_BASE_URL: "http://stage.example",
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      DESK_URL: "http://desk.example",
      DESK_TOKEN: SECRET,
    }, async () => {
      called = true;
      return new Response("no");
    });
    const code = await runCli(["upload", "tsk_stage", path.join(cwd, "note.txt")], io.deps);
    const text = io.text();
    expect(code).not.toBe(0);
    expect(called).toBe(false);
    expect(text.err).toContain("FOLIO_TOKEN");
    expect(text.err).toContain("config.json");
    expect(text.err).toContain("完整凭证");
    expect(text.err).not.toContain(SECRET);
    expect(text.out).not.toContain(SECRET);
  });

  it("does not call the server when the stage fallback config is incomplete", async () => {
    const home = await temp("folioctl-stage-partial-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "stage");
    const configPath = path.join(home, "partial.json");
    const cases = [
      { label: "base", body: { token: ADMIN_SECRET } },
      { label: "token", body: { baseUrl: "http://from-file.example" } },
      { label: "ftp", body: { baseUrl: "ftp://files.example/folio", token: ADMIN_SECRET } },
    ];
    for (const item of cases) {
      await writeFile(configPath, JSON.stringify(item.body));
      let called = false;
      const io = ioFor(home, cwd, {
        FOLIO_BASE_URL: "http://stage.example",
        FOLIO_TASK_ID: "tsk_stage",
        FOLIO_STAGE_RUN_ID: "run_stage",
        FOLIO_CONFIG_PATH: configPath,
        DESK_URL: "http://desk.example",
        DESK_TOKEN: SECRET,
      }, async () => {
        called = true;
        return new Response("no");
      });
      const code = await runCli(["upload", "tsk_stage", path.join(cwd, "note.txt")], io.deps);
      const text = io.text();
      expect(code, item.label).not.toBe(0);
      expect(called, item.label).toBe(false);
      expect(text.err, item.label).not.toContain(ADMIN_SECRET);
      expect(text.err, item.label).not.toContain(SECRET);
      expect(text.out, item.label).not.toContain(ADMIN_SECRET);
      if (item.label === "ftp") {
        expect(text.err, item.label).toContain("http://");
      } else {
        expect(text.err, item.label).toContain("FOLIO_TOKEN");
        expect(text.err, item.label).toContain("完整凭证");
      }
    }
  });

  it("does not call the server when the stage fallback config is not an object", async () => {
    const home = await temp("folioctl-stage-bad-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "stage");
    const configPath = path.join(home, "broken.json");
    const cases = [
      { label: "json", body: `{"token":"${ADMIN_SECRET}"`, hint: "不是合法的 JSON" },
      { label: "array", body: JSON.stringify([ADMIN_SECRET]), hint: "JSON 对象" },
      { label: "string", body: JSON.stringify(ADMIN_SECRET), hint: "JSON 对象" },
    ];
    for (const item of cases) {
      await writeFile(configPath, item.body);
      let called = false;
      const io = ioFor(home, cwd, {
        FOLIO_BASE_URL: "http://stage.example",
        FOLIO_TASK_ID: "tsk_stage",
        FOLIO_STAGE_RUN_ID: "run_stage",
        FOLIO_CONFIG_PATH: configPath,
        DESK_TOKEN: SECRET,
      }, async () => {
        called = true;
        return new Response("no");
      });
      const code = await runCli(["upload", "tsk_stage", path.join(cwd, "note.txt")], io.deps);
      const text = io.text();
      expect(code, item.label).not.toBe(0);
      expect(called, item.label).toBe(false);
      expect(text.err, item.label).toContain(item.hint);
      expect(text.err, item.label).not.toContain(ADMIN_SECRET);
      expect(text.err, item.label).not.toContain(SECRET);
      expect(text.out, item.label).not.toContain(ADMIN_SECRET);
    }
  });

  it("uses only the injected stage token when the personal config also has one", async () => {
    const home = await temp("folioctl-stage-token-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(home, ".config", "folio"), { recursive: true });
    await writeFile(path.join(home, ".config", "folio", "config.json"), JSON.stringify({
      baseUrl: "http://from-file.example",
      token: ADMIN_SECRET,
    }));
    const seen = await captureUpload(home, cwd, {
      FOLIO_BASE_URL: "http://stage.example/",
      FOLIO_TOKEN: SECRET,
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      DESK_URL: "http://desk.example",
      DESK_TOKEN: "desk-token",
    });
    expect(seen.code).toBe(0);
    expect(seen.url).toBe("http://stage.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(seen.authorization).toBe(`Bearer ${SECRET}`);
    expect(seen.out).not.toContain(ADMIN_SECRET);
    expect(seen.err).not.toContain(ADMIN_SECRET);
    expect(seen.err).not.toContain("已改用");
    expect(`${seen.out}${seen.err}`).not.toContain("desk-token");
  });

  it("ignores a broken personal config when the stage token is injected", async () => {
    const home = await temp("folioctl-stage-injected-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const configPath = path.join(home, "broken.json");
    await writeFile(configPath, `{"token":"${ADMIN_SECRET}"`);
    const seen = await captureUpload(home, cwd, {
      FOLIO_BASE_URL: "http://stage.example/",
      FOLIO_TOKEN: SECRET,
      FOLIO_TASK_ID: "tsk_stage",
      FOLIO_STAGE_RUN_ID: "run_stage",
      FOLIO_CONFIG_PATH: configPath,
      DESK_URL: "http://desk.example",
      DESK_TOKEN: "desk-token",
    });
    expect(seen.code).toBe(0);
    expect(seen.url).toBe("http://stage.example/api/agent/v1/tasks/tsk_1/attachments");
    expect(seen.authorization).toBe(`Bearer ${SECRET}`);
    expect(seen.err).not.toContain("已改用");
    expect(seen.err).not.toContain("不是合法的 JSON");
    expect(seen.out).not.toContain(ADMIN_SECRET);
    expect(seen.err).not.toContain(ADMIN_SECRET);
    expect(`${seen.out}${seen.err}`).not.toContain("desk-token");
    expect(`${seen.out}${seen.err}`).not.toContain(SECRET);
  });

  it("does not borrow a personal address when the injected stage address is unusable", async () => {
    const home = await temp("folioctl-stage-nobase-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "stage");
    const configPath = path.join(home, "personal.json");
    await writeFile(configPath, `{"baseUrl":"http://from-file.example","token":"${ADMIN_SECRET}"`);
    const cases = [
      { label: "missing", FOLIO_BASE_URL: undefined, hint: "FOLIO_BASE_URL" },
      { label: "ftp", FOLIO_BASE_URL: "ftp://files.example/folio", hint: "http://" },
    ];
    for (const item of cases) {
      let called = false;
      const io = ioFor(home, cwd, {
        ...(item.FOLIO_BASE_URL ? { FOLIO_BASE_URL: item.FOLIO_BASE_URL } : {}),
        FOLIO_TOKEN: SECRET,
        FOLIO_TASK_ID: "tsk_stage",
        FOLIO_STAGE_RUN_ID: "run_stage",
        FOLIO_CONFIG_PATH: configPath,
        DESK_URL: "http://desk.example",
        DESK_TOKEN: "desk-token",
      }, async () => {
        called = true;
        return new Response("no");
      });
      const code = await runCli(["upload", "tsk_stage", path.join(cwd, "note.txt")], io.deps);
      const text = io.text();
      expect(code, item.label).not.toBe(0);
      expect(called, item.label).toBe(false);
      expect(text.err, item.label).toContain(item.hint);
      expect(text.err, item.label).not.toContain("from-file.example");
      expect(text.err, item.label).not.toContain("不是合法的 JSON");
      expect(text.err, item.label).not.toContain("已改用");
      expect(text.err, item.label).not.toContain(SECRET);
      expect(text.err, item.label).not.toContain(ADMIN_SECRET);
      expect(text.err, item.label).not.toContain("desk-token");
      expect(text.out, item.label).not.toContain(SECRET);
    }
  });

  it("strips a bearer token echoed by an error body", async () => {
    const home = await temp("folioctl-redact-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "hi");
    const io = ioFor(home, cwd, { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: SECRET }, async () => new Response(
      JSON.stringify({ error: { code: "agent_auth", message: `bearer ${SECRET} rejected` } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));
    const code = await runCli(["upload", "tsk", path.join(cwd, "note.txt")], io.deps);
    const text = io.text();
    expect(code).not.toBe(0);
    expect(text.err).toContain("401");
    expect(text.err).toContain("agent_auth");
    expect(text.err).not.toContain(SECRET);
    expect(text.out).not.toContain(SECRET);
  });

  it("does not print a success body that is not an attachment record", async () => {
    const home = await temp("folioctl-shape-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "note.txt"), "hi");
    const io = ioFor(home, cwd, { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: SECRET }, async () => new Response(
      `<html>${SECRET}</html>`,
      { status: 201, headers: { "content-type": "text/html" } },
    ));
    const code = await runCli(["upload", "tsk", path.join(cwd, "note.txt")], io.deps);
    const text = io.text();
    expect(code).not.toBe(0);
    expect(text.out).toBe("");
    expect(text.err).not.toContain(SECRET);
    expect(text.out).not.toContain(SECRET);
  });

  it("waits to drain stdout before finishing a streamed download", async () => {
    const home = await temp("folioctl-drain-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const body = Buffer.alloc(4096, 9);
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chunks: Buffer[] = [];
    const io = ioFor(home, cwd, { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: SECRET }, async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"a.bin\"" },
    }));
    io.deps.stdout = {
      write(chunk) {
        chunks.push(Buffer.from(chunk));
        return false;
      },
      once(event, listener) {
        if (event === "drain") void hold.then(() => listener());
      },
      off() {},
    };
    const pending = runCli(["download", "tsk", "att", "-o", "-"], io.deps);
    // The CLI waits on a real stdout drain, not a timer, so the clock cannot be faked.
    const raced = await Promise.race([
      pending.then((code) => ({ settled: true, code })),
      new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 40)),
    ]);
    expect(raced).toEqual({ settled: false });
    release();
    expect(await pending).toBe(0);
    expect(Buffer.concat(chunks).equals(body)).toBe(true);
    expect(Buffer.concat(chunks).toString("utf8")).not.toContain(SECRET);
  });

  it("refuses an empty file, a directory, and a missing path before any request", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    await writeFile(path.join(cwd, "empty.txt"), "");
    let called = false;
    const io = ioFor(home, cwd, { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: SECRET }, async () => {
      called = true;
      return new Response("no");
    });
    expect(await runCli(["upload", "tsk", path.join(cwd, "empty.txt")], io.deps)).not.toBe(0);
    expect(io.text().err).toContain("空");
    expect(await runCli(["upload", "tsk", cwd], io.deps)).not.toBe(0);
    expect(io.text().err).toContain("不是普通文件");
    expect(await runCli(["upload", "tsk", path.join(cwd, "nope.txt")], io.deps)).not.toBe(0);
    expect(io.text().err).toContain("找不到文件");
    expect(called).toBe(false);
    expect(io.text().err).not.toContain(SECRET);
  });

  it("keeps a traversed download name inside the working directory", async () => {
    const home = await temp("folioctl-home-");
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    const body = Buffer.from("safe-bytes");
    const io = ioFor(home, cwd, { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: SECRET }, async () => new Response(body, {
      status: 200,
      headers: {
        "content-disposition": "attachment; filename=\"../../secret.txt\"; filename*=UTF-8''..%2F..%2Fsecret.txt",
      },
    }));
    expect(await runCli(["download", "tsk_1", "att_1"], io.deps)).toBe(0);
    expect(await readFile(path.join(cwd, "secret.txt"))).toEqual(body);
    expect(await exists(path.join(home, "secret.txt"))).toBe(false);
    const listed = record(JSON.parse(io.text().out));
    expect(textField(listed, "path")).toBe(path.join(cwd, "secret.txt"));
    expect(numberField(listed, "sizeBytes")).toBe(body.length);
    expect(io.text().out).not.toContain(SECRET);
  });
});

describe("folioctl upload and download", () => {
  let desk: OpenedFolio & { root: string; passphrase: string };
  let taskId = "";
  let token = "";

  beforeAll(async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const project = await human(desk, auth, "/api/projects", { name: "附件" });
    const projectId = textField(record(await project.json()).project, "id");
    const task = await human(desk, auth, "/api/tasks", { projectId, title: "上传" });
    taskId = textField(record(await task.json()).task, "id");
    const minted = await human(desk, auth, "/api/tokens", {
      name: "管家",
    });
    token = textField(record(await minted.json()), "secret");
  });

  afterAll(async () => {
    if (!desk) return;
    await desk.close();
    await cleanup(desk.root);
  });

  it("uploads and downloads a text file under 8KB", async () => {
    const cwd = await temp("folioctl-text-");
    const text = Buffer.from(`folio-${"abc".repeat(1000)}`);
    expect(text.length).toBeLessThan(8 * 1024);
    const source = path.join(cwd, "note.txt");
    await writeFile(source, text);
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    expect(uploaded.err).not.toContain("Invalid JSON");
    expect(uploaded.err).not.toContain(token);
    const attachment = attachmentOf(uploaded.out);
    expect(attachment.filename).toBe("note.txt");
    expect(attachment.mimeType).toBe("text/plain");
    expect(attachment.sizeBytes).toBe(text.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    const outDir = await temp("folioctl-text-out-");
    const downloaded = await run(desk, outDir, token, ["download", taskId, attachment.id]);
    expect(downloaded.code).toBe(0);
    expect(Buffer.compare(await readFile(path.join(outDir, "note.txt")), text)).toBe(0);
    expect(downloaded.out).not.toContain(token);
  });

  it("uploads a 100KB png and downloads the same bytes", async () => {
    const cwd = await temp("folioctl-png-");
    const png = Buffer.alloc(100 * 1024);
    png.set(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    for (let index = 8; index < png.length; index += 1) png[index] = index % 251;
    const source = path.join(cwd, "my shot.png");
    await writeFile(source, png);
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    expect(uploaded.err).not.toContain("Invalid JSON");
    const attachment = attachmentOf(uploaded.out);
    expect(attachment.filename).toBe("my shot.png");
    expect(attachment.mimeType).toBe("image/png");
    expect(attachment.sizeBytes).toBe(png.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(png).digest("hex"));
    const outDir = await temp("folioctl-png-out-");
    const target = path.join(outDir, "back.png");
    const downloaded = await run(desk, outDir, token, ["download", taskId, attachment.id, "-o", target]);
    expect(downloaded.code).toBe(0);
    expect(Buffer.compare(await readFile(target), png)).toBe(0);
    const stdout = await run(desk, outDir, token, ["download", taskId, attachment.id, "-o", "-"]);
    expect(stdout.code).toBe(0);
    expect(Buffer.compare(stdout.bytes, png)).toBe(0);
  });

  it("honors --filename and --mime", async () => {
    const cwd = await temp("folioctl-meta-");
    const body = Buffer.from("not-really-html");
    const source = path.join(cwd, "plain.txt");
    await writeFile(source, body);
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source, "--filename", "page.html", "--mime", "text/html"]);
    expect(uploaded.code).toBe(0);
    const attachment = attachmentOf(uploaded.out);
    expect(attachment.filename).toBe("page.html");
    expect(attachment.mimeType).toBe("text/html");
  });

  it("reports the server size limit for a file over 25MiB", async () => {
    const cwd = await temp("folioctl-big-");
    const source = path.join(cwd, "big.bin");
    const handle = await open(source, "w");
    await handle.truncate(LIMIT + 1);
    await handle.close();
    const before = desk.store.collaboration.listAttachments(taskId).length;
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source]);
    expect(uploaded.code).not.toBe(0);
    expect(uploaded.err).toContain("413");
    expect(uploaded.err).toContain("too_large");
    expect(uploaded.err).toContain("25MB");
    expect(uploaded.err).not.toContain("Invalid JSON");
    expect(uploaded.err).not.toContain(token);
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(before);
  }, 60_000);

  it("refuses to clobber a download, then overwrites with --force or -o", async () => {
    const cwd = await temp("folioctl-clash-");
    const body = Buffer.from("fresh-text");
    const source = path.join(cwd, "clash.txt");
    await writeFile(source, body);
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source]);
    const attachment = attachmentOf(uploaded.out);
    const outDir = await temp("folioctl-clash-out-");
    const parked = path.join(outDir, "clash.txt");
    await writeFile(parked, "old");
    const refused = await run(desk, outDir, token, ["download", taskId, attachment.id]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("--force");
    expect(await readFile(parked, "utf8")).toBe("old");
    expect((await readdir(outDir)).filter((name) => name.endsWith(".part"))).toEqual([]);
    const forced = await run(desk, outDir, token, ["download", taskId, attachment.id, "--force"]);
    expect(forced.code).toBe(0);
    expect(await readFile(parked, "utf8")).toBe("fresh-text");
    await writeFile(path.join(outDir, "explicit.txt"), "stale");
    const replaced = await run(desk, outDir, token, ["download", taskId, attachment.id, "-o", "explicit.txt"]);
    expect(replaced.code).toBe(0);
    expect(await readFile(path.join(outDir, "explicit.txt"), "utf8")).toBe("fresh-text");
  });

  it("leaves no file when the attachment is missing, the backend changed, or the directory is missing", async () => {
    const cwd = await temp("folioctl-miss-");
    const missing = await run(desk, cwd, token, ["download", taskId, "att_missing", "-o", "gone.bin"]);
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("404");
    expect(missing.err).toContain("not_found");
    expect(missing.err).not.toContain("Invalid JSON");
    expect(await exists(path.join(cwd, "gone.bin"))).toBe(false);
    const source = path.join(cwd, "live.txt");
    await writeFile(source, "keep");
    const uploaded = await run(desk, cwd, token, ["upload", taskId, source]);
    const attachment = attachmentOf(uploaded.out);
    desk.store.db.prepare("UPDATE attachments SET storage_backend = 's3' WHERE id = ?").run(attachment.id);
    const gone = await run(desk, cwd, token, ["download", taskId, attachment.id, "-o", "switched.bin"]);
    expect(gone.code).not.toBe(0);
    expect(gone.err).toContain("410");
    expect(gone.err).toContain("storage_switched");
    expect(gone.err).not.toContain("Invalid JSON");
    expect(await exists(path.join(cwd, "switched.bin"))).toBe(false);
    expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
    const nested = await run(desk, cwd, token, ["download", taskId, attachment.id, "-o", path.join("missing-dir", "x.bin")]);
    expect(nested.code).not.toBe(0);
    expect(nested.err).toContain("目录不存在");
    expect(await exists(path.join(cwd, "missing-dir"))).toBe(false);
  });

  it("rejects an empty agent multipart file without storing it and still accepts one from a human", async () => {
    const beforeRows = desk.store.collaboration.listAttachments(taskId).length;
    const beforeFiles = await storedObjects(desk.root, taskId);
    const agent = await desk.app.request(emptyUpload(`http://localhost/api/agent/v1/tasks/${taskId}/attachments`, {
      authorization: `Bearer ${token}`,
    }));
    expect(agent.status).toBe(400);
    const agentBody = record(await agent.json());
    const agentError = record(agentBody.error);
    expect(textField(agentError, "code")).toBe("bad_file");
    expect(textField(agentError, "message")).toBe("The attachment is empty.");
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(beforeRows);
    expect(await storedObjects(desk.root, taskId)).toEqual(beforeFiles);

    const auth = await login(desk.app, desk.passphrase);
    const humanUpload = await desk.app.request(emptyUpload(`http://localhost/api/tasks/${taskId}/attachments`, {
      cookie: auth.cookie,
      origin: "http://localhost",
      "x-desk-csrf": auth.csrf,
    }));
    expect(humanUpload.status).toBe(201);
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(beforeRows + 1);
  });
});

describe("folioctl secret output and incomplete downloads", () => {
  it("does not print a token that only appears after JSON unescape", async () => {
    const token = "leak\"token";
    const cwd = await temp("folioctl-esc-");
    const source = path.join(cwd, "note.txt");
    await writeFile(source, "note");
    const body = `{"attachment":{"id":"att_esc","filename":"shot.png","sizeBytes":4,"sha256":"abcd","uploader":"${jsonUnicode(token)}"}}`;
    expect(body.includes(token)).toBe(false);
    expect(valueHas(JSON.parse(body) as unknown, token)).toBe(true);
    const server = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(201, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      });
    });
    try {
      const uploaded = await runProcess(cwd, tokenEnv(server.url, token), ["upload", "tsk", source]);
      expect(uploaded.code).not.toBe(0);
      expect(uploaded.stdout.toString("utf8")).toBe("");
      expect(reveals(uploaded.stdout.toString("utf8"), token)).toBe(false);
      expect(reveals(uploaded.stderr, token)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("redacts a JSON-escaped token in the download summary and keeps the file bytes", async () => {
    const token = "leak\"token";
    const cwd = await temp("folioctl-name-");
    const payload = Buffer.from("png-bytes-ok");
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(token)}`,
        "content-length": String(payload.length),
      });
      res.end(payload);
    });
    try {
      const downloaded = await runProcess(cwd, tokenEnv(server.url, token), ["download", "tsk", "att_name"]);
      expect(downloaded.code).toBe(0);
      const stdout = downloaded.stdout.toString("utf8");
      expect(reveals(stdout, token)).toBe(false);
      expect(reveals(downloaded.stderr, token)).toBe(false);
      const summary = JSON.parse(stdout) as { attachmentId: string; path: string; sizeBytes: number };
      expect(summary.attachmentId).toBe("att_name");
      expect(summary.sizeBytes).toBe(payload.length);
      expect(summary.path.includes(token)).toBe(false);
      expect(Buffer.compare(await readFile(path.join(cwd, token)), payload)).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("streams download -o - bytes unchanged when the file itself contains the token", async () => {
    const token = "raw-byte-token";
    const cwd = await temp("folioctl-raw-");
    const payload = Buffer.from(token);
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=\"plain.bin\"",
        "content-length": String(payload.length),
      });
      res.end(payload);
    });
    try {
      const downloaded = await runProcess(cwd, tokenEnv(server.url, token), ["download", "tsk", "att_raw", "-o", "-"]);
      expect(downloaded.code).toBe(0);
      expect(Buffer.compare(downloaded.stdout, payload)).toBe(0);
      expect(downloaded.stderr).not.toContain(token);
    } finally {
      await server.close();
    }
  });

  it("rejects a partial 206 download and leaves the existing file", async () => {
    const cwd = await temp("folioctl-206-");
    const target = path.join(cwd, "kept.bin");
    const original = Buffer.from("original-9");
    await writeFile(target, original);
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(206, {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-2/9",
        "content-length": "3",
      });
      res.end("abc");
    });
    try {
      const downloaded = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", target]);
      expect(downloaded.code).not.toBe(0);
      expect(downloaded.stderr).toContain("206");
      expect(downloaded.stderr).toContain("不完整");
      expect(downloaded.stderr).not.toContain("Invalid JSON");
      expect(downloaded.stderr).not.toContain(SECRET);
      expect(reveals(downloaded.stdout.toString("utf8"), SECRET)).toBe(false);
      expect(Buffer.compare(await readFile(target), original)).toBe(0);
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("keeps the existing file when the download connection drops", async () => {
    const cwd = await temp("folioctl-abort-");
    const target = path.join(cwd, "kept.bin");
    const original = Buffer.from("keep-this-file");
    await writeFile(target, original);
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": "100",
      });
      res.write("abcd");
      res.destroy();
    });
    try {
      const downloaded = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", target]);
      expect(downloaded.code).not.toBe(0);
      expect(downloaded.stderr).not.toContain("Invalid JSON");
      expect(downloaded.stderr).not.toContain(SECRET);
      expect(reveals(downloaded.stdout.toString("utf8"), SECRET)).toBe(false);
      expect(Buffer.compare(await readFile(target), original)).toBe(0);
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe("folioctl real process", () => {
  let desk: OpenedFolio & { root: string; passphrase: string };
  let taskId = "";
  let token = "";
  let base = "";
  let server: Server;

  beforeAll(async () => {
    desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const project = await human(desk, auth, "/api/projects", { name: "真实 CLI" });
    const projectId = textField(record(await project.json()).project, "id");
    const task = await human(desk, auth, "/api/tasks", { projectId, title: "管道" });
    taskId = textField(record(await task.json()).task, "id");
    const minted = await human(desk, auth, "/api/tokens", {
      name: "管道管家",
    });
    token = textField(record(await minted.json()), "secret");
    server = createServer(getRequestListener(desk.app.fetch));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    if (!desk) return;
    await desk.close();
    await cleanup(desk.root);
  });

  it("routes folio attachment to the explicitly configured server without a local site", async () => {
    const home = await temp("folio-entry-parity-");
    const cwd = path.join(home, "outside #1");
    mkdirSync(cwd);
    const unrelated = path.join(home, "not-a-directory");
    await writeFile(unrelated, "not a site or config directory");
    const bytes = Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(token)]);
    await writeFile(path.join(cwd, "-h"), bytes);
    const config = { ...tokenEnv(base, token), HOME: home, FOLIO_HOME: unrelated, DESK_DATA_DIR: unrelated, FOLIO_CONFIG_PATH: unrelated };
    const fallback = await uninjectedStageEnv(cwd, base, token, taskId);
    await writeFile(path.join(home, "mcp_servers.json"), JSON.stringify({ folio: { url: base, token } }));
    const help = await runProcess(cwd, { HOME: home, FOLIO_CONFIG_PATH: unrelated }, ["download", "--help"]);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout.toString()).toContain("folio attachment download");
    const uploaded = await runProcess(cwd, config, ["upload", "--filename", "--help", "--mime", "application/octet-stream", "--", taskId, "-h"]);
    expect(uploaded.code, uploaded.stderr).toBe(0);
    const attachment = attachmentOf(uploaded.stdout.toString());
    expect(attachment).toMatchObject({ filename: "--help", mimeType: "application/octet-stream", sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex") });
    const download = await runProcess(cwd, config, ["download", taskId, attachment.id, "--output", "-"]);
    expect(download.code, download.stderr).toBe(0);
    expect(download.stdout).toEqual(bytes);
    const denied = await runProcess(cwd, { ...config, FOLIO_TOKEN: SECRET }, ["download", taskId, attachment.id, "-o", "-"]);
    expect(denied.code).toBe(1);
    expect(denied.stdout).toEqual(Buffer.alloc(0));
    expect(denied.stderr).toContain("401");
    expect(denied.stderr).not.toContain(SECRET);
    const noConfig = await runProcess(cwd, { HOME: home }, ["download", taskId, attachment.id]);
    expect(noConfig.code).toBe(1);
    expect(noConfig.stderr).toContain("缺少 Folio 地址或令牌");
    for (const [label, credentials] of [
      ["legacy env", { DESK_URL: base, DESK_TOKEN: token }],
      ["mixed non-stage", { FOLIO_BASE_URL: base, FOLIO_CONFIG_PATH: fallback.FOLIO_CONFIG_PATH }],
      ["injected stage", { ...fallback, FOLIO_BASE_URL: base, FOLIO_TOKEN: token, FOLIO_CONFIG_PATH: unrelated }],
      ["uninjected stage", fallback],
    ] as const) {
      const transferred = await runProcess(cwd, { HOME: home, ...credentials }, ["download", taskId, attachment.id, "-o", "-"]);
      expect(transferred.code, `${label}: ${transferred.stderr}`).toBe(0);
      expect(transferred.stdout, label).toEqual(bytes);
    }
    const dataFlag = await runProcess(cwd, config, ["upload", taskId, "source", "--data-dir", unrelated]);
    expect(dataFlag.code).toBe(1);
    expect(dataFlag.stderr).toContain("不认识的参数：--data-dir");
    expect(await readdir(home)).toEqual(expect.arrayContaining(["outside #1", "not-a-directory"]));
    expect(await readdir(home)).not.toContain(".folio");
  }, 15_000);

  it("uploads and downloads a decodable png through the real cli and http server", async () => {
    const cwd = await temp("folioctl-live-png-");
    const png = pngImage(220, 160);
    expect(png.length).toBeGreaterThan(100 * 1024);
    expect(png.length).toBeLessThan(200 * 1024);
    const source = path.join(cwd, "shot.png");
    await writeFile(source, png);
    const decoded = decodedPng(png);
    const uploaded = await runProcess(cwd, tokenEnv(base, token), ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    expect(uploaded.stderr).not.toContain("Invalid JSON");
    expect(uploaded.stderr).not.toContain(token);
    const attachment = attachmentOf(uploaded.stdout.toString("utf8"));
    expect(attachment.mimeType).toBe("image/png");
    expect(attachment.sizeBytes).toBe(png.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(png).digest("hex"));
    const outDir = await temp("folioctl-live-png-out-");
    const target = path.join(outDir, "back.png");
    const downloaded = await runProcess(outDir, tokenEnv(base, token), ["download", taskId, attachment.id, "-o", target]);
    expect(downloaded.code).toBe(0);
    const saved = await readFile(target);
    expect(Buffer.compare(saved, png)).toBe(0);
    expect(createHash("sha256").update(saved).digest("hex")).toBe(attachment.sha256);
    expect(Buffer.compare(decodedPng(saved), decoded)).toBe(0);
    expect(downloaded.stdout.toString("utf8")).not.toContain(token);
  }, 15_000);

  it("uploads and downloads a text file under 8KB through the real cli and http server", async () => {
    const cwd = await temp("folioctl-live-text-");
    const text = Buffer.from(`folio-${"abc".repeat(1000)}`);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(8 * 1024);
    const source = path.join(cwd, "note.txt");
    await writeFile(source, text);
    const uploaded = await runProcess(cwd, tokenEnv(base, token), ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    expect(uploaded.stderr).not.toContain("Invalid JSON");
    expect(uploaded.stderr).not.toContain(token);
    const attachment = attachmentOf(uploaded.stdout.toString("utf8"));
    expect(attachment.filename).toBe("note.txt");
    expect(attachment.mimeType).toBe("text/plain");
    expect(attachment.sizeBytes).toBe(text.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    const outDir = await temp("folioctl-live-text-out-");
    const target = path.join(outDir, "back.txt");
    const downloaded = await runProcess(outDir, tokenEnv(base, token), ["download", taskId, attachment.id, "-o", target]);
    expect(downloaded.code).toBe(0);
    const saved = await readFile(target);
    expect(Buffer.compare(saved, text)).toBe(0);
    expect(createHash("sha256").update(saved).digest("hex")).toBe(attachment.sha256);
    expect(downloaded.stdout.toString("utf8")).not.toContain(token);
    expect(downloaded.stderr).not.toContain("Invalid JSON");
  }, 15_000);

  it("keeps every byte through folio attachment when stdout is a slow pipe", async () => {
    const cwd = await temp("folioctl-live-slow-");
    const payload = Buffer.alloc(2 * 1024 * 1024);
    for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
    const source = path.join(cwd, "slow.bin");
    await writeFile(source, payload);
    const uploaded = await runProcess(cwd, tokenEnv(base, token), ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    const attachment = attachmentOf(uploaded.stdout.toString("utf8"));
    const child = spawnCli(["download", taskId, attachment.id, "-o", "-"], cwd, tokenEnv(base, token));
    const stderr = collect(child.stderr!).then((buf) => buf.toString("utf8"));
    const stdout = readSlow(child.stdout!, 8);
    const [bytes, err, code] = await Promise.all([stdout, stderr, exitCode(child)]);
    expect(code).toBe(0);
    expect(Buffer.compare(bytes, payload)).toBe(0);
    expect(bytes.length).toBe(payload.length);
    expect(err).not.toContain(token);
    expect(err).not.toContain("Invalid JSON");
  }, 60_000);

  it("does not replace a file created after the download has started", async () => {
    const cwd = await temp("folioctl-live-race-");
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = Buffer.from("server-bytes");
    const held = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": "attachment; filename=\"held.txt\"",
        "content-length": String(body.length),
        connection: "close",
      });
      res.flushHeaders();
      void hold.then(() => res.end(body));
    });
    try {
      const child = spawnCli(["download", "tsk", "att_held"], cwd, tokenEnv(held.url, SECRET));
      const stderr = collect(child.stderr!).then((buf) => buf.toString("utf8"));
      const appeared = await waitForPart(cwd);
      expect(appeared).toBe(true);
      await writeFile(path.join(cwd, "held.txt"), "probe-bytes");
      release();
      const [err, code] = await Promise.all([stderr, exitCode(child)]);
      expect(code).not.toBe(0);
      expect(err).toContain("--force");
      expect(err).not.toContain(SECRET);
      expect(await readFile(path.join(cwd, "held.txt"), "utf8")).toBe("probe-bytes");
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      release();
      await held.close();
    }
  }, 15_000);

  it("lets only one of two concurrent default downloads publish the name", async () => {
    const cwd = await temp("folioctl-live-both-");
    const body = Buffer.from("concurrent-bytes-unique");
    const shared = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": "attachment; filename=\"same.txt\"",
        "content-length": String(body.length),
      });
      res.end(body);
    });
    try {
      const env = tokenEnv(shared.url, SECRET);
      const [left, right] = await Promise.all([
        runProcess(cwd, env, ["download", "tsk", "att_same"]),
        runProcess(cwd, env, ["download", "tsk", "att_same"]),
      ]);
      const codes = [left.code, right.code];
      expect(codes.filter((code) => code === 0)).toHaveLength(1);
      expect(codes.filter((code) => code !== 0)).toHaveLength(1);
      expect(Buffer.compare(await readFile(path.join(cwd, "same.txt")), body)).toBe(0);
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
      const loser = left.code === 0 ? right : left;
      expect(loser.stderr).toContain("--force");
      expect(`${left.stderr}${right.stderr}${left.stdout.toString("utf8")}${right.stdout.toString("utf8")}`).not.toContain(SECRET);
    } finally {
      await shared.close();
    }
  }, 15_000);

  it("accepts exactly 25MiB through folio attachment and reports too_large for one extra byte", async () => {
    const cwd = await temp("folioctl-live-limit-");
    const exact = path.join(cwd, "exact.bin");
    const over = path.join(cwd, "over.bin");
    const exactHandle = await open(exact, "w");
    await exactHandle.truncate(LIMIT);
    await exactHandle.close();
    const overHandle = await open(over, "w");
    await overHandle.truncate(LIMIT + 1);
    await overHandle.close();
    const before = desk.store.collaboration.listAttachments(taskId).length;
    const uploaded = await runProcess(cwd, tokenEnv(base, token), ["upload", taskId, exact]);
    expect(uploaded.code).toBe(0);
    const attachment = attachmentOf(uploaded.stdout.toString("utf8"));
    expect(attachment.sizeBytes).toBe(LIMIT);
    expect(attachment.sha256).toBe(createHash("sha256").update(Buffer.alloc(LIMIT)).digest("hex"));
    const rejected = await runProcess(cwd, tokenEnv(base, token), ["upload", taskId, over]);
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("413");
    expect(rejected.stderr).toContain("too_large");
    expect(rejected.stderr).toContain("25MB");
    expect(rejected.stderr).not.toContain("Invalid JSON");
    expect(rejected.stderr).not.toContain(token);
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(before + 1);
  }, 120_000);

  it("uploads a png and a short text file when the stage token is absent", async () => {
    const cwd = await temp("folioctl-live-fallback-");
    const env = await uninjectedStageEnv(cwd, base, token, taskId);
    const png = pngImage(220, 160);
    expect(png.length).toBeGreaterThan(100 * 1024);
    expect(png.length).toBeLessThan(200 * 1024);
    const source = path.join(cwd, "shot.png");
    await writeFile(source, png);
    const uploaded = await runProcess(cwd, env, ["upload", taskId, source]);
    expect(uploaded.code).toBe(0);
    expect(uploaded.stderr).toContain("未注入 FOLIO_TOKEN");
    expect(uploaded.stderr).toContain(String(env.FOLIO_CONFIG_PATH));
    expect(uploaded.stderr).not.toContain("Invalid JSON");
    expect(uploaded.stderr).not.toContain(token);
    expect(uploaded.stderr).not.toContain("desk-token-should-not-leak");
    const attachment = attachmentOf(uploaded.stdout.toString("utf8"));
    expect(attachment.mimeType).toBe("image/png");
    expect(attachment.sizeBytes).toBe(png.length);
    expect(attachment.sha256).toBe(createHash("sha256").update(png).digest("hex"));
    const outDir = await temp("folioctl-live-fallback-png-");
    const target = path.join(outDir, "back.png");
    const downloaded = await runProcess(outDir, env, ["download", taskId, attachment.id, "-o", target]);
    expect(downloaded.code).toBe(0);
    const saved = await readFile(target);
    expect(Buffer.compare(saved, png)).toBe(0);
    expect(createHash("sha256").update(saved).digest("hex")).toBe(attachment.sha256);
    expect(downloaded.stderr).toContain("未注入 FOLIO_TOKEN");
    expect(downloaded.stderr).not.toContain(token);
    expect(downloaded.stdout.toString("utf8")).not.toContain(token);

    const text = Buffer.from(`folio-${"abc".repeat(1000)}`);
    expect(text.length).toBeLessThan(8 * 1024);
    const note = path.join(cwd, "note.txt");
    await writeFile(note, text);
    const textUpload = await runProcess(cwd, env, ["upload", taskId, note]);
    expect(textUpload.code).toBe(0);
    expect(textUpload.stderr).not.toContain("Invalid JSON");
    expect(textUpload.stderr).not.toContain(token);
    const textAttachment = attachmentOf(textUpload.stdout.toString("utf8"));
    expect(textAttachment.filename).toBe("note.txt");
    expect(textAttachment.sizeBytes).toBe(text.length);
    expect(textAttachment.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    const textOut = await temp("folioctl-live-fallback-text-");
    const textTarget = path.join(textOut, "back.txt");
    const textDownload = await runProcess(textOut, env, ["download", taskId, textAttachment.id, "-o", textTarget]);
    expect(textDownload.code).toBe(0);
    const textSaved = await readFile(textTarget);
    expect(Buffer.compare(textSaved, text)).toBe(0);
    expect(createHash("sha256").update(textSaved).digest("hex")).toBe(textAttachment.sha256);
    expect(textDownload.stderr).not.toContain(token);
    expect(textDownload.stderr).not.toContain("Invalid JSON");
  }, 25_000);

  it("reports too_large instead of Invalid JSON when a stage falls back and the file exceeds 25MiB", async () => {
    const cwd = await temp("folioctl-live-fallback-limit-");
    const env = await uninjectedStageEnv(cwd, base, token, taskId);
    const over = path.join(cwd, "over.bin");
    const handle = await open(over, "w");
    await handle.truncate(LIMIT + 1);
    await handle.close();
    const before = desk.store.collaboration.listAttachments(taskId).length;
    const rejected = await runProcess(cwd, env, ["upload", taskId, over]);
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("未注入 FOLIO_TOKEN");
    expect(rejected.stderr).toContain("413");
    expect(rejected.stderr).toContain("too_large");
    expect(rejected.stderr).toContain("25MB");
    expect(rejected.stderr).not.toContain("Invalid JSON");
    expect(rejected.stderr).not.toContain(token);
    expect(rejected.stderr).not.toContain("desk-token-should-not-leak");
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(before);
  }, 120_000);
});

describe("folioctl review regressions", () => {
  it("redacts tokens that local diagnostics would otherwise print", async () => {
    const cwd = await temp("folioctl-local-redact-");
    const token = "path-token-should-not-leak";
    const missing = path.join(cwd, token, "gone.txt");
    const missed = await runProcess(cwd, tokenEnv("http://127.0.0.1:9", token), ["upload", "tsk", missing]);
    expect(missed.code).not.toBe(0);
    expect(missed.stderr).toContain("找不到文件");
    expect(reveals(missed.stderr, token)).toBe(false);
    expect(reveals(missed.stdout.toString("utf8"), token)).toBe(false);

    mkdirSync(path.join(cwd, token));
    const directory = await runProcess(cwd, tokenEnv("http://127.0.0.1:9", token), ["upload", "tsk", path.join(cwd, token)]);
    expect(directory.code).not.toBe(0);
    expect(directory.stderr).toContain("不是普通文件");
    expect(reveals(directory.stderr, token)).toBe(false);

    const thrown = await runProcess(cwd, tokenEnv("http://127.0.0.1:9", token), ["upload", "tsk", missing, `--${token}`]);
    expect(thrown.code).not.toBe(0);
    expect(thrown.stderr).toContain("不认识的参数");
    expect(reveals(thrown.stderr, token)).toBe(false);
    expect(reveals(thrown.stdout.toString("utf8"), token)).toBe(false);

    const configPath = path.join(cwd, "config.json");
    await writeFile(configPath, JSON.stringify({ baseUrl: "http://127.0.0.1:9", token: ADMIN_SECRET }));
    const fromFile = await runProcess(cwd, { FOLIO_CONFIG_PATH: configPath }, ["upload", "tsk", path.join(cwd, ADMIN_SECRET, "gone.txt")]);
    expect(fromFile.code).not.toBe(0);
    expect(fromFile.stderr).toContain("找不到文件");
    expect(reveals(fromFile.stderr, ADMIN_SECRET)).toBe(false);
    expect(reveals(fromFile.stdout.toString("utf8"), ADMIN_SECRET)).toBe(false);
  }, 20_000);

  it("keeps a private download at 0600 under umask 022 while writing and after publish", async () => {
    const cwd = await temp("folioctl-mode-");
    const target = path.join(cwd, "private.bin");
    const original = Buffer.from("private-bytes");
    const created = await open(target, "wx", 0o600);
    await created.chmod(0o600);
    await created.writeFile(original);
    await created.close();
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    const body = Buffer.from("downloaded-secret");
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=\"private.bin\"",
        "content-length": String(body.length),
        connection: "close",
      });
      res.flushHeaders();
      void hold.then(() => res.end(body));
    });
    try {
      const child = spawnCli(["download", "tsk", "att_mode", "-o", target], cwd, tokenEnv(server.url, SECRET), 0o022);
      const stderr = collect(child.stderr!).then((buf) => buf.toString("utf8"));
      expect(await waitForPart(cwd)).toBe(true);
      const part = (await readdir(cwd)).find((name) => name.startsWith(".folioctl-") && name.endsWith(".part"));
      expect(part).toBeTruthy();
      expect((await stat(path.join(cwd, part ?? ""))).mode & 0o777).toBe(0o600);
      release();
      const [err, code] = await Promise.all([stderr, exitCode(child)]);
      expect(code).toBe(0);
      expect(err).not.toContain(SECRET);
      expect((await stat(target)).mode & 0o777).toBe(0o600);
      expect(Buffer.compare(await readFile(target), body)).toBe(0);
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
    } finally {
      release();
      await server.close();
    }
  }, 15_000);

  it("does not treat an attachment-shaped HTTP 200 as a created upload", async () => {
    const cwd = await temp("folioctl-200-");
    const source = path.join(cwd, "note.txt");
    await writeFile(source, "hi");
    const token = "status-token-should-not-leak";
    const payload = JSON.stringify({ attachment: { id: "att_fake", filename: "note.txt", sizeBytes: 2, sha256: "abc" } });
    const server = await listen((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
    });
    try {
      const uploaded = await runProcess(cwd, tokenEnv(server.url, token), ["upload", "tsk", source]);
      expect(uploaded.code).not.toBe(0);
      expect(uploaded.stdout.toString("utf8")).toBe("");
      expect(uploaded.stderr).toContain("200");
      expect(reveals(uploaded.stderr, token)).toBe(false);
      expect(reveals(uploaded.stdout.toString("utf8"), token)).toBe(false);
    } finally {
      await server.close();
    }
  }, 15_000);

  it("joins an api path under a base subpath and keeps the query", async () => {
    const cwd = await temp("folioctl-base-");
    const source = path.join(cwd, "note.txt");
    await writeFile(source, "hi");
    const seen: string[] = [];
    const server = await listen((req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET") {
        seen.push(url);
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": "attachment; filename=\"note.txt\"",
          "content-length": "2",
        });
        res.end("hi");
        return;
      }
      req.resume();
      req.on("end", () => {
        seen.push(url);
        const payload = JSON.stringify({ attachment: { id: "att_1", filename: "note.txt", sizeBytes: 2, sha256: "abc" } });
        res.writeHead(201, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
    });
    try {
      const queried = await runProcess(cwd, tokenEnv(`${server.url}/folio?x=1`, SECRET), ["upload", "tsk_1", source]);
      expect(seen.at(-1)).toBe("/folio/api/agent/v1/tasks/tsk_1/attachments?x=1");
      expect(queried.code).toBe(0);
      const prefixed = await runProcess(cwd, tokenEnv(`${server.url}/folio`, SECRET), ["upload", "tsk_1", source]);
      expect(seen.at(-1)).toBe("/folio/api/agent/v1/tasks/tsk_1/attachments");
      expect(prefixed.code).toBe(0);
      const downloaded = await runProcess(cwd, tokenEnv(`${server.url}/folio?x=1`, SECRET), ["download", "tsk_1", "att_1", "-o", "out.txt"]);
      expect(seen.at(-1)).toBe("/folio/api/agent/v1/tasks/tsk_1/attachments/att_1?x=1");
      expect(downloaded.code).toBe(0);
      expect(await readFile(path.join(cwd, "out.txt"), "utf8")).toBe("hi");
      expect(`${queried.stderr}${prefixed.stderr}${downloaded.stderr}`).not.toContain(SECRET);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("uploads through the real entry when env is complete and the fallback file is not JSON", async () => {
    const cwd = await temp("folioctl-env-complete-");
    const source = path.join(cwd, "note.txt");
    await writeFile(source, "hello");
    const configPath = path.join(cwd, "broken.json");
    await writeFile(configPath, `{"token":"${SECRET}"`);
    let hits = 0;
    const server = await listen((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      hits += 1;
      req.resume();
      req.on("end", () => {
        const payload = JSON.stringify({ attachment: { id: "att_env", filename: "note.txt", sizeBytes: 5, sha256: "abc" } });
        res.writeHead(201, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
    });
    try {
      const uploaded = await runProcess(cwd, {
        FOLIO_BASE_URL: server.url,
        FOLIO_TOKEN: SECRET,
        FOLIO_CONFIG_PATH: configPath,
      }, ["upload", "tsk", source]);
      expect(hits).toBe(1);
      expect(uploaded.code).toBe(0);
      expect(uploaded.stderr).not.toContain("不是合法的 JSON");
      expect(uploaded.stderr).not.toContain("Invalid JSON");
      expect(uploaded.stderr).not.toContain(SECRET);
      expect(uploaded.stdout.toString("utf8")).toContain("att_env");
    } finally {
      await server.close();
    }
  }, 15_000);

  it("reports a broken config file when an env credential is missing", async () => {
    const cwd = await temp("folioctl-env-partial-");
    const configPath = path.join(cwd, "broken.json");
    await writeFile(configPath, "{");
    const uploaded = await runProcess(cwd, {
      FOLIO_BASE_URL: "http://127.0.0.1:9",
      FOLIO_CONFIG_PATH: configPath,
    }, ["upload", "tsk", path.join(cwd, "missing.txt")]);
    expect(uploaded.code).not.toBe(0);
    expect(uploaded.stderr).toContain("不是合法的 JSON");
    expect(uploaded.stderr).not.toContain("Invalid JSON");
  }, 15_000);

  it("rejects HTTP 200 partial Content-Range and keeps the existing file", async () => {
    const cwd = await temp("folioctl-range-");
    const target = path.join(cwd, "kept.bin");
    const original = Buffer.from("original-bytes-15");
    await writeFile(target, original);
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-2/15",
        "content-length": "3",
      });
      res.end("abc");
    });
    try {
      const downloaded = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", target]);
      expect(downloaded.code).not.toBe(0);
      expect(downloaded.stderr).toContain("200");
      expect(downloaded.stderr).toContain("不完整");
      expect(downloaded.stderr).not.toContain("Invalid JSON");
      expect(downloaded.stderr).not.toContain(SECRET);
      expect(Buffer.compare(await readFile(target), original)).toBe(0);
      expect((await readdir(cwd)).filter((name) => name.endsWith(".part"))).toEqual([]);
      const streamed = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", "-"]);
      expect(streamed.code).not.toBe(0);
      expect(streamed.stdout).toEqual(Buffer.alloc(0));
      expect(streamed.stderr).toContain("不完整");
      expect(streamed.stderr).not.toContain(SECRET);
    } finally {
      await server.close();
    }
  }, 15_000);

  it("rejects a complete Content-Range that disagrees with the body and keeps the existing file", async () => {
    const cwd = await temp("folioctl-range-mismatch-");
    const target = path.join(cwd, "kept.bin");
    const original = Buffer.from("original-bytes-15");
    await writeFile(target, original);
    let mode: "header" | "short" | "truncated" | "match" = "header";
    const server = await listen((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === "header") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-14/15",
          "content-length": "3",
        });
        res.end("abc");
        return;
      }
      if (mode === "short") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-14/15",
        });
        res.write("abc");
        res.end();
        return;
      }
      if (mode === "truncated") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-14/15",
          "content-length": "15",
        });
        res.write("abc");
        res.destroy();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-2/3",
        "content-length": "3",
      });
      res.end("abc");
    });
    try {
      for (const current of ["header", "short", "truncated"] as const) {
        mode = current;
        const downloaded = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", target]);
        expect(downloaded.code, current).not.toBe(0);
        expect(downloaded.stderr, current).not.toContain("Invalid JSON");
        expect(downloaded.stderr, current).not.toContain(SECRET);
        expect(downloaded.stdout, current).toEqual(Buffer.alloc(0));
        expect(Buffer.compare(await readFile(target), original), current).toBe(0);
        expect((await readdir(cwd)).filter((name) => name.endsWith(".part")), current).toEqual([]);
        const streamed = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", "-"]);
        expect(streamed.code, current).not.toBe(0);
        expect(streamed.stdout, current).toEqual(Buffer.alloc(0));
        expect(streamed.stderr, current).not.toContain(SECRET);
        expect(streamed.stderr, current).not.toContain("Invalid JSON");
        if (current !== "truncated") {
          expect(downloaded.stderr, current).toContain("200");
          expect(downloaded.stderr, current).toContain("不完整");
          expect(streamed.stderr, current).toContain("不完整");
        }
      }
      mode = "match";
      const replaced = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", target]);
      expect(replaced.code).toBe(0);
      expect(Buffer.compare(await readFile(target), Buffer.from("abc"))).toBe(0);
      const streamed = await runProcess(cwd, tokenEnv(server.url, SECRET), ["download", "tsk", "att", "-o", "-"]);
      expect(streamed.code).toBe(0);
      expect(Buffer.compare(streamed.stdout, Buffer.from("abc"))).toBe(0);
      expect(streamed.stderr).not.toContain(SECRET);
    } finally {
      await server.close();
    }
  }, 25_000);

  it("runs help and upload from a PATH symlink through a directory alias", async () => {
    const outside = await temp("folioctl-path-");
    const bin = path.join(outside, "bin");
    mkdirSync(bin);
    const alias = path.join(tmpdir(), `folioctl-repo-alias-${process.pid}-${Date.now()}`);
    await symlink(path.resolve("."), alias);
    const logicalScript = path.join(alias, "cli", "folio");
    expect(await realpath(logicalScript)).not.toBe(logicalScript);
    await symlink(path.join(alias, "cli", "folio"), path.join(bin, "folio"));
    try {
      const help = await runOnPath(bin, outside, {}, ["attachment", "--help"]);
      expect(help.code).toBe(0);
      expect(help.stdout.toString("utf8")).toContain("folio attachment upload");
      expect(help.stdout.toString("utf8")).toContain("FOLIO_BASE_URL");
      expect(help.stdout.toString("utf8")).toContain("未注入 FOLIO_TOKEN");
      expect(help.stdout.toString("utf8")).not.toContain("不会改用个人配置");

      const source = path.join(outside, "shot.txt");
      await writeFile(source, "via-alias");
      let hits = 0;
      const server = await listen((req, res) => {
        if (req.method !== "POST") {
          res.writeHead(404);
          res.end();
          return;
        }
        hits += 1;
        req.resume();
        req.on("end", () => {
          const payload = JSON.stringify({ attachment: { id: "att_alias", filename: "shot.txt", sizeBytes: 9, sha256: "abc" } });
          res.writeHead(201, {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          });
          res.end(payload);
        });
      });
      try {
        const uploaded = await runOnPath(bin, outside, tokenEnv(server.url, SECRET), ["attachment", "upload", "tsk", source]);
        expect(hits).toBe(1);
        expect(uploaded.code).toBe(0);
        expect(uploaded.stdout.toString("utf8")).toContain("att_alias");
        expect(uploaded.stderr).not.toContain(SECRET);
        expect(uploaded.stderr).not.toContain("Invalid JSON");
      } finally {
        await server.close();
      }
    } finally {
      await rm(alias, { force: true });
    }
  }, 15_000);
});

async function captureUpload(home: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; url: string; authorization: string; out: string; err: string }> {
  await writeFile(path.join(cwd, "note.txt"), "hi");
  let url = "";
  let authorization = "";
  const io = ioFor(home, cwd, env, async (input, init) => {
    url = input;
    authorization = new Headers(init.headers).get("authorization") ?? "";
    return new Response(JSON.stringify({
      attachment: { id: "att_fake", filename: "note.txt", sizeBytes: 2, sha256: "abc" },
    }), { status: 201, headers: { "content-type": "application/json" } });
  });
  const code = await runCli(["upload", "tsk_1", path.join(cwd, "note.txt")], io.deps);
  const text = io.text();
  return { code, url, authorization, out: text.out, err: text.err };
}

function ioFor(
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  fetchImpl?: CliDeps["fetchImpl"],
): { deps: CliDeps; bytes: () => Buffer; text: () => { out: string; err: string } } {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const deps: CliDeps = {
    env,
    cwd,
    homedir: home,
    stdout: { write(chunk) { out.push(Buffer.from(chunk)); } },
    stderr: { write(chunk) { err.push(Buffer.from(chunk)); } },
    ...(fetchImpl ? { fetchImpl } : {}),
  };
  return {
    deps,
    bytes: () => Buffer.concat(out),
    text: () => ({ out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") }),
  };
}

async function run(
  desk: OpenedFolio,
  cwd: string,
  token: string,
  argv: string[],
): Promise<{ code: number; out: string; err: string; bytes: Buffer }> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const code = await runCli(argv, {
    env: { FOLIO_BASE_URL: "http://127.0.0.1", FOLIO_TOKEN: token },
    cwd,
    homedir: cwd,
    stdout: { write(chunk) { out.push(Buffer.from(chunk)); } },
    stderr: { write(chunk) { err.push(Buffer.from(chunk)); } },
    fetchImpl: (input, init) => Promise.resolve(desk.app.request(input, init)),
  });
  const bytes = Buffer.concat(out);
  return { code, out: bytes.toString("utf8"), err: Buffer.concat(err).toString("utf8"), bytes };
}

async function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathname: string, body: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
}

async function temp(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要对象。");
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = item;
  return out;
}

function textField(value: unknown, key: string): string {
  const item = record(value)[key];
  if (typeof item !== "string" || !item) throw new Error(`${key} 不是文字。`);
  return item;
}

function numberField(value: unknown, key: string): number {
  const item = record(value)[key];
  if (typeof item !== "number") throw new Error(`${key} 不是数字。`);
  return item;
}

function attachmentOf(stdout: string): { id: string; filename: string; mimeType: string; sizeBytes: number; sha256: string } {
  const attachment = record(record(JSON.parse(stdout)).attachment);
  return {
    id: textField(attachment, "id"),
    filename: textField(attachment, "filename"),
    mimeType: textField(attachment, "mimeType"),
    sizeBytes: numberField(attachment, "sizeBytes"),
    sha256: textField(attachment, "sha256"),
  };
}

function emptyUpload(url: string, headersInit: Record<string, string>): Request {
  const boundary = "folioempty";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="empty.txt"\r\nContent-Type: text/plain\r\n\r\n\r\n--${boundary}--\r\n`;
  const headers = new Headers(headersInit);
  headers.set("content-type", `multipart/form-data; boundary=${boundary}`);
  return new Request(url, { method: "POST", headers, body });
}

async function storedObjects(root: string, taskId: string): Promise<string[]> {
  try {
    return (await readdir(path.join(root, "desk", "attachments", taskId))).filter((name) => !name.endsWith(".part")).sort();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

function tokenEnv(baseUrl: string, token: string): NodeJS.ProcessEnv {
  return { FOLIO_BASE_URL: baseUrl, FOLIO_TOKEN: token, FOLIO_CONFIG_PATH: path.join(tmpdir(), "folioctl-missing-config.json") };
}

async function uninjectedStageEnv(dir: string, realBase: string, realToken: string, task: string): Promise<NodeJS.ProcessEnv> {
  const configPath = path.join(dir, "folio-config.json");
  await writeFile(configPath, `${JSON.stringify({ baseUrl: `${realBase}/`, token: realToken })}\n`);
  return {
    FOLIO_BASE_URL: "http://127.0.0.1:9/stage-decoy",
    FOLIO_TASK_ID: task,
    FOLIO_STAGE_RUN_ID: "run_uninjected",
    FOLIO_CONFIG_PATH: configPath,
    DESK_URL: "http://desk.invalid/folio",
    DESK_TOKEN: "desk-token-should-not-leak",
  };
}

function spawnCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, umask?: number): ChildProcess {
  const argv = ["attachment", ...args];
  const command = umask === undefined
    ? [FOLIO, ...argv]
    : ["-c", `umask ${(umask & 0o777).toString(8).padStart(3, "0")} && exec bash "$0" "$@"`, FOLIO, ...argv];
  const child = spawn("bash", command, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      LANG: process.env.LANG ?? "C.UTF-8",
      TMPDIR: process.env.TMPDIR ?? "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!child.stdout || !child.stderr) throw new Error("CLI 没有标准输出。");
  return child;
}

function runProcess(cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  const child = spawnCli(args, cwd, env);
  const stdout = collect(child.stdout!);
  const stderr = collect(child.stderr!);
  return Promise.all([stdout, stderr, exitCode(child)]).then(([out, err, code]) => ({
    code,
    stdout: out,
    stderr: err.toString("utf8"),
  }));
}

function runOnPath(bin: string, cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  const child = spawn("folio", args, {
    cwd,
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: cwd,
      LANG: process.env.LANG ?? "C.UTF-8",
      TMPDIR: process.env.TMPDIR ?? "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!child.stdout || !child.stderr) throw new Error("CLI 没有标准输出。");
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  return Promise.all([stdout, stderr, exitCode(child)]).then(([out, err, code]) => ({
    code,
    stdout: out,
    stderr: err.toString("utf8"),
  }));
}

function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function readSlow(stream: NodeJS.ReadableStream, delayMs: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer | string));
    stream.pause();
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    stream.resume();
  }
  return Buffer.concat(chunks);
}

async function waitForPart(dir: string): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const names = await readdir(dir);
    if (names.some((name) => name.startsWith(".folioctl-") && name.endsWith(".part"))) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done, reject) => {
          server.close((error) => (error ? reject(error) : done()));
        }),
      });
    });
  });
}

function pngImage(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width * 3; x += 1) raw[row + 1 + x] = (x * 13 + y * 17 + ((x * y) % 251)) & 255;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  name.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0, 8 + data.length);
  return out;
}

function decodedPng(buf: Buffer): Buffer {
  if (!buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new Error("不是 PNG。");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const expected = crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
    if (buf.readUInt32BE(offset + 8 + length) !== expected) throw new Error(`PNG ${type} 校验失败。`);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 2) throw new Error("PNG 不是 8 位 RGB。");
    }
    if (type === "IDAT") idat.push(Buffer.from(data));
    offset += 12 + length;
    if (type === "IEND") break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (width * 3 + 1)) throw new Error("PNG 扫描线长度不对。");
  return raw;
}

function jsonUnicode(value: string): string {
  return Array.from(value).map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
}

function reveals(text: string, token: string): boolean {
  if (text.includes(token)) return true;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    try {
      if (valueHas(JSON.parse(trimmed) as unknown, token)) return true;
    } catch {
      // 这一行不是 JSON。
    }
  }
  return false;
}

function valueHas(value: unknown, token: string): boolean {
  if (typeof value === "string") return value.includes(token);
  if (Array.isArray(value)) return value.some((item) => valueHas(item, token));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, item]) => key.includes(token) || valueHas(item, token));
  }
  return false;
}
