/// <reference lib="es2024.promise" />
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { hasDemoDataSegment } from "../server/data-dir.js";
import { readSitePassphraseStatus } from "../server/site-passphrase.js";
import { dataFingerprint, dataFlag, hasSiteRuntime, instanceFlag, instanceHeader, lockSite, readSite, removeSite, requestSiteControl, siteLog, siteUrl, type SiteState } from "../server/site-instance.js";
import { resolveListenHost } from "../server/url.js";
import { ensurePrivateWindowsDataDir } from "../server/windows-private.js";
import { DEFAULT_BASE_URL, DEFAULT_PORT } from "../shared/env-contract.js";
import { runAttachmentCommand } from "./folioctl.js";
import { runToolCommand } from "./agent-tool.js";
import { runPassphraseCommand } from "./site-passphrase.js";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "server/main.ts");
const help = `用法：
本机站点：
  folio start [--port <端口>] [--host <地址>] [--data-dir <目录>] [--foreground|-f]
  folio status [--data-dir <目录>]
  folio stop [--data-dir <目录>]
  folio passphrase set [--data-dir <目录>] [--stdin]
  folio passphrase clear [--data-dir <目录>]
  folio passphrase status [--data-dir <目录>]
默认后台运行日常站点：${DEFAULT_BASE_URL}
默认数据目录：~/.folio/data（可用 FOLIO_HOME 或 DESK_DATA_DIR 覆盖）

附件传输（使用独立的服务地址和令牌，不依赖本机站点）：
  folio attachment upload <taskId> <filePath> [--filename <name>] [--mime <type>]
  folio attachment download <taskId> <attachmentId> [-o|--output <path>] [--force]
  folio attachment --help

Agent MCP 工具调用（无守护进程，按次透传阶段上下文）：
  folio tool list [--json]
  folio tool info <toolName>
  folio tool call <toolName> [<jsonArgs>]
  folio tool --help

  folio --version`;

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "attachment") return runAttachmentCommand(args);
  if (command === "tool") return runToolCommand(args);
  if (!command || ["help", "--help", "-h"].includes(command) || args.includes("--help") || args.includes("-h")) {
    console.log(help);
    return 0;
  }
  if (["--version", "-v"].includes(command)) {
    console.log(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version);
    return 0;
  }
  if (command === "passphrase") {
    await runPassphraseCommand(args, resolveDataDir);
    return 0;
  }
  if (command !== "start" && command !== "status" && command !== "stop") throw new Error("未知命令。请运行 folio --help。");
  const { values } = parseArgs({ args, options: {
    "data-dir": { type: "string" }, port: { type: "string" }, host: { type: "string" },
    foreground: { type: "boolean", short: "f" },
  } });
  if (command !== "start" && (values.port !== undefined || values.host !== undefined || values.foreground)) {
    throw new Error("status / stop 只接受 --data-dir。");
  }
  let dataDir = resolveDataDir(values["data-dir"]);
  if (command === "start") {
    if (process.env.DESK_DEMO === "1") throw new Error("folio start 只启动日常站点。请在源码仓运行 npm run demo 启动示例模式。");
    const listen = resolveListenHost({ ...process.env, DESK_BIND: values.host ?? process.env.DESK_BIND });
    if (!listen.ok) throw new Error(listen.message);
    const portText = values.port ?? process.env.DESK_PORT ?? String(DEFAULT_PORT);
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error("端口必须是 1 到 65535 之间的整数。");
    if (hasDemoDataSegment(dataDir)) throw new Error("日常模式不能使用带 demo 的数据目录。");
    ensurePrivateWindowsDataDir(dataDir, true);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    dataDir = realpathSync(dataDir);
    if (hasDemoDataSegment(dataDir)) throw new Error("日常模式不能使用带 demo 的数据目录。");
    const current = await manageSite(dataDir, "status");
    if (current) {
      if (((values.port !== undefined || process.env.DESK_PORT !== undefined) && port !== current.port) ||
          ((values.host !== undefined || process.env.DESK_BIND !== undefined) && listen.host !== current.host)) {
        throw new Error(`该数据目录的 Folio 已在 ${siteUrl(current.host, current.port)} 运行。请先停止，或使用其他 --data-dir。`);
      }
      if (!await healthy(current)) throw new Error(`Folio 进程仍在运行，但健康检查失败。日志：${current.logFile}`);
      show("Folio 已在运行", current, true);
      return 0;
    }
    if (!existsSync(path.join(root, "dist/client/index.html"))) throw new Error("缺少前端构建产物。请重新安装 Folio；源码仓可运行 npm run build。");
    return launch(dataDir, listen.host, port, values.foreground === true);
  }

  if (existsSync(dataDir)) {
    ensurePrivateWindowsDataDir(dataDir, false);
    dataDir = realpathSync(dataDir);
  }
  const state = await manageSite(dataDir, command);
  if (command === "status") {
    if (state) {
      show("Folio 运行中", state, await healthy(state));
      return 0;
    }
    console.log(`Folio 未运行。数据目录：${dataDir}`);
    return 1;
  }

  if (!state) {
    console.log(`Folio 未运行。数据目录：${dataDir}`);
    return 0;
  }
  console.log(`Folio 已停止。保留数据目录：${dataDir}\n站点口令：${readSitePassphraseStatus(dataDir) ? "已启用" : "未设置"}`);
  return 0;
}

function resolveDataDir(flag?: string): string {
  const configuredDir = flag ?? process.env.DESK_DATA_DIR ??
    path.join(process.env.FOLIO_HOME || path.join(homedir(), ".folio"), "data");
  if (!configuredDir.trim()) throw new Error("数据目录不能为空。");
  return path.resolve(configuredDir);
}

async function launch(dataDir: string, host: string, port: number, foreground: boolean): Promise<number> {
  const instanceId = randomUUID();
  const logFile = siteLog(dataDir);
  const fd = openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
    (process.platform === "win32" ? 0 : constants.O_NOFOLLOW), 0o600);
  let child: ChildProcess;
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), entry,
      `${instanceFlag}${instanceId}`, `${dataFlag}${dataFingerprint(dataDir)}`], {
      detached: !foreground, windowsHide: true, stdio: ["ignore", fd, fd, "ipc"],
      env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json"),
        DESK_DATA_DIR: dataDir, DESK_BIND: host, DESK_PORT: String(port), DESK_DEMO: "0", DESK_DEV: "0" },
    });
  } finally {
    closeSync(fd);
  }
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  const settleExit = (code: number | null) => {
    closed.resolve(code ?? 1);
    started.reject(new Error("站点进程在就绪前退出。"));
  };
  // Windows can close the IPC channel without a ChildProcess close event.
  // The Windows child flushes its failure message before exiting.
  if (process.platform === "win32") child.once("exit", settleExit);
  child.once("close", settleExit);
  child.on("error", started.reject);
  child.on("message", (message: { ready?: boolean; error?: string }) => {
    if (message.ready) started.resolve();
    if (message.error) started.reject(new Error(message.error));
  });
  let interrupted = false;
  const stopChild = () => {
    if (process.platform === "win32") {
      if (child.connected) child.disconnect();
    } else child.kill("SIGTERM");
  };
  const interrupt = () => {
    interrupted = true;
    stopChild();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const deadline = setTimeout(() => started.reject(new Error("等待站点启动超时。")), 15_000);
  try {
    await started.promise;
    if (interrupted) return await closed.promise;
    const state = readSite(dataDir);
    if (!state || state.instanceId !== instanceId || state.pid !== child.pid ||
        !await healthy(state) || !await requestSiteControl(state, "status")) {
      throw new Error("站点未通过健康检查。");
    }
    if (!foreground) {
      // The child shuts itself down if its CLI disappears before acknowledging readiness.
      const sent = Promise.withResolvers<void>();
      child.send("retain", (error) => error ? sent.reject(error) : sent.resolve());
      await sent.promise;
      if (child.connected) child.disconnect();
      child.unref();
    }
    show(foreground ? "Folio 前台运行（Ctrl+C 停止）" : "Folio 已启动", state, true);
    return foreground ? await closed.promise : 0;
  } catch (error) {
    stopChild();
    const forced = setTimeout(() => child.kill("SIGKILL"), 2_000);
    const code = await closed.promise;
    clearTimeout(forced);
    siteIdle(dataDir, true);
    // SIGINT/SIGTERM can arrive after the site answers but before our readiness probe ends.
    if (interrupted && code === 0) return 0;
    throw new Error(`${error instanceof Error ? error.message : "启动失败。"} 日志：${logFile}`, { cause: error });
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function healthy(state: SiteState): Promise<boolean> {
  try {
    const response = await fetch(`${siteUrl(state.host, state.port)}/health`, {
      signal: AbortSignal.timeout(1_500), redirect: "error",
    });
    if (!response.ok || response.headers.get(instanceHeader) !== state.instanceId) {
      await response.body?.cancel();
      return false;
    }
    const body = await response.json() as { ok?: boolean; demo?: boolean };
    return body.ok === true && body.demo === false;
  } catch {
    return false;
  }
}

async function manageSite(dataDir: string, action: "status" | "stop"): Promise<SiteState | undefined> {
  const cleanup = action === "stop";
  if (siteIdle(dataDir, cleanup)) return;
  const state = readSite(dataDir);
  if (state && await requestSiteControl(state, action)) {
    // The verified Windows stop receipt proves the request was accepted, not
    // that a pipe disconnect released the data directory. Check both.
    if (process.platform !== "win32" || action === "status" || siteIdle(dataDir, true)) return state;
    throw new Error(`Folio 正在停止。请稍后运行 folio status。日志：${siteLog(dataDir)}`);
  }
  // The instance may have exited while the command was checking its channel.
  if (!siteIdle(dataDir, cleanup)) {
    throw new Error(`Folio 正在启动或停止，或实例控制不可用。请稍后重试。日志：${siteLog(dataDir)}`);
  }
}

function siteIdle(dataDir: string, cleanup: boolean): boolean {
  if (!hasSiteRuntime(dataDir)) return true;
  const release = lockSite(dataDir);
  if (!release) return false; // A current or newer start owns this directory.
  try { if (cleanup) removeSite(dataDir); } finally { release(); }
  return true;
}

function show(message: string, state: SiteState, ok: boolean): void {
  const enabled = readSitePassphraseStatus(state.dataDir);
  const legacyFile = path.join(state.dataDir, "owner-passphrase.txt");
  console.log(`${message} · 日常模式 · PID ${state.pid}\n` +
    `访问 ${siteUrl(state.host, state.port)}（健康检查：${ok ? "正常" : "不可达"}）\n` +
    `数据目录 ${state.dataDir}\n站点口令：${enabled ? "已启用" : "未设置"}\n` +
    (enabled && existsSync(legacyFile) ? `旧口令文件 ${legacyFile}\n` : "") + `日志 ${state.logFile}`);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`[folio] ${error instanceof Error ? error.message : "命令失败。"}`);
  process.exitCode = 1;
}
