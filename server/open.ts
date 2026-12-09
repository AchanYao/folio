import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SDK_PIN } from "@shared/types.js";
import { createApp, type DeskAppOptions } from "./app.js";
import { hashSecret } from "./crypto.js";
import { hasDemoDataSegment } from "./data-dir.js";
import { DeskStore } from "./db.js";
import { seedDemoIfEmpty } from "./demo.js";
import { reconcileUnfinishedDispatches } from "./domain/dispatch.js";
import { PaseoBridge } from "./paseo/bridge.js";
import type { DeskSession, OpenConfig } from "./paseo/official.js";
import { openLiveSession } from "./paseo/official.js";
import { WorkflowEngine } from "./domain/workflow.js";
import { ConnectionSecrets } from "./secrets.js";
import { readInstalledSdkVersion } from "./sdk.js";
import { allowedRequestHosts, resolvePaseoWebBaseUrl } from "./url.js";
import { observeSitePassphrase } from "./site-passphrase.js";
import { createAttachmentStorage, drainPendingAttachmentDeletes, rememberAttachmentBackend, stopPendingAttachmentDeleteDrain, type AttachmentStorage } from "./storage/attachments.js";

export type OpenedDesk = {
  app: ReturnType<typeof createApp>;
  store: DeskStore;
  bridge: PaseoBridge;
  engine: WorkflowEngine;
  secrets: ConnectionSecrets;
  dataDir: string;
  demo: boolean;
  start: () => Promise<void>;
  close: () => Promise<void>;
};

export function openDesk(
  env: NodeJS.ProcessEnv = process.env,
  extras?: {
    opener?: (config: OpenConfig) => DeskSession;
    waitTimeoutMs?: number;
    serveClient?: boolean;
    listenHost?: string;
    storage?: AttachmentStorage;
    now?: () => Date;
    timerPollMs?: number;
    createConfirmDelaysMs?: number[];
    scheduleListTimeoutMs?: number;
    beforeShareWrite?: () => void | Promise<void>;
  },
): OpenedDesk {
  const paseoWebBaseUrl = resolvePaseoWebBaseUrl(env);
  const demo = env.DESK_DEMO === "1";
  const dataDir = path.resolve(env.DESK_DATA_DIR ?? (demo ? path.join("data", "demo") : path.join("data", "desk")));
  assertDataDir(demo, dataDir);
  mkdirSync(dataDir, { recursive: true });
  if (process.platform === "win32") assertDataDir(demo, realpathSync.native(dataDir));
  const store = new DeskStore(path.join(dataDir, "desk.sqlite"));
  if (demo) ensureDemoOwner(store, dataDir);
  if (!store.getSetting("human_name")) store.setSetting("human_name", "负责人");
  reconcileUnfinishedDispatches(store);
  const secrets = new ConnectionSecrets(path.join(dataDir, "secrets.json"));
  const bridge = new PaseoBridge(store, secrets, extras?.opener ?? openLiveSession, {
    ...(extras?.scheduleListTimeoutMs === undefined ? {} : { scheduleListTimeoutMs: extras.scheduleListTimeoutMs }),
  });
  const port = env.DESK_PORT ?? "47321";
  const configuredBase = env.FOLIO_AGENT_BASE_URL?.trim();
  const agentBaseUrl = (configuredBase && configuredBase.length > 0 ? configuredBase : `http://127.0.0.1:${port}`).replace(/\/$/, "");
  const engine = new WorkflowEngine(store, bridge, agentBaseUrl, extras?.waitTimeoutMs, {
    now: extras?.now,
    timerPollMs: extras?.timerPollMs,
    createConfirmDelaysMs: extras?.createConfirmDelaysMs,
  });
  if (demo) seedDemoIfEmpty(store);
  const storage = extras?.storage ?? createAttachmentStorage(env, dataDir);
  rememberAttachmentBackend(store, storage.backend);
  void drainPendingAttachmentDeletes(store, storage).catch((error: unknown) => {
    console.warn("[folio] 附件清理重试失败", error instanceof Error ? error.name : "error");
  });
  const sdkVersion = readInstalledSdkVersion();
  const options: DeskAppOptions = {
    store,
    bridge,
    secrets,
    demo,
    dataDirName: path.basename(dataDir),
    sdkVersion,
    sdkPin: SDK_PIN,
    waitTimeoutMs: extras?.waitTimeoutMs,
    serveClient: extras?.serveClient,
    clientDir: extras?.serveClient ? path.resolve(import.meta.dirname, "../dist/client") : undefined,
    allowedHosts: allowedRequestHosts(env.DESK_ALLOWED_HOSTS),
    storage,
    engine,
    paseoWebBaseUrl,
    beforeShareWrite: extras?.beforeShareWrite,
  };
  const app = createApp(options);
  store.settleInterruptedCommentNotifications();
  const stopPassphraseObserver = observeSitePassphrase(store, demo, extras?.listenHost);
  return {
    app,
    store,
    bridge,
    engine,
    secrets,
    dataDir,
    demo,
    start: () => startDesk(bridge, engine),
    close: async () => {
      stopPassphraseObserver?.();
      await engine.close();
      stopPendingAttachmentDeleteDrain(storage);
      await bridge.shutdown();
      store.close();
    },
  };
}

async function startDesk(bridge: PaseoBridge, engine: WorkflowEngine): Promise<void> {
  try {
    await withTimeout(bridge.restoreWatches(), 15_000);
  } catch (error) {
    console.warn("[folio] 恢复 Paseo 连接未完成", error instanceof Error ? error.name : "error");
  }
  await engine.start();
}

function withTimeout(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("paseo_restore_timeout")), ms);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function assertDataDir(demo: boolean, dataDir: string): void {
  const marked = hasDemoDataSegment(dataDir);
  if (demo && !marked) {
    throw new Error("示例模式的数据目录路径必须包含 demo 这一级，避免写入日常数据库。");
  }
  if (!demo && marked) {
    throw new Error("日常模式不能使用带 demo 的数据目录。");
  }
}

function ensureDemoOwner(store: DeskStore, dataDir: string): void {
  const file = path.join(dataDir, "owner-passphrase.txt");
  const passphrase = "demo-owner";
  store.setSetting("owner_hash", hashSecret(passphrase));
  writeSecret(file, `${passphrase}\n`);
}

function writeSecret(file: string, contents: string): void {
  writeFileSync(file, contents, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* restricted filesystem */
  }
}
