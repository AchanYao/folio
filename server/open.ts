import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SDK_PIN } from "@shared/dto/common.js";
import { createApp, type FolioAppOptions } from "./app.js";
import { hashSecret } from "./crypto.js";
import { hasDemoDataSegment } from "./data-dir.js";
import { FolioStore } from "./store/index.js";
import { seedDemoIfEmpty } from "./demo.js";
import { reconcileUnfinishedDispatches } from "./domain/dispatch.js";
import { PaseoBridge } from "./paseo/bridge.js";
import type { DeskSession, OpenConfig } from "./paseo/official.js";
import { openLiveSession } from "./paseo/official.js";
import { WorkflowEngine } from "./domain/workflow/engine.js";
import { WorkspaceLabelSync } from "./domain/workspace-label-sync.js";
import { ConnectionSecrets } from "./secrets.js";
import { readInstalledSdkVersion } from "./sdk.js";
import { loadMetricsConfig, loadOpenConfig, readProcessEnv } from "./config.js";
import { observeSitePassphrase } from "./site-passphrase.js";
import { createObservability, type Observability } from "./observability/index.js";
import { createAttachmentStorage, drainPendingAttachmentDeletes, rememberAttachmentBackend, stopPendingAttachmentDeleteDrain, type AttachmentStorage } from "./storage/attachments.js";

export type OpenedFolio = {
  app: ReturnType<typeof createApp>;
  store: FolioStore;
  bridge: PaseoBridge;
  engine: WorkflowEngine;
  workspaceLabelSync: WorkspaceLabelSync;
  secrets: ConnectionSecrets;
  observability: Observability;
  dataDir: string;
  demo: boolean;
  start: () => Promise<void>;
  close: () => Promise<void>;
};

const DEFAULT_WAL_MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

export function openFolio(
  env: NodeJS.ProcessEnv = readProcessEnv(),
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
    observationFlushMs?: number;
    slowRequestMs?: number;
    slowQueryMs?: number;
    slowTransactionMs?: number;
    walMaintenanceIntervalMs?: number;
    walJournalSizeLimitBytes?: number;
    walTruncateThresholdBytes?: number;
    walIdleMs?: number;
    beforeShareWrite?: () => void | Promise<void>;
    workspaceLabelSyncDebounceMs?: number;
  },
): OpenedFolio {
  const config = loadOpenConfig(env);
  const metricsConfig = loadMetricsConfig(env);
  const demo = config.demo;
  const dataDir = config.dataDir;
  assertDataDir(demo, dataDir);
  mkdirSync(dataDir, { recursive: true });
  if (process.platform === "win32") assertDataDir(demo, realpathSync.native(dataDir));
  const dbFile = path.join(dataDir, "desk.sqlite");
  const observability = createObservability({
    metricsEnabled: metricsConfig.enabled && metricsConfig.ok,
    dbFile,
    slowRequestMs: extras?.slowRequestMs,
    slowQueryMs: extras?.slowQueryMs,
    slowTransactionMs: extras?.slowTransactionMs,
  });
  const walOptions =
    extras?.walJournalSizeLimitBytes !== undefined
    || extras?.walTruncateThresholdBytes !== undefined
    || extras?.walIdleMs !== undefined
      ? {
          journalSizeLimitBytes: extras.walJournalSizeLimitBytes,
          truncateThresholdBytes: extras.walTruncateThresholdBytes,
          idleMs: extras.walIdleMs,
        }
      : undefined;
  const store = new FolioStore(dbFile, observability, walOptions);
  if (demo) ensureDemoOwner(store, dataDir);
  reconcileUnfinishedDispatches(store);
  const secrets = new ConnectionSecrets(path.join(dataDir, "secrets.json"));
  const bridge = new PaseoBridge(store, secrets, extras?.opener ?? openLiveSession, {
    ...(extras?.scheduleListTimeoutMs === undefined ? {} : { scheduleListTimeoutMs: extras.scheduleListTimeoutMs }),
    ...(extras?.observationFlushMs === undefined ? {} : { observationFlushMs: extras.observationFlushMs }),
  });
  observability.onScrape(() => {
    const counts: Record<string, number> = {};
    for (const connection of bridge.view()) {
      counts[connection.connection] = (counts[connection.connection] ?? 0) + 1;
    }
    observability.setPaseoConnections(counts);
  });
  observability.onScrape(() => {
    const counts: Record<string, number> = {};
    for (const row of store.runs.countByStatus()) {
      counts[row.status] = (counts[row.status] ?? 0) + row.count;
    }
    observability.setStageRuns(counts);
  });
  const agentBaseUrl = config.agentBaseUrl;
  const engine = new WorkflowEngine(store, bridge, agentBaseUrl, extras?.waitTimeoutMs, {
    now: extras?.now,
    timerPollMs: extras?.timerPollMs,
    createConfirmDelaysMs: extras?.createConfirmDelaysMs,
    onPaseoReconnect: () => observability.paseoReconnected(),
  });
  if (demo) seedDemoIfEmpty(store);
  store.tasks.ensureDefaultProject();
  const workspaceLabelSync = new WorkspaceLabelSync(store, bridge, {
    now: extras?.now,
    debounceMs: extras?.workspaceLabelSyncDebounceMs,
  });
  const storage = extras?.storage ?? createAttachmentStorage(env, dataDir);
  rememberAttachmentBackend(store.settings, storage.backend);
  void drainPendingAttachmentDeletes(store.collaboration, storage).catch((error: unknown) => {
    console.warn("[folio] 附件清理重试失败", error instanceof Error ? error.name : "error");
  });
  const sdkVersion = readInstalledSdkVersion();
  const options: FolioAppOptions = {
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
    allowedHosts: config.allowedHosts,
    storage,
    engine,
    paseoWebBaseUrl: config.paseoWebBaseUrl,
    beforeShareWrite: extras?.beforeShareWrite,
    onPaseoWorkspaceLabelsSaved: () => workspaceLabelSync.reconcileAll(),
  };
  const app = createApp(options);
  store.collaboration.settleInterruptedCommentNotifications();
  const stopPassphraseObserver = observeSitePassphrase(store, demo, extras?.listenHost);
  const walMaintenanceIntervalMs = extras?.walMaintenanceIntervalMs ?? DEFAULT_WAL_MAINTENANCE_INTERVAL_MS;
  const walMaintenanceTimer = walMaintenanceIntervalMs > 0
    ? setInterval(() => {
        store.reclaimWalIfOversized();
      }, walMaintenanceIntervalMs)
    : undefined;
  walMaintenanceTimer?.unref();
  return {
    app,
    store,
    bridge,
    engine,
    workspaceLabelSync,
    secrets,
    observability,
    dataDir,
    demo,
    start: () => startFolio(bridge, engine, workspaceLabelSync),
    close: async () => {
      if (walMaintenanceTimer) clearInterval(walMaintenanceTimer);
      stopPassphraseObserver?.();
      await engine.close();
      await workspaceLabelSync.close();
      stopPendingAttachmentDeleteDrain(storage);
      await bridge.shutdown();
      observability.close();
      store.close();
    },
  };
}

async function startFolio(bridge: PaseoBridge, engine: WorkflowEngine, workspaceLabelSync: WorkspaceLabelSync): Promise<void> {
  try {
    await withTimeout(bridge.restoreWatches(), 15_000);
  } catch (error) {
    console.warn("[folio] 恢复 Paseo 连接未完成", error instanceof Error ? error.name : "error");
  }
  await engine.start();
  workspaceLabelSync.start();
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

function ensureDemoOwner(store: FolioStore, dataDir: string): void {
  const file = path.join(dataDir, "owner-passphrase.txt");
  const passphrase = "demo-owner";
  store.settings.setSetting("owner_hash", hashSecret(passphrase));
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
