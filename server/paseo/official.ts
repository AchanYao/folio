import { createPaseoApi, type ConnectionState, type PaseoAgentTimelineHandle, type PaseoClient } from "@getpaseo/client";
import { AgentProviderSwitchError, DaemonClient, type DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import { CreationSubscribeResponseSchema } from "@getpaseo/protocol/messages";
import type { ModelCandidate, NormalizedAgent, RunStatus } from "@shared/dto/connection.js";
import { httpError } from "../errors.js";
import {
  IncompleteArchiveDirectory,
  type CatalogProject, type ClosedTurnInspection, type CreateAgentOptions,
  type CreatedAgent, type CreationInspectResult, type CreationLedgerSnapshot, type CreationPhase,
  type FinalActivity, type FastCapability, type HistoryAgentRecord,
  type MessageDeliveryCheck, type MessageDeliveryCheckOptions, type MessageDeliveryHostAnchor, type ParkedTurnHumanMessages, type PaseoCatalog,
  type PromptTurn, type ProviderSwitchCall, type SetWorkspaceLabelResult, type SetWorkspaceTitleResult,
  type SettledTurnIdentity, type SettledTurnUsageProof,
  type SwitchAgentModelOptions, type SwitchAgentProviderOptions,
  type TimelineExcerpt, type TimelineMessage, type WaitReceipt,
  type WorkspaceLabelsInspection, type WorkspaceLabelSpec, type WorkspaceTitleInspection,
} from "../domain/ports/paseo.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { explainConnectError, isCapabilityError, redactingLogger, type ExplainedError } from "./explain.js";
import { buildCatalogProviders } from "./catalog-profiles.js";
import {
  completeCatalogProjects,
  dedupeCatalogProjects,
  projectsFromWorkspaceEntries,
  workspacesFromProjects,
} from "./catalog-projects.js";
import { registerDaemonAccess, type DaemonControlAccess } from "./daemon-registry.js";
import { readFastCapability, type FastOptions, type FastSession } from "./fast-option.js";
import { ensureDefaultTaskDirectory } from "./default-task-dir.js";
import { daemonSupportsWorkspaceLabels, inspectDaemonWorkspaceLabels, setDaemonWorkspaceLabel } from "./workspace-labels.js";
import { inspectDaemonWorkspaceTitle, setDaemonWorkspaceTitle } from "./workspace-title.js";
import { updateDaemonAgentLabels } from "./agent-labels.js";
import { captureAgentHostAnchor, inspectAgentMessageDelivery } from "./message-delivery.js";
import { readParkedTurnHumanMessages } from "./parked-turn-proof.js";
import { mergePreservedAgentMetadata, normalizeAgent, type RawAgentProject, type RawAgentSnapshot } from "./normalize.js";
import { conversationMessages, inspectClosedTurnTail, takeConversationExcerpt, type TimelineExcerptLimits } from "./history-excerpt.js";
import { verifySettledTurnUsage } from "./settled-turn-usage.js";
import { readTimelineForTimeoutDiagnostic, type TimeoutDiagnosticTimelineProjection } from "./timeout-diagnostics.js";
import { createDaemonSchedule, daemonScheduleLogs, deleteDaemonSchedule, inspectDaemonSchedule, listDaemonSchedules, pauseDaemonSchedule, resumeDaemonSchedule, runDaemonScheduleOnce, updateDaemonSchedule, type ScheduleCreateInput, type ScheduleRecordRaw, type ScheduleRunOnceResult, type ScheduleRunRaw, type ScheduleUpdateInput } from "./schedule-session.js";
import { registerHumanPermissionClient } from "./human-permission-transport.js";

export type { CatalogProject, CreateAgentOptions, CreatedAgent, CreationLedgerSnapshot, HistoryAgentRecord, ProviderSwitchCall, WaitReceipt };
export { completeCatalogProjects, dedupeCatalogProjects, projectsFromWorkspaceEntries };

/**
 * Official-client adapter. Agent, catalog, and turn calls go through the public
 * `createPaseoApi` client. In-place model changes and cross-provider
 * continuation use `DaemonClient` from `@getpaseo/client/internal/daemon-client`
 * because `applyAgentConfig` and `switchAgentProvider` are not on the public
 * client. Creation-ledger reads use the same client: the public
 * API has no one-shot `creation.subscribe` query. Automation never approves
 * permissions; human-gated responses go through the isolated WeakMap channel.
 */
export type DeskConnectionState = { status: string; reason?: string; attempt?: number; epoch?: number };

export type DeskSession = FastSession & {
  connect(): Promise<void>;
  close(): Promise<void>;
  getConnectionState(): DeskConnectionState;
  getServerId?(): string | null;
  listAgents(options?: { includeBackground?: true; includeArchived?: true }): Promise<NormalizedAgent[]>;
  listHistoryAgents(options: { includeArchived: boolean; includeBackground: boolean; maxPages: number }): Promise<HistoryAgentListing>;
  readAgentTimelineExcerpt(agentId: string, limits?: TimelineExcerptLimits): Promise<TimelineExcerpt>;
  openAgentTimeline?(agentId: string): PaseoAgentTimelineHandle;
  readTimeoutDiagnosticTimeline?(agentId: string): Promise<TimeoutDiagnosticTimelineProjection | null>;
  archiveAgent(agentId: string): Promise<{ archivedAt: string }>;
  archiveWorkspace(workspaceId: string): Promise<{ workspaceId: string; archivedAt: string | null; error: string | null }>;
  subscribeAgents(
    onAgents: (agents: NormalizedAgent[], complete?: boolean) => void,
    onSubscription: (phase: "healthy" | "error", warning?: string) => void,
  ): Promise<() => Promise<void>>;
  refreshAgent(agentId: string): Promise<NormalizedAgent | null>;
  openingPrompt(agentId: string, snapshot: NormalizedAgent): Promise<{ messageId: string | null } | null>;
  parkedTurnHumanMessages?(agentId: string, snapshot: NormalizedAgent): Promise<ParkedTurnHumanMessages | null>;
  inspectClosedTurn(agentId: string, snapshot: NormalizedAgent): Promise<ClosedTurnInspection>;
  verifySettledTurnUsage(agentId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity): Promise<SettledTurnUsageProof>;
  matchPromptTurn(agentId: string, messageId: string, expected: PromptTurn): Promise<string | null>;
  send(agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }): Promise<void>;
  captureHostAnchor?(agentId: string): Promise<MessageDeliveryHostAnchor | null>; inspectMessageDelivery?(agentId: string, options: MessageDeliveryCheckOptions): Promise<MessageDeliveryCheck>;
  waitForFinish(agentId: string, timeoutMs: number): Promise<WaitReceipt>;
  createAgent(options: CreateAgentOptions, fastOptions?: FastOptions): Promise<CreatedAgent>;
  /**
   * One-shot read of the host's creation ledger. `{ supported: false }` means
   * the host has no ledger. A thrown `not_live` / `unknown` is not "never created".
   */
  inspectCreationLive(idempotencyKey: string, expectedServerId: string | null): Promise<CreationInspectResult>;
  switchAgentModel(agentId: string, options: SwitchAgentModelOptions, fastOptions?: FastOptions): Promise<void>;
  /** `true` when the connected host advertises it, `false` when it does not, `null` before the handshake. */
  providerSwitching(): boolean | null;
  supportsNonAgentMessageQueue?(): boolean | null;
  switchAgentProvider(agentId: string, options: SwitchAgentProviderOptions, fastOptions?: FastOptions): Promise<ProviderSwitchCall>;
  supportsWorkspaceLabels(): boolean | null;
  inspectWorkspaceLabels(workspaceId: string): Promise<WorkspaceLabelsInspection>;
  setWorkspaceLabel(workspaceId: string, label: WorkspaceLabelSpec, assigned: boolean): Promise<SetWorkspaceLabelResult>;
  inspectWorkspaceTitle(workspaceId: string): Promise<WorkspaceTitleInspection>;
  setWorkspaceTitle(workspaceId: string, title: string): Promise<SetWorkspaceTitleResult>;
  listCatalog(): Promise<PaseoCatalog>;
  listCatalogProjects?(): Promise<CatalogProject[]>;
  ensureDefaultTaskDirectory?(): Promise<string | null>;
  getBranchSuggestions(options: { cwd: string; limit: number }): Promise<BranchSuggestions>;
  compatWarning: string | null;
  compatWarningError?: ExplainedError | null;
  listSchedules(): Promise<ScheduleRecordRaw[]>;
  inspectSchedule(scheduleId: string): Promise<ScheduleRecordRaw>;
  scheduleLogs(scheduleId: string): Promise<ScheduleRunRaw[]>;
  createSchedule(input: ScheduleCreateInput): Promise<ScheduleRecordRaw>;
  updateSchedule(scheduleId: string, input: ScheduleUpdateInput): Promise<ScheduleRecordRaw>;
  pauseSchedule(scheduleId: string): Promise<ScheduleRecordRaw>;
  resumeSchedule(scheduleId: string): Promise<ScheduleRecordRaw>;
  runScheduleOnce(scheduleId: string): Promise<ScheduleRunOnceResult>;
  deleteSchedule(scheduleId: string): Promise<void>;
};

export type HistoryAgentListing = { agents: HistoryAgentRecord[]; truncated: boolean };

export type { TimelineExcerptLimits };

type BranchDetail = {
  name: string;
  committerDate: number;
  hasLocal?: boolean;
  hasRemote?: boolean;
  localAhead?: number;
  localBehind?: number;
};

export type BranchSuggestions = {
  branches: string[];
  branchDetails?: BranchDetail[];
  error: string | null;
};

export type OpenConfig = {
  url: string;
  password?: string;
  clientId: string;
  connectTimeoutMs?: number;
  reconnect?: boolean;
  e2ee?: {
    enabled: true;
    daemonPublicKeyB64: string;
    minimumMode?: "protected";
  };
};

export function officialClientConfig(config: OpenConfig) {
  return {
    url: config.url,
    password: config.password,
    clientId: config.clientId,
    connectTimeoutMs: config.connectTimeoutMs ?? 8_000,
    reconnect: {
      enabled: config.reconnect !== false,
      baseDelayMs: 400,
      maxDelayMs: 8_000,
    },
    logger: redactingLogger(),
    ...(config.e2ee
      ? {
          e2ee: {
            enabled: true as const,
            daemonPublicKeyB64: config.e2ee.daemonPublicKeyB64,
            ...(config.e2ee.minimumMode ? { minimumMode: config.e2ee.minimumMode } : {}),
          },
        }
      : {}),
  };
}

export function openLiveSession(config: OpenConfig): DeskSession {
  const daemon = new DaemonClient({
    ...(officialClientConfig(config) as DaemonClientConfig),
    clientType: "cli",
  });
  const api = createPaseoApi(daemon);
  const client = {
    ...api,
    connect: () => daemon.connect(),
    close: async () => {
      try {
        await api.dispose();
      } finally {
        await daemon.close();
      }
    },
    ensureConnected: () => daemon.ensureConnected(),
    getConnectionState: () => daemon.getConnectionState(),
  } as PaseoClient;
  return new OfficialSession(client, daemon, config.connectTimeoutMs ?? 8_000);
}

type DirectoryEntry = {
  agent: RawAgentSnapshot;
  project?: RawAgentProject | null;
};
type DirectoryPage = {
  entries: DirectoryEntry[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
  subscription?: {
    subscribe(observer: {
      snapshot(snapshot: DirectoryPage): void;
      update(message: { type: string; payload?: { kind?: string; agent?: RawAgentSnapshot; agentId?: string } }): void;
      error?(error: unknown): void;
    }): () => void;
    release(): Promise<void>;
  };
};

export class OfficialSession implements DeskSession {
  compatWarning: string | null = null;
  compatWarningError: ExplainedError | null = null;
  private includeBackground = true;
  private connectionSample: ConnectionState | undefined;
  private connectionEpoch = 0;

  constructor(
    private client: PaseoClient,
    private daemon: DaemonClient | null = null,
    private connectTimeoutMs = 8_000,
  ) {
    registerHumanPermissionClient(this, client);
    if (daemon) registerDaemonAccess(this, createOfficialDaemonAccess(daemon));
  }

  async connect(): Promise<void> {
    const pending = this.client.connect();
    pending.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Connection timed out")), this.connectTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    return this.client.close();
  }

  getConnectionState(): DeskConnectionState {
    // The SDK replaces the state object at each transition. A different
    // connected sample still invalidates in-flight reads if polling missed the gap.
    const state = this.client.getConnectionState();
    if (state !== this.connectionSample) {
      this.connectionSample = state;
      this.connectionEpoch += 1;
    }
    return { ...state, epoch: this.connectionEpoch };
  }

  getServerId(): string | null {
    const id = this.daemon?.getLastServerInfoMessage()?.serverId ?? "";
    const trimmed = id.trim();
    return trimmed || null;
  }

  async listAgents(options?: { includeBackground?: true; includeArchived?: true }): Promise<NormalizedAgent[]> {
    if (options?.includeArchived === true) {
      // One complete page, including archived agents. A partial catalog cannot prove a miss.
      const limit = 200;
      const page = await this.client.agents.list({
        filter: { includeArchived: true, includeBackground: true },
        page: { limit },
      });
      if (!Array.isArray(page.entries) || page.entries.length > limit || page.pageInfo?.hasMore !== false
        || page.pageInfo.nextCursor !== null || page.pageInfo.prevCursor !== null) {
        throw new IncompleteArchiveDirectory();
      }
      return pageToAgents(page);
    }
    if (options?.includeBackground !== true) return this.readPages();

    // Require one complete reply from the public directory, not a union of
    // mutable pages. Even a complete reply only covers directory-visible Agents.
    const limit = 200;
    const page = await this.client.agents.list({
      filter: { includeArchived: false, includeBackground: true },
      page: { limit },
    });
    if (!Array.isArray(page.entries) || page.entries.length > limit || page.pageInfo?.hasMore !== false
      || page.pageInfo.nextCursor !== null || page.pageInfo.prevCursor !== null) {
      throw new IncompleteArchiveDirectory();
    }
    return pageToAgents(page);
  }

  async listHistoryAgents(options: { includeArchived: boolean; includeBackground: boolean; maxPages: number }): Promise<HistoryAgentListing> {
    const maxPages = Math.min(5, Math.max(1, Math.floor(options.maxPages) || 1));
    const agents: HistoryAgentRecord[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const page = await this.client.agents.list({
        filter: {
          ...(options.includeArchived ? { includeArchived: true } : {}),
          ...(options.includeBackground ? { includeBackground: true } : {}),
        },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      }) as DirectoryPage;
      if (!Array.isArray(page.entries)) throw new IncompleteArchiveDirectory();
      const batch = page.entries.slice(0, 200);
      for (const entry of batch) {
        const name = entry.project?.projectName?.trim() || null;
        const root = entry.project?.checkout?.mainRepoRoot?.trim() || null;
        agents.push({
          agent: normalizeAgent(entry.agent, entry.project),
          project: entry.project ? { projectName: name, rootPath: root } : null,
        });
      }
      const next = page.pageInfo?.nextCursor ?? null;
      const hasMore = page.pageInfo?.hasMore === true;
      const oversized = batch.length < page.entries.length;
      // A further page with no cursor cannot be fetched. Treat it as incomplete, not as the end.
      if (!hasMore || !next) return { agents, truncated: oversized || hasMore };
      if (pageIndex === maxPages - 1) return { agents, truncated: true };
      cursor = next;
    }
    return { agents, truncated: true };
  }

  async readAgentTimelineExcerpt(agentId: string, limits: TimelineExcerptLimits = {}): Promise<TimelineExcerpt> {
    const maxPages = Math.min(4, Math.max(1, Math.floor(limits.maxPages ?? 4) || 1));
    const handle = this.client.agents.ref(agentId);
    let cursor: { epoch: string; seq: number } | undefined;
    const pages: TimelineMessage[][] = [];
    let agent: NormalizedAgent | null = null;
    let truncated = false;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const page = await handle.timeline.refetch({
        direction: pageIndex === 0 ? "tail" : "before",
        limit: 32,
        wholeTurns: true,
        ...(cursor ? { cursor } : {}),
      });
      if (page.agentId !== agentId || !page.agent || page.agent.id !== agentId) {
        throw Object.assign(new Error("会话不存在。"), { code: "not_found" });
      }
      if (pageIndex === 0) agent = normalizeAgent(page.agent);
      if (page.gap || page.staleCursor) truncated = true;
      pages.push(conversationMessages(page.entries));
      if (!page.hasOlder || !page.startCursor || page.gap || page.staleCursor) break;
      if (pageIndex === maxPages - 1) {
        truncated = true;
        break;
      }
      cursor = page.startCursor;
    }
    if (!agent) throw Object.assign(new Error("会话不存在。"), { code: "not_found" });
    const taken = takeConversationExcerpt(pages.reverse().flat(), limits);
    return { agent, entries: taken.entries, truncated: truncated || taken.truncated };
  }

  async archiveAgent(agentId: string) {
    return this.client.agents.ref(agentId).archive();
  }
  openAgentTimeline(agentId: string): PaseoAgentTimelineHandle { return this.client.agents.ref(agentId).timeline; }

  async archiveWorkspace(workspaceId: string) {
    return this.client.workspaces.archive(workspaceId);
  }

  async subscribeAgents(onAgents: (agents: NormalizedAgent[], complete?: boolean) => void, onSubscription: (phase: "healthy" | "error", warning?: string) => void): Promise<() => Promise<void>> {
    let page: DirectoryPage;
    try {
      page = await this.readSubscribed(true);
    } catch (error) {
      if (!isCapabilityError(error)) throw error;
      const explained = explainConnectError(error);
      this.compatWarningError = explained;
      this.compatWarning = explained.hint;
      this.includeBackground = false;
      page = await this.readSubscribed(false);
    }
    const map = new Map(pageToAgents(page).map((agent) => [agent.id, agent]));
    const extras = await this.readRemaining(page, map);
    for (const agent of extras) map.set(agent.id, agent);
    onAgents([...map.values()]);
    onSubscription("healthy", this.compatWarning ?? undefined);
    const subscription = page.subscription;
    if (!subscription) return async () => {};
    subscription.subscribe({
      snapshot: (snapshot) => {
        const next = new Map<string, NormalizedAgent>();
        for (const agent of pageToAgents(snapshot)) next.set(agent.id, agent);
        if (snapshot.pageInfo?.hasMore) {
          for (const [id, agent] of map) if (!next.has(id)) next.set(id, agent);
        }
        map.clear();
        for (const [id, agent] of next) map.set(id, agent);
        onAgents([...map.values()]);
        onSubscription("healthy", this.compatWarning ?? undefined);
      },
      update: (message) => {
        if (message.type !== "agent_update" || !message.payload) return;
        if (message.payload.kind === "upsert" && message.payload.agent) {
          const agent = mergePreservedAgentMetadata(map.get(message.payload.agent.id), normalizeAgent(message.payload.agent));
          map.set(agent.id, agent);
        } else if (message.payload.kind === "remove" && message.payload.agentId) {
          map.delete(message.payload.agentId);
        } else {
          return;
        }
        onAgents([...map.values()], false);
      },
      error: () => onSubscription("error"),
    });
    return async () => {
      await subscription.release();
    };
  }

  async refreshAgent(agentId: string): Promise<NormalizedAgent | null> {
    // Public handle refresh issues a daemon `fetch_agent_request`; it never
    // falls back to the client's last snapshot. `null` means the daemon does
    // not have this agent, not that this adapter lacks a cached copy.
    const handle = this.client.agents.ref(agentId);
    const result = await handle.refresh();
    if (!result) return null;
    return normalizeAgent(result.agent as RawAgentSnapshot, result.project as RawAgentProject | null);
  }

  async openingPrompt(agentId: string, snapshot: NormalizedAgent): Promise<{ messageId: string | null } | null> {
    // This reads only turn provenance for the observed snapshot; no transcript is stored or returned to Folio users.
    const page = await this.client.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true });
    const raw = page.agent;
    if (page.agentId !== agentId || raw?.id !== agentId || raw.archivedAt || page.hasNewer || page.gap || page.staleCursor) return null;
    const agent = normalizeAgent(raw);
    const activeTurn = agent.activeTurn?.turnId ?? null;
    if (agent.status !== snapshot.status || agent.updatedAt !== snapshot.updatedAt
      || activeTurn !== (snapshot.activeTurn?.turnId ?? null)
      || agent.pendingPermissions.length !== snapshot.pendingPermissions.length
      || agent.pendingPermissions.some((permission, index) => permission.id !== snapshot.pendingPermissions[index]?.id)) return null;
    // During startup a running snapshot may not carry a turn ID yet. Its tail can still describe the previous turn.
    let turnId = activeTurn;
    if (!turnId && (agent.status === "error" || agent.status === "idle")) {
      for (let index = page.entries.length - 1; index >= 0; index--) {
        const entry = page.entries[index]!;
        if (entry.turnId) turnId ??= entry.turnId;
        if (entry.item.type !== "user_message") continue;
        // An unadmitted prompt has no turn ID; the tail cannot attribute an error to a different turn.
        if (!entry.turnId || entry.turnId !== turnId) return null;
        break;
      }
    }
    if (!turnId) return null;
    const opener = page.entries.find((entry) => entry.turnId === turnId);
    return opener?.item.type === "user_message" ? { messageId: opener.item.clientMessageId ?? null } : null;
  }

  inspectClosedTurn(agentId: string, snapshot: NormalizedAgent): Promise<ClosedTurnInspection> { return inspectClosedTurnTail(this.client.agents.ref(agentId).timeline, agentId, snapshot); }
  parkedTurnHumanMessages(agentId: string, snapshot: NormalizedAgent): Promise<ParkedTurnHumanMessages | null> { return readParkedTurnHumanMessages(this.client, agentId, snapshot); }
  verifySettledTurnUsage(agentId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity): Promise<SettledTurnUsageProof> { return verifySettledTurnUsage(this.client.agents.ref(agentId).timeline, agentId, snapshot, identity); }
  readTimeoutDiagnosticTimeline(agentId: string): Promise<TimeoutDiagnosticTimelineProjection | null> { return readTimelineForTimeoutDiagnostic(this.client.agents.ref(agentId).timeline, agentId); }

  async matchPromptTurn(agentId: string, messageId: string, expected: PromptTurn): Promise<string | null> {
    // A reused dispatch can sit behind later human turns. Walk the public timeline
    // backward until that message is admitted, the pre-reuse turn appears, or the
    // page bound is exhausted. 16 tail pages cover a few hundred entries.
    const handle = this.client.agents.ref(agentId);
    let cursor: { epoch: string; seq: number } | undefined;
    let latestTurn: string | null = null;
    for (let pageIndex = 0; pageIndex < 16; pageIndex++) {
      const page = await handle.timeline.refetch({
        direction: pageIndex === 0 ? "tail" : "before",
        limit: 32,
        wholeTurns: true,
        ...(cursor ? { cursor } : {}),
      });
      const raw = page.agent;
      if (page.agentId !== agentId || raw?.id !== agentId || raw.archivedAt || page.gap || page.staleCursor) return null;
      if (pageIndex === 0 && page.hasNewer) return null;
      if (expected.kind === "active") {
        return raw.status === "running" && raw.activeTurn?.turnId === expected.turnId
          && page.entries.some(({ item, turnId }) => turnId === expected.turnId
            && item.type === "user_message" && item.clientMessageId === messageId) ? expected.turnId : null;
      }
      if (pageIndex === 0) {
        const agent = normalizeAgent(raw);
        const seen = expected.snapshot;
        const activeTurn = agent.activeTurn?.turnId ?? null;
        if (agent.status !== seen.status || agent.updatedAt !== seen.updatedAt || agent.lastError !== seen.lastError
          || activeTurn !== (seen.activeTurn?.turnId ?? null) || agent.pendingPermissions.length !== seen.pendingPermissions.length
          || agent.pendingPermissions.some((permission, index) => permission.id !== seen.pendingPermissions[index]?.id)) return null;
        latestTurn = activeTurn;
      }
      for (let index = page.entries.length - 1; index >= 0; index--) {
        const { item, turnId } = page.entries[index]!;
        if (turnId && turnId === expected.previousTurnId) return null;
        if (pageIndex === 0 && turnId) latestTurn ??= turnId;
        if (item.type !== "user_message" || item.clientMessageId !== messageId || !turnId || turnId === expected.previousTurnId) continue;
        return latestTurn && latestTurn !== expected.previousTurnId ? latestTurn : turnId;
      }
      if (!page.hasOlder || !page.startCursor) return null;
      cursor = page.startCursor;
    }
    return null;
  }

  async send(agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }): Promise<void> {
    await this.client.agents.ref(agentId).send(text, { messageId: options.messageId, activeTurnBehavior: options.activeTurnBehavior });
  }
  captureHostAnchor(agentId: string) { return captureAgentHostAnchor(this.client, agentId); }
  inspectMessageDelivery(agentId: string, options: MessageDeliveryCheckOptions) { return inspectAgentMessageDelivery(this.client, agentId, options); }

  async waitForFinish(agentId: string, timeoutMs: number) {
    const handle = this.client.agents.ref(agentId);
    const result = await handle.waitForFinish(timeoutMs);
    return finishFromWait(result);
  }

  async createAgent(options: CreateAgentOptions, fastOptions?: FastOptions): Promise<CreatedAgent> {
    if (options.workspaceId && options.worktree) throw new Error("workspaceId 和 worktree 不能同时使用。");
    const config = {
      provider: options.provider,
      ...(options.modeId ? { modeId: options.modeId } : {}),
      ...(options.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
      ...(fastOptions ? { options: fastOptions } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers as NonNullable<Parameters<PaseoClient["agents"]["create"]>[0]["config"]["mcpServers"]> } : {}),
      ...(options.toolPolicy ? { toolPolicy: options.toolPolicy as NonNullable<Parameters<PaseoClient["agents"]["create"]>[0]["config"]["toolPolicy"]> } : {}),
    };
    const shared = {
      idempotencyKey: options.idempotencyKey,
      config,
      title: options.title,
      prompt: options.prompt,
      env: options.env,
      labels: options.labels,
    };
    const handle = options.workspaceId
      ? await this.client.workspaces.ref(options.workspaceId).agents.create(shared)
      : await this.client.agents.create({
          ...shared,
          cwd: options.cwd,
          ...(options.worktree ? { worktree: options.worktree } : {}),
        });
    const snap = handle.current();
    return {
      agentId: handle.id,
      title: snap?.title ?? options.title,
      status: String(handle.status ?? snap?.status ?? "unknown"),
      workspaceId: handle.workspaceId ?? snap?.workspaceId ?? null,
      cwd: handle.cwd ?? snap?.cwd ?? options.cwd ?? null,
    };
  }

  async inspectCreationLive(idempotencyKey: string, expectedServerId: string | null): Promise<CreationInspectResult> {
    if (this.getConnectionState().status !== "connected" || !this.daemon) {
      throw Object.assign(new Error("这条连接当前不是实时的，没有核对创建账本。"), { code: "not_live" as const });
    }
    const features = this.daemon.getLastServerInfoMessage()?.features;
    if (features?.creationLifecycle !== true) return { supported: false };
    const liveServerId = this.getServerId();
    if (!liveServerId) {
      throw Object.assign(new Error("无法确认宿主机身份，创建结果未知。"), { code: "unknown" as const });
    }
    const expected = expectedServerId?.trim() ?? "";
    if (expected && expected !== liveServerId) {
      throw Object.assign(new Error("连接端点已变更，无法核对创建账本。"), { code: "not_live" as const });
    }
    let payload: unknown;
    try {
      payload = await (this.daemon as unknown as CreationSubscribeCaller).sendCorrelatedSessionRequest({
        message: {
          type: "creation.subscribe.request",
          kind: "agent",
          idempotencyKey,
          subscribe: false,
        },
        responseType: "creation.subscribe.response",
        timeout: this.connectTimeoutMs,
      });
    } catch (error) {
      const code = commandFailureKind(error) === "not_sent" ? "not_live" : "unknown";
      const message = error instanceof Error ? error.message : "创建账本查询失败。";
      throw Object.assign(error instanceof Error ? error : new Error(message), { code });
    }
    if (this.getConnectionState().status !== "connected") {
      throw Object.assign(new Error("核对创建账本期间连接已断开，结果未知。"), { code: "unknown" as const });
    }
    const parsed = CreationSubscribeResponseSchema.safeParse({ type: "creation.subscribe.response", payload });
    if (!parsed.success) {
      throw Object.assign(new Error("创建账本响应无法校验。"), { code: "unknown" as const });
    }
    const body = parsed.data.payload;
    return {
      supported: true,
      snapshot: body.snapshot ? ledgerSnapshot(body.snapshot, idempotencyKey) : null,
      error: body.error,
    };
  }

  async switchAgentModel(agentId: string, options: SwitchAgentModelOptions, fastOptions?: FastOptions): Promise<void> {
    const modelId = modelIdOf(options.provider);
    const daemon = this.daemon;
    if (!daemon) throw new Error("这条连接不能切换模型。");
    if (fastOptions && Object.values(fastOptions).includes(null) && !daemon.getLastServerInfoMessage()?.features?.providerOptionControls) throw new Error("Paseo 不支持移除 Fast 覆盖。");
    const config = { ...runtimeAgentConfig(options, modelId), ...(fastOptions ? { options: fastOptions } : {}) };
    try {
      await daemon.applyAgentConfig(agentId, config, fastOptions ? { expectedProvider: options.provider.split("/", 1)[0]! } : undefined);
      return;
    } catch (error) {
      if (fastOptions || commandFailureKind(error) !== "rejected") throw error;
      await daemon.setAgentModel(agentId, modelId);
      if (config.thinkingOptionId) await daemon.setAgentThinkingOption(agentId, config.thinkingOptionId);
      if (config.modeId) await daemon.setAgentMode(agentId, config.modeId);
    }
  }

  providerSwitching(): boolean | null {
    if (this.getConnectionState().status !== "connected" || !this.daemon) return null;
    const info = this.daemon.getLastServerInfoMessage();
    if (!info) return null;
    return info.features?.providerSwitching === true;
  }
  supportsNonAgentMessageQueue(): boolean | null {
    if (this.getConnectionState().status !== "connected" || !this.daemon) return null;
    const info = this.daemon.getLastServerInfoMessage();
    if (!info) return null;
    return info.features?.nonAgentMessageQueue === true;
  }
  supportsWorkspaceLabels(): boolean | null { return daemonSupportsWorkspaceLabels(this.getConnectionState().status === "connected", this.daemon); }
  inspectWorkspaceLabels(workspaceId: string): Promise<WorkspaceLabelsInspection> { return inspectDaemonWorkspaceLabels(this.getConnectionState().status === "connected", this.daemon, workspaceId); }
  setWorkspaceLabel(workspaceId: string, label: WorkspaceLabelSpec, assigned: boolean): Promise<SetWorkspaceLabelResult> { return setDaemonWorkspaceLabel(this.getConnectionState().status === "connected", this.daemon, workspaceId, label, assigned); }
  inspectWorkspaceTitle(workspaceId: string): Promise<WorkspaceTitleInspection> { return inspectDaemonWorkspaceTitle(this.getConnectionState().status === "connected", this.daemon, workspaceId); }
  setWorkspaceTitle(workspaceId: string, title: string): Promise<SetWorkspaceTitleResult> { return setDaemonWorkspaceTitle(this.getConnectionState().status === "connected", this.daemon, workspaceId, title); }
  updateAgentLabels(agentId: string, labels: Record<string, string>): Promise<void> { return updateDaemonAgentLabels(this.getConnectionState().status === "connected", this.daemon, agentId, labels); }

  async switchAgentProvider(agentId: string, options: SwitchAgentProviderOptions, fastOptions?: FastOptions): Promise<ProviderSwitchCall> {
    const daemon = this.daemon;
    if (!daemon || this.getConnectionState().status !== "connected") {
      throw Object.assign(new Error("这条连接当前不是实时的，原对话切换没有发送。"), { code: "not_live" as const });
    }
    if (this.providerSwitching() !== true) {
      throw Object.assign(new Error("当前 Paseo 不支持在原对话切换提供方，没有发送。"), { code: "not_live" as const });
    }
    const model = modelIdOf(options.provider);
    const provider = options.provider.split("/")[0] || options.provider;
    try {
      const result = await daemon.switchAgentProvider(agentId, {
        provider,
        ...(model ? { model } : {}),
        ...(options.modeId ? { modeId: options.modeId } : {}),
        ...(options.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
        ...(fastOptions ? { providerOptions: fastOptions } : {}),
        text: options.text,
        messageId: options.messageId,
      });
      return {
        accepted: true,
        agent: result.agent ? normalizeAgent(result.agent) : null,
        deliveryStatus: result.deliveryStatus ?? null,
      };
    } catch (error) {
      if (error instanceof AgentProviderSwitchError) {
        return {
          accepted: false,
          reason: error.message,
          agent: error.agent ? normalizeAgent(error.agent) : null,
        };
      }
      throw error;
    }
  }

  candidateFastCapability(candidate: ModelCandidate, cwd?: string): Promise<FastCapability> { return readFastCapability(this.client, candidate, cwd); }

  async listCatalog(): Promise<PaseoCatalog> {
    const [{ providers, profiles }, projects] = await Promise.all([
      buildCatalogProviders(this.client),
      this.catalogProjects(),
    ]);
    return {
      providers,
      ...(profiles !== undefined ? { profiles } : {}),
      projects,
      workspaces: workspacesFromProjects(projects),
    };
  }

  listCatalogProjects(): Promise<CatalogProject[]> {
    return this.catalogProjects();
  }

  async ensureDefaultTaskDirectory(): Promise<string | null> {
    return this.getConnectionState().status === "connected" && this.daemon ? ensureDefaultTaskDirectory(this.daemon) : null;
  }

  async getBranchSuggestions(options: { cwd: string; limit: number }): Promise<BranchSuggestions> {
    if (!this.daemon) throw httpError(502, "paseo_unavailable", "paseo.branches_unavailable");
    const payload = await this.daemon.getBranchSuggestions({ cwd: options.cwd, limit: options.limit });
    return {
      branches: payload.branches,
      ...(payload.branchDetails !== undefined ? { branchDetails: payload.branchDetails } : {}),
      error: payload.error,
    };
  }

  listSchedules(): Promise<ScheduleRecordRaw[]> {
    return listDaemonSchedules(this.daemon);
  }

  inspectSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    return inspectDaemonSchedule(this.daemon, scheduleId);
  }

  scheduleLogs(scheduleId: string): Promise<ScheduleRunRaw[]> {
    return daemonScheduleLogs(this.daemon, scheduleId);
  }

  createSchedule(input: ScheduleCreateInput): Promise<ScheduleRecordRaw> {
    return createDaemonSchedule(this.daemon, input);
  }

  updateSchedule(scheduleId: string, input: ScheduleUpdateInput): Promise<ScheduleRecordRaw> {
    return updateDaemonSchedule(this.daemon, scheduleId, input);
  }

  pauseSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    return pauseDaemonSchedule(this.daemon, scheduleId);
  }

  resumeSchedule(scheduleId: string): Promise<ScheduleRecordRaw> {
    return resumeDaemonSchedule(this.daemon, scheduleId);
  }

  runScheduleOnce(scheduleId: string): Promise<ScheduleRunOnceResult> {
    return runDaemonScheduleOnce(this.daemon, scheduleId);
  }

  deleteSchedule(scheduleId: string): Promise<void> {
    return deleteDaemonSchedule(this.daemon, scheduleId);
  }

  private async catalogProjects(): Promise<CatalogProject[]> {
    let listed: CatalogProject[];
    try {
      const result = await this.client.projects.list();
      listed = dedupeCatalogProjects(result.projects.map((project) => ({
        id: project.projectId,
        name: project.projectCustomName?.trim() || project.projectDisplayName,
        rootPath: project.projectRootPath,
        kind: project.projectKind,
        custom: Boolean(project.projectCustomName?.trim()),
      })));
    } catch {
      listed = [];
    }
    if (listed.length > 0) return listed;
    const workspaces = await this.client.workspaces.list();
    return projectsFromWorkspaceEntries(workspaces.entries);
  }

  private async readPages(): Promise<NormalizedAgent[]> {
    const map = new Map<string, NormalizedAgent>();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
      const page = (await this.client.agents.list({
        filter: { includeArchived: false },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      })) as DirectoryPage;
      for (const agent of pageToAgents(page)) map.set(agent.id, agent);
      if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
      cursor = page.pageInfo.nextCursor;
    }
    return [...map.values()];
  }

  private async readSubscribed(includeBackground: boolean): Promise<DirectoryPage> {
    return (await this.client.agents.list({
      filter: { includeArchived: false, ...(includeBackground ? { includeBackground: true } : {}) },
      page: { limit: 200 },
      subscribe: {},
    })) as DirectoryPage;
  }

  private async readRemaining(first: DirectoryPage, existing: Map<string, NormalizedAgent>): Promise<NormalizedAgent[]> {
    const found: NormalizedAgent[] = [];
    let cursor = first.pageInfo?.nextCursor;
    let hasMore = Boolean(first.pageInfo?.hasMore && cursor);
    for (let pageIndex = 0; hasMore && pageIndex < 4; pageIndex += 1) {
      const page = (await this.client.agents.list({
        filter: {
          includeArchived: false,
          ...(this.includeBackground ? { includeBackground: true } : {}),
        },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      })) as DirectoryPage;
      for (const agent of pageToAgents(page)) {
        if (!existing.has(agent.id)) found.push(agent);
      }
      hasMore = Boolean(page.pageInfo?.hasMore && page.pageInfo.nextCursor);
      cursor = page.pageInfo?.nextCursor ?? null;
    }
    return found;
  }
}

type CreationSubscribeCaller = {
  sendCorrelatedSessionRequest(params: {
    message: {
      type: "creation.subscribe.request";
      kind: "agent";
      idempotencyKey: string;
      subscribe: false;
    };
    responseType: "creation.subscribe.response";
    timeout?: number;
  }): Promise<unknown>;
};

function ledgerSnapshot(
  snapshot: {
    kind: string;
    idempotencyKey: string;
    revision: number;
    phase: CreationPhase;
    workspaceId: string | null;
    agentId: string | null;
    error: string | null;
    outcomeUnknown?: boolean;
  },
  idempotencyKey: string,
): CreationLedgerSnapshot {
  if (snapshot.kind !== "agent" || snapshot.idempotencyKey !== idempotencyKey) {
    throw Object.assign(new Error("创建账本与这次查询不一致。"), { code: "unknown" as const });
  }
  return {
    kind: "agent",
    idempotencyKey: snapshot.idempotencyKey,
    revision: snapshot.revision,
    phase: snapshot.phase,
    workspaceId: snapshot.workspaceId,
    agentId: snapshot.agentId,
    error: snapshot.error,
    outcomeUnknown: snapshot.outcomeUnknown === true,
  };
}

function pageToAgents(page: Pick<DirectoryPage, "entries">): NormalizedAgent[] {
  return (page.entries ?? []).map((entry) => normalizeAgent(entry.agent, entry.project));
}

function modelIdOf(provider: string): string | null {
  const separator = provider.indexOf("/");
  if (separator <= 0 || separator === provider.length - 1) return provider || null;
  return provider.slice(separator + 1);
}

function createOfficialDaemonAccess(daemon: DaemonClient): DaemonControlAccess {
  return {
    getServerInfoFeatures: () => {
      const info = daemon.getLastServerInfoMessage();
      const f = info?.features;
      const v = info?.capabilities?.voice;
      return {
        unarchiveAgent: f?.unarchiveAgent === true,
        uploadedImageAttachments: f?.uploadedImageAttachments === true,
        agentConfigApply: f?.agentConfigApply === true,
        providerSwitching: f?.providerSwitching === true,
        nonAgentMessageQueue: f?.nonAgentMessageQueue === true,
        timelineRewindOperations: f?.timelineRewindOperations === true,
        providerSubagents: f?.providerSubagents === true,
        workspaceArchiveWarnings: f?.workspaceArchiveWarnings === true,
        workspaceArchiveUndo: f?.workspaceArchiveUndo === true,
        workspaceRecovery: f?.workspaceRecovery === true,
        agentForkContext: f?.agentForkContext === true,
        dictation: v?.dictation?.enabled === true,
        dictationReason: v?.dictation?.reason?.trim() || null,
        realtimeVoice: v?.voice?.enabled === true,
        realtimeVoiceReason: v?.voice?.reason?.trim() || null,
        workspaceTerminals: f?.workspaceTerminals === true,
      };
    },
    fetchWorkspaces: (options) => daemon.fetchWorkspaces(options),
    findWorkspace: (workspaceId) => daemon.findWorkspace(workspaceId),
    createWorkspace: (input) => daemon.createWorkspace(input),
    setWorkspaceTitle: (workspaceId, title) => daemon.setWorkspaceTitle(workspaceId, title),
    inspectWorkspaceArchive: (workspaceIds) => daemon.inspectWorkspaceArchive(workspaceIds),
    archiveWorkspace: (workspaceId) => daemon.archiveWorkspace(workspaceId),
    undoWorkspaceArchive: (workspaceId) => daemon.undoWorkspaceArchive(workspaceId),
    inspectWorkspaceRecovery: (workspaceId) => daemon.inspectWorkspaceRecovery(workspaceId),
    restoreWorkspace: (workspaceId) => daemon.restoreWorkspace(workspaceId),
    getDirectorySuggestions: (options) => daemon.getDirectorySuggestions(options),
    getBranchSuggestions: (options) => daemon.getBranchSuggestions(options),
    fetchAgent: async (agentId) => {
      const res = await daemon.fetchAgent(agentId);
      return res ? { agent: res.agent as unknown as RawAgentSnapshot, project: res.project as unknown as RawAgentProject | null } : null;
    },
    createAgent: async (options) => (await daemon.createAgent(options)) as unknown as RawAgentSnapshot,
    unarchiveAgent: (agentId) => daemon.unarchiveAgent(agentId),
    refreshAgent: (agentId) => daemon.refreshAgent(agentId),
    sendMessage: (agentId, text, options) => daemon.sendMessage(agentId, text, options),
    cancelAgent: (agentId) => daemon.cancelAgent(agentId),
    listAgentQueue: (agentId) => daemon.listAgentQueue(agentId),
    withdrawAgentQueueItem: (agentId, messageId) => daemon.withdrawAgentQueueItem(agentId, messageId),
    promoteAgentQueueItem: (agentId, messageId, activeTurnBehavior) => daemon.promoteAgentQueueItem(agentId, messageId, activeTurnBehavior),
    applyAgentConfig: (agentId, config, options) => daemon.applyAgentConfig(agentId, config, options),
    setAgentModel: (agentId, modelId, options) => daemon.setAgentModel(agentId, modelId, options),
    setAgentMode: (agentId, modeId, options) => daemon.setAgentMode(agentId, modeId, options),
    setAgentThinkingOption: (agentId, thinkingOptionId, options) => daemon.setAgentThinkingOption(agentId, thinkingOptionId, options),
    switchAgentProvider: async (agentId, options) => {
      const res = await daemon.switchAgentProvider(agentId, options);
      return {
        ...(res.agent ? { agent: res.agent as unknown as RawAgentSnapshot } : {}),
        ...(res.deliveryStatus ? { deliveryStatus: res.deliveryStatus } : {}),
      };
    },
    listCommands: (agentId) => daemon.listCommands(agentId),
    uploadFile: (input) => daemon.uploadFile(input),
    buildAgentForkContext: (agentId, options) => daemon.buildAgentForkContext(agentId, options),
    rewindAgent: (agentId, messageId, mode) => daemon.rewindAgent(agentId, messageId, mode),
    listProviderSubagents: (parentAgentId, options) => daemon.listProviderSubagents(parentAgentId, options),
    fetchProviderSubagentTimeline: (parentAgentId, subagentId, options) => daemon.fetchProviderSubagentTimeline(parentAgentId, subagentId, options),
    fetchAgentTimeline: (agentId, options) => daemon.fetchAgentTimeline(agentId, options) as unknown as Promise<import("./chat-projection.js").RawTimelinePage>,
    listDirectory: (cwd, targetPath, requestId) => daemon.listDirectory(cwd, targetPath, requestId),
    readFile: (cwd, targetPath, requestId, maxBytes, timeout) => daemon.readFile(cwd, targetPath, requestId, maxBytes, timeout),
    writeFile: (input) => daemon.writeFile(input),
    getCheckoutStatus: (cwd, options) => daemon.getCheckoutStatus(cwd, options),
    getCheckoutDiff: (cwd, compare, requestId) => daemon.getCheckoutDiff(cwd, compare, requestId),
    subscribeConnectionStatus: (listener) => daemon.subscribeConnectionStatus(listener),
    subscribeDictationEvents: (handler) => daemon.subscribeRawMessages((msg) => {
      if (msg.type === "dictation_stream_ack" || msg.type === "dictation_stream_error") handler(msg);
    }),
    startDictationStream: (dictationId, format) => daemon.startDictationStream(dictationId, format),
    sendDictationStreamChunk: (dictationId, seq, audio, format) => {
      if (daemon.getConnectionState().status !== "connected") throw Object.assign(new Error("disconnected"), { code: "not_live" });
      daemon.sendDictationStreamChunk(dictationId, seq, audio, format);
    },
    finishDictationStream: (dictationId, finalSeq) => daemon.finishDictationStream(dictationId, finalSeq),
    cancelDictationStream: (dictationId) => {
      if (daemon.getConnectionState().status === "connected") daemon.cancelDictationStream(dictationId);
    },
    listTerminals: (cwd, requestId, options) => daemon.listTerminals(cwd, requestId, options),
    createTerminal: (cwd, name, requestId, options) => daemon.createTerminal(cwd, name, requestId, options),
    observeTerminal: (terminalId, receive, options) => daemon.observeTerminal(terminalId, receive, options),
    sendTerminalInput: (terminalId, message) => { if (daemon.getConnectionState().status !== "connected") throw Object.assign(new Error("disconnected"), { code: "not_live" }); daemon.sendTerminalInput(terminalId, message); },
    killTerminal: (terminalId, requestId) => daemon.killTerminal(terminalId, requestId),
  } satisfies DaemonControlAccess;
}

export function runtimeAgentConfig(
  options: SwitchAgentModelOptions,
  modelId: string | null = modelIdOf(options.provider),
): { modelId?: string; modeId?: string; thinkingOptionId?: string } {
  return {
    ...(modelId ? { modelId } : {}),
    ...(options.modeId ? { modeId: options.modeId } : {}),
    ...(options.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
  };
}

function liveFinalActivity(agent: NormalizedAgent | null): FinalActivity | null {
  if (!agent) return null;
  const live = agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions.length > 0;
  if (!live) return null;
  return {
    status: agent.status,
    turnId: agent.activeTurn?.turnId ?? null,
    permissions: agent.pendingPermissions.length,
  };
}

export function finishFromWait(result: {
  status: RunStatus;
  error: string | null;
  lastMessage: string | null;
  final?: RawAgentSnapshot | null;
}): WaitReceipt {
  const finalAgent = result.final ? normalizeAgent(result.final) : null;
  let status = result.status;
  if (finalAgent && status === "idle") {
    if (finalAgent.pendingPermissions.length > 0) status = "permission";
    else if (finalAgent.status === "error") status = "error";
  }
  const error =
    result.error ??
    (status === "permission"
      ? (finalAgent?.pendingPermissions[0]?.title ?? finalAgent?.lastError ?? null)
      : status === "error"
        ? (finalAgent?.lastError ?? null)
        : null);
  // The end event and the following snapshot are different facts. A still-live
  // snapshot's activeTurn is the current turn, not the turn that just ended.
  const finalActivity = liveFinalActivity(finalAgent);
  const turnId = finalActivity ? null : (finalAgent?.activeTurn?.turnId ?? null);
  return {
    status,
    error,
    lastMessage: result.lastMessage,
    ...(turnId ? { turnId } : {}),
    ...(finalActivity ? { finalActivity } : {}),
    ...(finalAgent ? { waitingOn: finalAgent.waitingOn ?? 0 } : {}),
    ...(finalAgent?.lastUsage ? { lastUsage: finalAgent.lastUsage, usageUpdatedAt: finalAgent.updatedAt } : {}),
    ...(finalAgent?.lastUsage && finalAgent.usageScopeKey ? { usageScopeKey: finalAgent.usageScopeKey } : {}),
  };
}
