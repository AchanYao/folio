/// <reference lib="es2024.promise" />
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { lockSite } from "../server/site-instance.js";

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "server/main.ts");
const wrapper = path.join(root, "cli/folio");
let base: string;
let cwd: string;
let data: string;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  // npm run check tests before its final build; do not rely on a stale dist/.
  await exec("npm", ["run", "build"], { cwd: root, timeout: 15_000 });
}, 20_000);

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-test-")));
  cwd = path.join(base, "outside");
  data = path.join(base, ".folio", "data");
  mkdirSync(cwd);
  env = { PATH: process.env.PATH, HOME: base };
});

afterEach(async () => {
  if (existsSync(wrapper)) await cli("stop");
  rmSync(base, { force: true, recursive: true });
});

async function command(file: string, args: string[], extra = {}) {
  try {
    return { code: 0, ...await exec(file, args, { cwd, env: { ...env, ...extra }, timeout: 20_000 }) };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

const cli = (...args: string[]) => command(wrapper, args);

async function listen() {
  const server = createServer((_req, res) => res.end("other service"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return { port: addr.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function freePort() {
  const socket = await listen();
  await socket.close();
  return socket.port;
}

test("the installed wrapper starts and stops from PATH when the release directory contains #", async () => {
  const release = path.join(base, "Folio #1", "release.test");
  mkdirSync(release, { recursive: true });
  for (const item of ["cli", "server", "shared", "package.json", "tsconfig.json"]) {
    cpSync(path.join(root, item), path.join(release, item), { recursive: true });
  }
  for (const item of ["node_modules", "dist"]) symlinkSync(path.join(root, item), path.join(release, item));
  const bin = path.join(base, "bin");
  const current = path.join(base, "Folio #1", "app");
  mkdirSync(bin);
  symlinkSync(release, current);
  symlinkSync(path.join(current, "cli/folio"), path.join(bin, "folio"));
  env.PATH = `${bin}:${env.PATH}`;
  const help = await command("folio", ["--help"]);
  expect(help.code, help.stderr).toBe(0);
  const port = await freePort();
  const start = await command("folio", ["start", "--port", String(port)]);
  expect(start.code, start.stderr).toBe(0);
  const url = `http://127.0.0.1:${port}/health`;
  expect(await (await fetch(url)).json()).toMatchObject({ ok: true, demo: false });
  expect((await command("folio", ["status"])).code).toBe(0);
  expect((await command("folio", ["stop"])).code).toBe(0);
  await expect(fetch(url)).rejects.toThrow();
}, 25_000);

test("the Windows launcher dispatches folio and rejects the retired command", async () => {
  const install = path.join(base, "Folio #1");
  const name = "release.0123456789abcdef0123456789abcdef";
  const release = path.join(install, "releases", name);
  mkdirSync(path.dirname(release), { recursive: true });
  symlinkSync(root, release);
  writeFileSync(path.join(install, "current"), name);
  const launcher = path.join(base, "folio-launch.mjs");
  const template = readFileSync(path.join(root, "cli/windows-launch.mjs"), "utf8");
  writeFileSync(launcher, template.replace("__FOLIO_INSTALL_DIR_BASE64__", Buffer.from(install).toString("base64")));
  const unified = await command(process.execPath, [launcher, "folio", "attachment", "upload", "--help"]);
  expect(unified.code, unified.stderr).toBe(0);
  expect(unified.stdout).toContain("folio attachment upload");
  const legacy = await command(process.execPath, [launcher, "folioctl", "--help"]);
  expect(legacy.code).toBe(1);
  expect(legacy.stdout).toBe("");
  const help = await cli("--help");
  expect(help.stdout).not.toContain("folioctl");
}, 15_000);

test("the npm package exposes only folio and ships no independent attachment launcher", async () => {
  const pack = await exec("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root });
  const [artifact] = JSON.parse(pack.stdout) as [{ files: Array<{ path: string }> }];
  const files = artifact.files.map((file) => file.path);
  expect(files).toContain("cli/folio");
  expect(files).not.toContain("cli/folioctl");
  expect(files).not.toContain("cli/folioctl.mjs");
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  expect(manifest.bin).toEqual({ folio: "./cli/folio" });
  expect(lock.packages[""].bin).toEqual({ folio: "cli/folio" });
  expect(manifest.scripts).not.toHaveProperty("folioctl");
}, 15_000);

test("starts from an empty working directory, reports health, and keeps login data across restart", async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  Object.assign(env, { DESK_PORT: "bad", DESK_BIND: "0.0.0.0", DESK_DEV: "1" });
  const attachmentConfig = path.join(base, "invalid-attachment-config.json");
  writeFileSync(attachmentConfig, "not JSON");
  Object.assign(env, { FOLIO_CONFIG_PATH: attachmentConfig, FOLIO_BASE_URL: "not a URL", DESK_URL: "http://127.0.0.1:1" });
  const first = await cli("start", "--port", String(port), "--host", "127.0.0.1");
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain(url);
  const secretFile = path.join(data, "owner-passphrase.txt");
  expect(first.stdout).toContain("站点口令：未设置");
  expect(first.stdout).not.toContain(secretFile);
  expect(existsSync(secretFile)).toBe(false);
  expect(readFileSync(path.join(data, "folio-server.log"), "utf8")).not.toContain("安全警告");
  expect(await (await fetch(`${url}/api/auth/me`)).json()).toMatchObject({ authRequired: false });
  expect(existsSync(path.join(cwd, "data"))).toBe(false);
  expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ ok: true, demo: false });
  const home = await fetch(url);
  expect(home.status).toBe(200);
  const bundle = (await home.text()).match(/src="(\/assets\/[^"\s]+\.js)"/)?.[1];
  assert(bundle);
  const script = await fetch(`${url}${bundle}`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toMatch(/javascript/);
  await script.arrayBuffer();
  const status = await cli("status");
  expect(status.code).toBe(0);
  expect(status.stdout).toContain(url);
  expect(status.stdout).toMatch(/PID\s+\d+/);
  Object.assign(env, { FOLIO_BASE_URL: "https://attachment.invalid", FOLIO_TOKEN: "attachment-fixture-token", DESK_TOKEN: "legacy-fixture-token" });
  const passphrase = "isolated CLI fixture";
  const set = spawnSync(wrapper, ["passphrase", "set", "--stdin"], { cwd, env, input: `${passphrase}\n`, encoding: "utf8" });
  expect(set.status, set.stderr).toBe(0);
  expect(set.stdout + set.stderr).not.toContain(passphrase);
  expect(existsSync(secretFile)).toBe(false);
  expect(readFileSync(path.join(data, "folio-server.log"), "utf8").includes(passphrase)).toBe(false);
  const login = () => fetch(`${url}/api/auth/login`, {
    method: "POST", headers: { origin: url, "content-type": "application/json" },
    body: JSON.stringify({ passphrase }),
  });
  expect((await login()).status).toBe(200);
  expect((await cli("start", "--port", String(port), "--host", "127.0.0.1")).code).toBe(0);
  expect((await cli("start", "--port", String(await freePort()), "--host", "127.0.0.1")).code).toBe(1);
  expect((await cli("stop")).code).toBe(0);
  await expect(fetch(`${url}/health`)).rejects.toThrow();
  expect((await cli("status")).code).toBe(1);
  expect((await cli("start", "--port", String(port), "--host", "127.0.0.1")).code).toBe(0);
  expect((await fetch(`${url}/api/auth/me`)).status).toBe(401);
  expect((await login()).status).toBe(200);
}, 25_000);

test("warns only when listening beyond loopback without a passphrase, including a live clear", async () => {
  const port = await freePort();
  Object.assign(env, { DESK_PORT: String(port), DESK_BIND: "0.0.0.0", DESK_ALLOWED_HOSTS: "folio.example.test" });
  const denied = await cli("start");
  expect(denied.code).toBe(1);
  expect(existsSync(path.join(data, "desk.sqlite"))).toBe(false);
  env.DESK_CONTAINER = "1";
  const log = path.join(data, "folio-server.log");
  const warning = /能连到工作台的人可能无需认证即可读取和操作数据/g;
  const logWarnings = () => readFileSync(log, "utf8").match(warning)?.length ?? 0;
  const start = await cli("start");
  expect(start.code, start.stderr).toBe(0);
  expect(logWarnings()).toBe(1);
  const url = `http://127.0.0.1:${port}`;
  const host = "folio.example.test";
  const headers = { host, origin: `https://${host}` };
  // node:http preserves the explicit Host header, as the real tunnel does.
  const me = await requestWithHost(`${url}/api/auth/me`, headers);
  expect(me.statusCode).toBe(200);
  const { csrf } = JSON.parse(await text(me)) as { csrf: string };
  const cookie = me.headers["set-cookie"]?.[0]?.split(";")[0];
  assert(cookie);
  const write = await requestWithHost(`${url}/api/projects`, { ...headers, cookie, "x-desk-csrf": csrf }, '{"name":"Allowed host fixture"}');
  expect(write.statusCode).toBe(201);
  write.resume();
  const rejected = await requestWithHost(`${url}/api/auth/me`, { host: "unlisted.example.test" });
  expect(rejected.statusCode).toBe(403);
  rejected.resume();
  const set = spawnSync(wrapper, ["passphrase", "set", "--stdin"], { cwd, env, input: "warning fixture\n", encoding: "utf8" });
  expect(set.status, set.stderr).toBe(0);
  expect((await cli("stop")).code).toBe(0);
  const restart = await cli("start");
  expect(restart.code, restart.stderr).toBe(0);
  expect(logWarnings()).toBe(1);
  expect((await fetch(`${url}/api/auth/me`)).status).toBe(401);
  // Current CLI environment is no longer configured to bind beyond loopback.
  // Clear must find the authenticated live instance record for this directory.
  delete env.DESK_BIND;
  delete env.DESK_CONTAINER;
  const clear = await cli("passphrase", "clear");
  expect(clear.code).toBe(0);
  expect(clear.stderr.match(warning)).toHaveLength(1);
  expect(await (await fetch(`${url}/api/auth/me`)).json()).toMatchObject({ authRequired: false });
  await expect.poll(logWarnings, { timeout: 3_000 }).toBe(2);
  await delay(1_100);
  expect(logWarnings()).toBe(2);
}, 25_000);

function requestWithHost(url: string, headers: Record<string, string>, body?: string) {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  const options = body === undefined ? { headers } : {
    method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
  };
  request(url, options, resolve).on("error", reject).end(body);
  return promise;
}

test.each(["production", "dev"])("direct %s bind warns the clear command in a separate environment", async (mode) => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const set = spawnSync(wrapper, ["passphrase", "set", "--stdin"], { cwd, env, input: "direct warning fixture\n", encoding: "utf8" });
  expect(set.status, set.stderr).toBe(0);
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), entry], {
    cwd: root,
    env: { ...env, DESK_DATA_DIR: data, DESK_PORT: String(port), DESK_CONTAINER: "1", DESK_BIND: "0.0.0.0",
      DESK_DEV: mode === "dev" ? "1" : "0", TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stdout.resume();
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const warning = /能连到工作台的人可能无需认证即可读取和操作数据/g;
  try {
    await expect.poll(async () => (await fetch(`${baseUrl}/health`).catch(() => undefined))?.status, { timeout: 8_000 }).toBe(200);
    expect(stderr.match(warning)).toBeNull();
    expect((await fetch(`${baseUrl}/api/auth/me`)).status).toBe(401);
    const clear = await cli("passphrase", "clear");
    expect(clear.code).toBe(0);
    expect(clear.stderr.match(warning)).toHaveLength(1);
    expect(await (await fetch(`${baseUrl}/api/auth/me`)).json()).toMatchObject({ authRequired: false });
    await expect.poll(() => stderr.match(warning)?.length, { timeout: 3_000 }).toBe(1);
    await delay(1_100);
    expect(stderr.match(warning)).toHaveLength(1);
    expect((await cli("status")).code).toBe(1); // Not a CLI-managed process.
  } finally {
    child.kill();
    await exited;
  }
  const stopped = await cli("passphrase", "clear");
  expect(stopped.code).toBe(0);
  expect(stopped.stderr.match(warning)).toBeNull();
}, 25_000);

test("rejects an occupied port without touching the existing listener, with no ready announcement", async () => {
  const socket = await listen();
  const url = `http://127.0.0.1:${socket.port}`;
  try {
    const options = { DESK_DATA_DIR: data, DESK_PORT: String(socket.port), TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") };
    const direct = await command(process.execPath, ["--import", import.meta.resolve("tsx"), entry], options);
    const managed = await command(wrapper, ["start"], options);
    for (const result of [direct, managed]) {
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/端口.*占用/);
      expect(result.stdout).not.toContain(url);
    }
    expect(existsSync(path.join(data, "folio-server.json"))).toBe(false);
    expect(existsSync(path.join(data, "desk.sqlite"))).toBe(false);
    expect(await (await fetch(url)).text()).toBe("other service");
  } finally {
    await socket.close();
  }
}, 25_000);

test("stop discards stale state instead of signaling its unrelated live PID", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    mkdirSync(data, { recursive: true });
    const state = path.join(data, "folio-server.json");
    writeFileSync(state, JSON.stringify({
      dataDir: data, pid: child.pid, host: "127.0.0.1", port: await freePort(),
      instanceId: "6cc5fd0e-dd4c-4ea1-9d3d-d2cfe5df82bb", startedAt: new Date().toISOString(),
      commandHint: entry, logFile: path.join(data, "folio-server.log"),
    }), { mode: 0o600 });
    expect((await cli("status")).code).toBe(1);
    expect(existsSync(state)).toBe(true);
    expect((await cli("stop")).code).toBe(0);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(existsSync(state)).toBe(false);
  } finally {
    child.kill();
    await exited;
  }
}, 15_000);

test("stop never signals a process merely because its argv looks like the recorded instance", async () => {
  const instanceId = "6cc5fd0e-dd4c-4ea1-9d3d-d2cfe5df82bb";
  const suffix = [entry, `--folio-instance=${instanceId}`, `--folio-data=${createHash("sha256").update(data).digest("hex")}`];
  // macOS ps loses argv boundaries; even exact argv slots on Linux do not
  // prove that a process owns the control channel.
  const args = process.platform === "darwin" ? [suffix.join(" ")] : suffix;
  const child = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')", "--", ...args]);
  const exited = once(child, "exit");
  try {
    assert(child.stdout);
    await once(child.stdout, "data");
    const port = await freePort();
    mkdirSync(data, { recursive: true });
    const state = path.join(data, "folio-server.json");
    writeFileSync(state, JSON.stringify({ dataDir: data, pid: child.pid, host: "127.0.0.1", port,
      instanceId, startedAt: new Date().toISOString(), commandHint: entry, logFile: path.join(data, "folio-server.log") }), { mode: 0o600 });
    const stopped = await cli("stop");
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(stopped.stdout).toContain("未运行");
    expect(existsSync(state)).toBe(false);
  } finally {
    child.kill();
    await exited;
  }
}, 15_000);

test("stop distinguishes a startup holding the data directory lock from an idle site", async () => {
  mkdirSync(data, { recursive: true });
  const release = lockSite(data);
  assert(release);
  try {
    expect(existsSync(path.join(data, "folio-server.json"))).toBe(false);
    const result = await cli("stop");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("正在启动或停止");
    expect(result.stdout).not.toContain("未运行");
    expect((await cli("start", "--port", String(await freePort()))).code).toBe(1);
  } finally {
    release();
  }
  expect((await cli("stop")).code).toBe(0);
}, 15_000);

test("a managed child cannot start after losing its launcher before entry evaluation", async () => {
  const port = await freePort();
  mkdirSync(data, { recursive: true });
  const preload = path.join(base, "disconnect.mjs");
  writeFileSync(preload, `import { once } from "node:events";
const disconnected = once(process, "disconnect");
process.disconnect();
await disconnected;
`);
  const hash = createHash("sha256").update(data).digest("hex");
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", pathToFileURL(preload).href,
    entry, "--folio-instance=6bc5fd0e-dd4c-4ea1-9d3d-d2cfe5df82bb", `--folio-data=${hash}`], {
    cwd, env: { ...env, DESK_DATA_DIR: data, DESK_PORT: String(port), TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  try {
    assert(child.stdout);
    const result = await Promise.race([exited.then(([code]) => code), once(child.stdout, "data").then(() => "started")]);
    expect(result).toBe(1);
    expect(existsSync(path.join(data, "desk.sqlite"))).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  } finally {
    child.kill();
    await exited;
  }
}, 15_000);

test("rejects demo mode and non-loopback binding in the local CLI", async () => {
  const demo = await command(wrapper, ["start"], { DESK_DEMO: "1" });
  expect(demo.code).toBe(1);
  expect(demo.stderr).toContain("npm run demo");
  const bind = await cli("start", "--host", "0.0.0.0");
  expect(bind.code).toBe(1);
  expect(bind.stderr).toContain("拒绝监听");
  expect(existsSync(data)).toBe(false);
}, 15_000);

test("foreground handles SIGTERM, releases its port, and clears runtime state", async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/health`;
  const child = spawn(wrapper, ["start", "-f", "--port", String(port)], { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  try {
    const state = path.join(data, "folio-server.json");
    await expect.poll(() => existsSync(state), { timeout: 8_000 }).toBe(true);
    expect((await fetch(url)).status).toBe(200);
    child.kill("SIGTERM");
    expect(await Promise.race([exited, delay(5_000, "timeout", { ref: false })]), errors).toBe(0);
    expect(existsSync(state)).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid) child.kill("SIGTERM");
    await exited;
  }
}, 15_000);
