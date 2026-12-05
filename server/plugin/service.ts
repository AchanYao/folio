/// <reference lib="es2024.promise" />
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { FolioOptions } from "./options.js";
import { INSTALL_MARKER } from "./install-marker.generated.js";
import { resolveFolioRoot, type FolioRootResult } from "./root.js";
import { readSitePassphraseStatus } from "../site-passphrase.js";

export type FolioServiceStatus = {
  state: "starting" | "running" | "error";
  url: string;
  dataDir: string;
  credentialFile: string;
  message: string;
};

const INSTANCE_HEADER = "x-folio-instance";
const READY_TIMEOUT_MS = 20_000;
const HEALTH_ATTEMPTS = 40;
const HEALTH_DELAY_MS = 250;
const STOP_TIMEOUT_MS = 10_000;
const LOG_LINES = 40;

function emptyStatus(): FolioServiceStatus {
  return { state: "starting", url: "", dataDir: "", credentialFile: "", message: "" };
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = Promise.withResolvers<void>();
  child.once("close", () => closed.resolve());
  if (process.platform === "win32") {
    if (child.connected) child.disconnect();
  } else {
    child.kill("SIGTERM");
  }
  const forced = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  forced.unref?.();
  try {
    await closed.promise;
  } finally {
    clearTimeout(forced);
  }
}

function waitForReady(child: ChildProcess): Promise<{ ok: true } | { ok: false; message: string }> {
  const { promise, resolve } = Promise.withResolvers<{ ok: true } | { ok: false; message: string }>();
  let settled = false;
  const finish = (result: { ok: true } | { ok: false; message: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    child.off("message", onMessage);
    child.off("exit", onExit);
    child.off("error", onError);
    resolve(result);
  };
  const onMessage = (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const value = message as { ready?: unknown; error?: unknown };
    if (value.ready === true) finish({ ok: true });
    else if (typeof value.error === "string") finish({ ok: false, message: value.error });
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    finish({ ok: false, message: `Folio 进程在就绪前退出（${signal ?? code ?? "unknown"}）。` });
  };
  const onError = (error: Error) => {
    finish({ ok: false, message: `无法启动 Folio 进程：${error.message}` });
  };
  const timer = setTimeout(() => finish({ ok: false, message: "等待 Folio 启动超时（20 秒）。" }), READY_TIMEOUT_MS);
  child.on("message", onMessage);
  child.once("exit", onExit);
  child.once("error", onError);
  return promise;
}

async function healthMatches(baseUrl: string, instanceId: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(new URL("/health", baseUrl), {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok || response.headers.get(INSTANCE_HEADER) !== instanceId) return false;
    const body = (await response.json()) as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class FolioService {
  private child: ChildProcess | null = null;
  private status: FolioServiceStatus = emptyStatus();
  private readonly logs: string[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly resolveRoot: () => FolioRootResult = () => resolveFolioRoot(env, INSTALL_MARKER),
  ) {}

  statusSnapshot(): FolioServiceStatus {
    const snapshot = { ...this.status };
    if (snapshot.state === "running") {
      const file = path.join(snapshot.dataDir, "owner-passphrase.txt");
      if (existsSync(file) && readSitePassphraseStatus(snapshot.dataDir)) snapshot.credentialFile = file;
    }
    return snapshot;
  }

  restart(options: FolioOptions): Promise<void> {
    return this.enqueue(async () => {
      await this.stopChild();
      await this.startOwned(options);
    });
  }

  fail(message: string): Promise<void> {
    return this.enqueue(async () => {
      await this.stopChild();
      this.status = { ...this.status, state: "error", message };
    });
  }

  dispose(): Promise<void> {
    return this.enqueue(() => this.stopChild());
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private capture(stream: "stdout" | "stderr", chunk: Buffer): void {
    for (const raw of chunk.toString().split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      this.logs.push(line.slice(0, 500));
      if (this.logs.length > LOG_LINES) this.logs.shift();
      if (stream === "stderr") console.error(`[folio-plugin] ${line}`);
      else console.log(`[folio-plugin] ${line}`);
    }
  }

  private lastLog(): string {
    return this.logs.at(-1) ?? "";
  }

  private async startOwned(options: FolioOptions): Promise<void> {
    await this.stopChild();
    this.status = {
      state: "starting",
      url: options.browserUrl,
      dataDir: options.dataDir,
      credentialFile: "",
      message: "",
    };
    const resolved = this.resolveRoot();
    if (!resolved.ok) {
      this.status = { ...this.status, state: "error", message: resolved.message };
      return;
    }
    const root = resolved.root;
    const failure = this.checkRoot(root);
    if (failure) {
      this.status = { ...this.status, state: "error", message: failure };
      return;
    }
    let canonicalDataDir = path.resolve(options.dataDir);
    try {
      canonicalDataDir = realpathSync.native(canonicalDataDir);
    } catch {
      // The child creates the default directory; the lexical path decides containment.
    }
    const relative = path.relative(root, canonicalDataDir);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      this.status = {
        ...this.status,
        state: "error",
        message: "数据目录不能位于插件安装目录内：更新插件时会替换该目录。请选择插件目录之外的路径。",
      };
      return;
    }

    const instanceId = randomUUID();
    const fingerprint = createHash("sha256").update(options.dataDir).digest("hex");
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(root, "scripts", "plugin-child.ts"),
        `--folio-instance=${instanceId}`,
        `--folio-data=${fingerprint}`,
      ],
      {
        cwd: root,
        env: {
          ...this.env,
          DESK_DATA_DIR: options.dataDir,
          DESK_BIND: "127.0.0.1",
          DESK_PORT: String(options.port),
          DESK_DEMO: "0",
          DESK_DEV: "0",
          TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json"),
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    );
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => this.capture("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.capture("stderr", chunk));
    child.on("error", (error: Error) => {
      if (this.child !== child) return;
      this.capture("stderr", Buffer.from(`Folio 进程错误：${error.message}`));
    });
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.status = {
        ...this.status,
        state: "error",
        message: `Folio 进程意外退出（${signal ?? code ?? "unknown"}）。查看 Paseo 插件日志。`,
      };
    });

    const ready = await waitForReady(child);
    let healthy = false;
    if (ready.ok) {
      for (let attempt = 0; attempt < HEALTH_ATTEMPTS && !healthy; attempt += 1) {
        if (this.child !== child) break;
        healthy = await healthMatches(`http://127.0.0.1:${options.port}`, instanceId);
        if (!healthy) await sleep(HEALTH_DELAY_MS);
      }
    }
    if (!ready.ok || !healthy) {
      this.child = null;
      await terminate(child);
      const reason = ready.ok ? "Folio 健康检查未通过。" : ready.message;
      const detail = this.lastLog().replace(/^\[folio\]\s*/, "");
      this.status = {
        ...this.status,
        state: "error",
        message: detail && !reason.includes(detail) ? `${reason} ${detail}` : reason,
      };
      return;
    }
    this.status = { ...this.status, state: "running", message: "" };
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (child) await terminate(child);
  }

  private checkRoot(root: string): string | undefined {
    if (!existsSync(path.join(root, "node_modules", "tsx"))) {
      return "Folio 依赖尚未安装。请在 Folio 目录运行 `npm ci`，然后重载插件。";
    }
    if (!existsSync(path.join(root, "dist", "client", "index.html"))) {
      return "缺少前端构建产物。请在 Folio 目录运行 `npm install && npm run build`，然后重载插件。";
    }
    return undefined;
  }
}