import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import path from "node:path";
import { SDK_PIN } from "@shared/dto/common.js";
import { createApp, type FolioAppOptions } from "./app.js";
import { WorkspaceTerminalManager, type WorkspaceTerminalManagerOptions } from "./api/human/workspace-terminal-manager.js";
import { createWorkspaceTerminalUpgradeHandler, type WorkspaceTerminalUpgradeOptions } from "./api/human/workspace-terminals-ws.js";
import { hashSecret } from "./crypto.js";
import { hasDemoDataSegment } from "./data-dir.js";
import { FolioStore } from "./store/index.js";
import { seedDemoIfEmpty } from "./demo.js";
import { reconcileUnfinishedDispatches } from "./domain/dispatch.js";
import { assertResourceMigrationReady } from "./domain/resource-pools/context.js";
import { attachInboxReconciler, seedInboxNotificationLedgerIfNeeded } from "./domain/inbox-reconcile.js";
import { OutboundWebhookDispatcher } from "./domain/outbound-webhooks.js";
import { SessionWatchService } from "./domain/session-watches.js";
import type { OutboundWebhookLookup, OutboundWebhookSender } from "./outbound-webhook-sender.js";
import { WebhookDriverConfigs } from "./drivers/webhook-config.js";
import { InMemoryExecutionDriverRegistry } from "./drivers/registry.js";
import { paseoDriver } from "./drivers/paseo-driver.js";
import { paseoStreamAdapter } from "./drivers/paseo-stream-adapter.js";
import { paseoWorkspaceFilesAdapter } from "./drivers/paseo-workspace-files.js";
import { paseoWorkspaceTerminalsAdapter } from "./drivers/paseo-workspace-terminals.js";
import { webhookDriver } from "./drivers/webhook-driver.js";
import { PaseoBridge } from "./paseo/bridge.js";
import { DictationManager, type DictationManagerOptions } from "./paseo/dictation.js";
import type { DeskSession, OpenConfig } from "./paseo/official.js";
import { openLiveSession } from "./paseo/official.js";
import { WorkflowEngine } from "./domain/workflow/engine.js";
import { WorkspaceLabelSync } from "./domain/workspace-label-sync.js";
import { WorkspaceTitleSync } from "./domain/workspace-title-sync.js";
import { ConnectionSecrets } from "./secrets.js";
import { readInstalledSdkVersion } from "./sdk.js";
import { readAppVersion } from "./version.js";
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
  workspaceTitleSync: WorkspaceTitleSync;
  outboundWebhooks: OutboundWebhookDispatcher;
  sessionWatches: SessionWatchService;
  secrets: ConnectionSecrets;
  webhookDrivers: WebhookDriverConfigs;
  observability: Observability;
  dataDir: string;
  demo: boolean;
  handleUpgrade: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    options?: WorkspaceTerminalUpgradeOptions,
  ) => Promise<void>;
  closeUpgrades: () => Promise<void>;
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
    listenPort?: number;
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
    workspaceTitleSyncDebounceMs?: number;
    outboundWebhookSender?: OutboundWebhookSender;
    outboundWebhookLookup?: OutboundWebhookLookup;
    outboundWebhookTimeoutMs?: number;
    outboundWebhookLeaseMs?: number;
    outboundWebhookRetryDelaysMs?: readonly number[];
    outboundWebhookActiveQueueLimit?: number;
    sessionWatchRetryDelaysMs?: readonly number[];
    timeoutDiagnosticTimeoutMs?: number;
    permissionVerifyDelaysMs?: readonly number[];
    dictationOptions?: Omit<DictationManagerOptions, "bridge">;
    terminalOptions?: WorkspaceTerminalManagerOptions;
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
  try {
    assertResourceMigrationReady(store);
  } catch (error) {
    store.close();
    observability.close();
    throw error;
  }
  store.optimizeStatistics("startup");
  seedInboxNotificationLedgerIfNeeded(store);
  attachInboxReconciler(store);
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
  if (demo) seedDemoIfEmpty(store);
  store.tasks.ensureDefaultProject();
  const workspaceLabelSync = new WorkspaceLabelSync(store, bridge, {
    now: extras?.now,
    debounceMs: extras?.workspaceLabelSyncDebounceMs,
  });
  const workspaceTitleSync = new WorkspaceTitleSync(store, bridge, {
    now: extras?.now,
    debounceMs: extras?.workspaceTitleSyncDebounceMs ?? extras?.workspaceLabelSyncDebounceMs,
  });
  const selfPorts: number[] = [];
  const parsedPort = Number(config.portText);
  if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) selfPorts.push(parsedPort);
  if (extras?.listenPort && Number.isInteger(extras.listenPort) && extras.listenPort >= 1 && extras.listenPort <= 65535 && !selfPorts.includes(extras.listenPort)) {
    selfPorts.push(extras.listenPort);
  }
  if (metricsConfig.enabled && metricsConfig.ok && !selfPorts.includes(metricsConfig.port)) selfPorts.push(metricsConfig.port);
  const webhookPolicy = { allowedOrigins: config.webhookAllowedOrigins, selfPorts, selfAgentBaseUrl: agentBaseUrl,
    selfAllowedHosts: Object.keys(config.allowedHosts) };
  const webhookDrivers = new WebhookDriverConfigs(store, secrets, webhookPolicy);
  webhookDrivers.collect();
  store.setWebhookRunSecrets((dispatchJson) => webhookDrivers.runSecrets(dispatchJson));
  const stopWebhookCollection = store.onTaskChange(() => { if (webhookDrivers.needsCollectionOnRunChange) webhookDrivers.collect(); });
  const drivers = new InMemoryExecutionDriverRegistry([
    paseoDriver({
      isTargetReady: (id) => bridge.sampleWorkflowConnection(id).ready,
      testConnection: (id) => bridge.test(id),
      streams: paseoStreamAdapter({ bridge, store }),
      workspace: paseoWorkspaceFilesAdapter({ bridge, store }),
      terminals: paseoWorkspaceTerminalsAdapter({ bridge, store }),
    }),
    webhookDriver(store, webhookDrivers, demo, { policy: webhookPolicy, lookup: extras?.outboundWebhookLookup, timeoutMs: extras?.outboundWebhookTimeoutMs }),
  ]);
  store.validateExecutionEnvironment = (type, env) => drivers.require(type).validateStageEnvironment(env);
  const engine = new WorkflowEngine(store, bridge, agentBaseUrl, extras?.waitTimeoutMs, {
    drivers,
    readWebhookConfig: (id) => webhookDrivers.read(id),
    now: extras?.now, timerPollMs: extras?.timerPollMs, createConfirmDelaysMs: extras?.createConfirmDelaysMs, demo,
    onPaseoReconnect: () => observability.paseoReconnected(),
  });
  const outboundWebhooks = new OutboundWebhookDispatcher({
    store,
    secrets,
    demo,
    policy: webhookPolicy,
    knownSecrets: () => bridge.knownSecrets(),
    sender: extras?.outboundWebhookSender,
    lookup: extras?.outboundWebhookLookup,
    timeoutMs: extras?.outboundWebhookTimeoutMs,
    leaseMs: extras?.outboundWebhookLeaseMs,
    retryDelaysMs: extras?.outboundWebhookRetryDelaysMs,
    activeQueueLimit: extras?.outboundWebhookActiveQueueLimit,
    now: extras?.now,
  });
  const sessionWatches = new SessionWatchService({
    store,
    bridge,
    baseUrl: agentBaseUrl,
    demo,
    retryDelaysMs: extras?.sessionWatchRetryDelaysMs,
    now: extras?.now,
  });
  const storage = extras?.storage ?? createAttachmentStorage(env, dataDir);
  rememberAttachmentBackend(store.settings, storage.backend);
  void drainPendingAttachmentDeletes(store.collaboration, storage).catch((error: unknown) => {
    console.warn("[folio] 附件清理重试失败", error instanceof Error ? error.name : "error");
  });
  const sdkVersion = readInstalledSdkVersion();
  const appVersion = readAppVersion();
  const dictation = new DictationManager({ bridge, ...extras?.dictationOptions });
  const terminals = new WorkspaceTerminalManager(extras?.terminalOptions);
  terminals.addCleanupHook(
    bridge.onWorkflowConnectionState((connectionId, state) => {
      if (!state.ready) void terminals.invalidateConnection(connectionId);
    }),
  );
  terminals.addCleanupHook(
    store.onTaskChange((taskIds) => {
      for (const id of taskIds) {
        const task = store.tasks.getTask(id);
        void terminals.invalidateTaskRunDrift(id, task?.current_run_id ?? null);
      }
    }),
  );
  const options: FolioAppOptions = {
    store,
    bridge,
    secrets,
    webhookDrivers,
    demo,
    dataDirName: path.basename(dataDir),
    appVersion,
    sdkVersion,
    sdkPin: SDK_PIN,
    waitTimeoutMs: extras?.waitTimeoutMs,
    serveClient: extras?.serveClient,
    clientDir: extras?.serveClient ? path.resolve(import.meta.dirname, "../dist/client") : undefined,
    allowedHosts: config.allowedHosts,
    storage,
    engine,
    outboundWebhooks,
    sessionWatches,
    paseoWebBaseUrl: config.paseoWebBaseUrl,
    beforeShareWrite: extras?.beforeShareWrite,
    onPaseoWorkspaceLabelsSaved: () => workspaceLabelSync.reconcileAll(),
    timeoutDiagnosticTimeoutMs: extras?.timeoutDiagnosticTimeoutMs,
    permissionVerifyDelaysMs: extras?.permissionVerifyDelaysMs,
    dictation,
    terminals,
  };
  const app = createApp(options);
  const handleUpgrade = createWorkspaceTerminalUpgradeHandler(options, terminals);
  store.collaboration.settleInterruptedCommentNotifications();
  store.reclaimWalIfOversized({ force: true, ignoreThreshold: true });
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
    workspaceTitleSync,
    outboundWebhooks,
    sessionWatches,
    secrets,
    webhookDrivers,
    observability,
    dataDir,
    demo,
    handleUpgrade,
    closeUpgrades: () => terminals.closeUpgrades(),
    start: () => startFolio(bridge, engine, workspaceLabelSync, workspaceTitleSync, outboundWebhooks, sessionWatches),
    close: async () => {
      if (walMaintenanceTimer) clearInterval(walMaintenanceTimer);
      stopPassphraseObserver?.();
      await terminals.close();
      await sessionWatches.close();
      await outboundWebhooks.close();
      await engine.close();
      await workspaceTitleSync.close();
      await workspaceLabelSync.close();
      dictation.close();
      stopPendingAttachmentDeleteDrain(storage);
      await bridge.shutdown();
      stopWebhookCollection();
      store.optimizeStatistics("shutdown");
      observability.close();
      store.close();
    },
  };
}

async function startFolio(
  bridge: PaseoBridge,
  engine: WorkflowEngine,
  workspaceLabelSync: WorkspaceLabelSync,
  workspaceTitleSync: WorkspaceTitleSync,
  outboundWebhooks: OutboundWebhookDispatcher,
  sessionWatches: SessionWatchService,
): Promise<void> {
  try {
    await withTimeout(bridge.restoreWatches(), 15_000);
  } catch (error) {
    console.warn("[folio] 恢复 Paseo 连接未完成", error instanceof Error ? error.name : "error");
  }
  await engine.start();
  workspaceLabelSync.start();
  workspaceTitleSync.start();
  outboundWebhooks.start();
  sessionWatches.start();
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
