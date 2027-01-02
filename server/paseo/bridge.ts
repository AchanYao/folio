import type { ConnectionPhase, SubscriptionPhase } from "@shared/liveness.js";
import { deriveLiveness, type SnapshotFreshness } from "@shared/liveness.js";
import type { HostSchedulesDto, ScheduleDetailDto, ScheduleRunDto, ScheduleSummaryDto } from "@shared/dto/schedules.js";
import type { AgentActivityPreviewDto, ModelCandidate, NormalizedAgent } from "@shared/dto/connection.js";
import type { FolioStore } from "../store/index.js";
import { HttpError, httpError } from "../errors.js";
import type { ConnectionSecrets } from "../secrets.js";
import { redactSensitiveText } from "../redact.js";
import { adoptExplainedHint, explainConnectError, explainScheduleError, explainedError, explainedToHttpError, isScheduleCapabilityFailure, isScheduleProtocolMismatch, isScheduleTimeout, readExplained, rewriteExplained, scrubExplained, setCompatWarningError, type ExplainedError } from "./explain.js";
import { completeCatalogProjects, type BranchSuggestions, type DeskConnectionState, type DeskSession, type OpenConfig, openLiveSession } from "./official.js";
import { liveSessionDefaultTaskDirectory } from "./default-task-dir.js";
import { formatHostScheduleFailure, hostScheduleCatalogError, type ScheduleCreateInput, type ScheduleRecordRaw, type ScheduleUpdateInput } from "./schedule-session.js";
import { presentRun, presentSchedule, presentSummary } from "./schedule-view.js";
import { relayPlace } from "./target.js";
import { DEFAULT_OBSERVATION_FLUSH_MS, latestObservedAt, ObservationSync, redactAgentSnapshot } from "./observation-sync.js";
import { presentAgentFleetMetadata } from "./normalize.js";
import { readLiveAgentActivityPreview, type LiveActivitySessionHandle } from "./agent-activity.js";
import { readLiveTimeoutDiagnosticSnapshot } from "./timeout-diagnostics.js";
import type { StageTimeoutDiagnosticResponseDto } from "@shared/stage-timeout.js";
import type { CatalogProject, CreateAgentOptions, CreatedAgent, CreationInspectResult, MessageDeliveryCheckOptions, PaseoCatalog, PaseoPort, PromptTurn, ProviderSwitchCall, SetupHistoryListing, SetWorkspaceLabelResult, SetWorkspaceTitleResult, SwitchAgentModelOptions, SwitchAgentProviderOptions, TimelineExcerpt, WaitReceipt, WorkflowConnectionState, WorkspaceLabelsInspection, WorkspaceLabelSpec, WorkspaceTitleInspection } from "../domain/ports/paseo.js";
import type { SettledTurnIdentity, SettledTurnUsageProof } from "../domain/ports/paseo.js";
import type { ConnectionRuntimeView } from "./bridge-types.js";
import { ownsFast } from "../domain/ports/paseo-fast.js";
import { beforeFastSend, resolveCandidateFast, fastOwnership, fastPatch, switchFastOptions, throwUnsentFast, type FastOptions } from "./fast-option.js";
import { redactCatalog, redactCatalogProjects } from "./catalog-redact.js";
import { captureBridgeChatSession } from "./stage-chat-session.js";

type Runtime = {
  session: DeskSession | null;
  release: (() => Promise<void>) | null;
  connection: ConnectionPhase;
  disconnectReason?: string;
  snapshotReady: boolean;
  announced: boolean;
  subscription: SubscriptionPhase;
  observedAt: string | null;
  agents: Map<string, NormalizedAgent>;
  lastError: ExplainedError | null;
  compatWarning: string | null;
  compatWarningError?: ExplainedError | null;
  poll?: NodeJS.Timeout;
  retryTimer?: NodeJS.Timeout;
  retryAttempt: number;
  nextRetryAt: string | null;
  watchGen: number;
  // Endpoint generation of the watch session and its cached snapshots.
  endpointGeneration: number;
  // Watch generation whose restore/list is currently in flight.
  restoringGen?: number;
  restoreToken?: symbol;
  // Bumped whenever `session` is attached or detached, so an old RPC cannot
  // complete against a replacement session.
  sessionEpoch: number;
  sdkEpoch?: number;
  sdkAttempt?: number;
  // Last emitted workflow state, used to suppress duplicate transitions.
  workflowStateSignature?: string;
};

const PHASES = new Set<ConnectionPhase>(["idle", "connecting", "connected", "disconnected", "disposed", "error"]);
const TERMINAL_CONNECT_CODES: Record<string, true> = {
  auth_rejected: true,
  relay_key_missing: true,
  relay_key_invalid: true,
  daemon_capability: true,
};
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const IDLE_WORKFLOW_STATE: WorkflowConnectionState = { phase: "idle", ready: false, reason: null, retryAttempt: 0 };

function isTerminalConnectError(error: ExplainedError): boolean {
  return Boolean(TERMINAL_CONNECT_CODES[error.code]);
}

function isListTimeout(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "schedule_list_timeout");
}

function liveReadError(code: "not_live" | "unknown", message: string): Error & { code: "not_live" | "unknown" } {
  return Object.assign(new Error(message), { code });
}

type PaseoBridgeOptions = {
  retryBaseMs?: number;
  retryMaxMs?: number;
  scheduleListTimeoutMs?: number;
  observationFlushMs?: number;
};

export class PaseoBridge implements PaseoPort {
  private runtimes = new Map<string, Runtime>();
  private tails = new Set<Promise<void>>();
  private agentListeners = new Set<(connectionId: string, agents: NormalizedAgent[]) => void>();
  private agentArchivedListeners = new Set<(connectionId: string, agentId: string, archivedAt: string, endpointGeneration: number) => void>();
  private onlineListeners = new Set<(connectionId: string) => void>();
  private workflowListeners = new Set<(connectionId: string, state: WorkflowConnectionState) => void>();
  private serverIdListeners = new Set<(connectionId: string, serverId: string) => void>();
  private opener: (config: OpenConfig) => DeskSession;
  private retryBaseMs: number;
  private retryMaxMs: number;
  private scheduleListTimeoutMs: number;
  private observations: ObservationSync;
  private closed = false;

  constructor(
    private store: FolioStore,
    private secrets: ConnectionSecrets,
    opener: (config: OpenConfig) => DeskSession = openLiveSession,
    options: PaseoBridgeOptions = {},
  ) {
    this.opener = opener;
    this.retryBaseMs = Math.max(10, options.retryBaseMs ?? RETRY_BASE_MS);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? RETRY_MAX_MS);
    this.scheduleListTimeoutMs = Math.max(1, options.scheduleListTimeoutMs ?? 8_000);
    this.observations = new ObservationSync({
      store,
      flushMs: Math.max(1, options.observationFlushMs ?? DEFAULT_OBSERVATION_FLUSH_MS),
      canWrite: (id) => this.observationTargetCurrent(id),
      canFlushTimer: (id, watchGen) => !this.closed && this.observationTargetCurrent(id)
        && this.runtimes.get(id)?.watchGen === watchGen,
    });
  }

  track(work: Promise<void>): void {
    const tail = work.then(() => undefined, (error: unknown) => {
      console.error("[folio] background", error instanceof Error ? error.name : "error");
    }).finally(() => this.tails.delete(tail));
    this.tails.add(tail);
  }

  async drain(): Promise<void> {
    while (this.tails.size > 0) await Promise.all([...this.tails]);
  }

  knownSecrets(): string[] {
    return this.secrets.allValues();
  }

  async shutdown(): Promise<void> {
    for (const id of this.runtimes.keys()) this.observations.flush(id);
    this.closed = true;
    await Promise.all([...this.runtimes.keys()].map((id) => this.unwatch(id, false)));
  }

  async restoreWatches(): Promise<void> {
    const jobs = this.store.connections.listPaseoConnections()
      .filter((connection) => connection.watch_enabled)
      .map(async (connection) => {
        try {
          await this.watch(connection.id);
        } catch (error) {
          const runtime = this.runtime(connection.id);
          runtime.lastError = this.scrub(connection.id, error);
          if (runtime.connection !== "connecting") runtime.connection = "error";
          runtime.snapshotReady = false;
          runtime.announced = false;
          this.emitWorkflowState(connection.id);
        }
      });
    await Promise.allSettled(jobs);
  }

  view(): ConnectionRuntimeView[] {
    return this.store.connections.listPaseoConnections().map((connection) => this.viewOne(connection.id));
  }

  viewOne(id: string): ConnectionRuntimeView {
    const connection = this.store.connections.getConnection(id);
    if (connection?.driver_type !== "paseo") {
      throw new Error("missing connection");
    }
    const runtime = this.runtimes.get(id);
    const stored = !runtime || (runtime.agents.size === 0 && !runtime.snapshotReady) || runtime.observedAt === null
      ? this.store.connections.listObservations(id)
      : [];
    const agents = runtime && runtime.agents.size > 0 ? [...runtime.agents.values()] : stored.map((row) => JSON.parse(row.payload_json) as NormalizedAgent);
    const observedAt = runtime?.observedAt ?? latestObservedAt(stored);
    const connectionPhase = runtime?.connection ?? "idle";
    const subscription = runtime?.subscription ?? "none";
    const ever = agents.length > 0 || Boolean(observedAt);
    const freshness: SnapshotFreshness = !ever
      ? "none"
      : connectionPhase === "connected" && subscription === "healthy"
        ? "live"
        : "stale";
    const transport = connection.transport === "relay" ? "relay" : "direct";
    const place = transport === "relay" ? relayPlace(connection.url) : connection.url;
    const known = this.secrets.allValues();
    const view: ConnectionRuntimeView = {
      id: connection.id, name: connection.name, url: place, transport, place,
      hasPassword: this.secrets.has(connection.id),
      hasRelayKey: Boolean(this.secrets.getDaemonKey(connection.id)),
      watchEnabled: connection.watch_enabled === 1,
      injectFolioMcp: connection.inject_folio_mcp === 1,
      systemPrompt: connection.system_prompt, defaultChatCwd: connection.default_chat_cwd,
      connection: connectionPhase, subscription, freshness, observedAt,
      retrying: Boolean(runtime?.retryTimer || runtime?.nextRetryAt),
      nextRetryAt: runtime?.nextRetryAt ?? null, retryAttempt: runtime?.retryAttempt ?? 0,
      lastError: runtime?.lastError ?? null, compatWarning: runtime?.compatWarning ?? null,
      agents: agents.map((agent) => {
        const safe = redactAgentSnapshot(agent, known);
        const liveness = deriveLiveness({ connection: connectionPhase, subscription, everObserved: true, agent: safe });
        return { ...safe, ...presentAgentFleetMetadata(safe), snapshot: liveness.snapshot, execution: liveness.execution, label: liveness.label };
      }),
    };
    if (runtime?.compatWarningError) setCompatWarningError(view, runtime.compatWarningError);
    return view;
  }

  async test(id: string): Promise<{ ok: true; agentCount: number; compatWarning: string | null } | { ok: false; error: ExplainedError }> {
    const connection = this.requireConnection(id);
    let session: DeskSession;
    try {
      session = this.opener(this.openConfig(id, connection, `folio-test-${id}`, false));
    } catch (error) {
      return { ok: false, error: this.scrub(id, error) };
    }
    try {
      await session.connect();
      this.rememberServerId(id, session, connection.endpoint_generation);
      const agents = await session.listAgents();
      return { ok: true, agentCount: agents.length, compatWarning: session.compatWarning };
    } catch (error) {
      return { ok: false, error: this.scrub(id, error) };
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  async watch(id: string): Promise<void> {
    const connection = this.requireConnection(id);
    this.store.connections.updateConnection(id, { watch_enabled: 1, updated_at: new Date().toISOString() });
    await this.unwatch(id, false);
    const runtime = this.runtime(id);
    const gen = ++runtime.watchGen;
    this.clearRetry(runtime);
    runtime.connection = "connecting";
    runtime.subscription = "none";
    runtime.lastError = null;
    runtime.disconnectReason = undefined;
    runtime.snapshotReady = false;
    runtime.announced = false;
    runtime.restoringGen = undefined;
    runtime.restoreToken = undefined;
    this.emitWorkflowState(id);
    let session: DeskSession | null = null;
    try {
      session = this.opener(this.openConfig(id, connection, `folio-watch-${id}`));
      if (this.closed || runtime.watchGen !== gen) {
        await session.close().catch(() => undefined);
        return;
      }
      runtime.session = session;
      runtime.sessionEpoch += 1;
      runtime.endpointGeneration = connection.endpoint_generation;
      await session.connect();
      if (this.closed || runtime.watchGen !== gen) {
        await session.close().catch(() => undefined);
        return;
      }
      this.rememberServerId(id, session, connection.endpoint_generation);
      runtime.connection = this.phase(session.getConnectionState().status);
      this.emitWorkflowState(id);
      const release = await session.subscribeAgents(
        (agents, complete) => this.publish(id, agents, "healthy", gen, complete),
        (phase, warning) => {
          const current = this.runtimes.get(id);
          if (!current || current.watchGen !== gen) return;
          current.subscription = phase;
          if (warning) { current.compatWarning = warning; current.compatWarningError = session?.compatWarningError ?? null; }
        },
      );
      if (this.closed || runtime.watchGen !== gen) {
        await release().catch(() => undefined);
        await session.close().catch(() => undefined);
        return;
      }
      const current = this.store.connections.getConnection(id);
      if (!current || current.endpoint_generation !== runtime.endpointGeneration) {
        await release().catch(() => undefined);
        await session.close().catch(() => undefined);
        return;
      }
      runtime.release = release;
      runtime.compatWarning = session.compatWarning;
      runtime.compatWarningError = session.compatWarningError ?? null;
      runtime.lastError = null;
      runtime.disconnectReason = undefined;
      runtime.retryAttempt = 0;
      runtime.nextRetryAt = null;
      runtime.connection = this.phase(session.getConnectionState().status);
      this.emitWorkflowState(id);
      this.notifyOnline(id);
      this.store.connections.updateConnection(id, { watch_enabled: 1, updated_at: new Date().toISOString() });
      this.poll(id);
    } catch (error) {
      const explained = this.scrub(id, error);
      if (session) await session.close().catch(() => undefined);
      if (this.closed || runtime.watchGen !== gen) return;
      runtime.subscription = "error";
      runtime.lastError = explained;
      runtime.session = null;
      runtime.sessionEpoch += 1;
      if (isTerminalConnectError(explained)) {
        runtime.connection = "error";
        runtime.retryAttempt = 0;
        runtime.nextRetryAt = null;
        this.emitWorkflowState(id);
        this.store.connections.updateConnection(id, { watch_enabled: 0, updated_at: new Date().toISOString() });
      } else {
        runtime.connection = "connecting";
        this.scheduleRetry(id, gen);
      }
      throw Object.assign(new Error(explained.message), { explained });
    }
  }

  async unwatch(id: string, persist = true): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime) {
      if (persist && this.store.connections.getConnection(id)?.driver_type === "paseo") {
        this.store.connections.updateConnection(id, { watch_enabled: 0, updated_at: new Date().toISOString() });
      }
      return;
    }
    this.observations.reset(id);
    runtime.watchGen += 1;
    this.clearRetry(runtime);
    runtime.retryAttempt = 0;
    clearInterval(runtime.poll);
    runtime.poll = undefined;
    const release = runtime.release;
    const session = runtime.session;
    runtime.release = null;
    runtime.session = null;
    runtime.sessionEpoch += 1;
    runtime.subscription = "none";
    runtime.connection = "disconnected";
    runtime.disconnectReason = undefined;
    runtime.snapshotReady = false;
    runtime.announced = false;
    runtime.restoringGen = undefined;
    runtime.restoreToken = undefined;
    runtime.agents.clear();
    runtime.observedAt = null;
    runtime.endpointGeneration = -1;
    this.emitWorkflowState(id);
    if (release) await release().catch(() => undefined);
    if (session) await session.close().catch(() => undefined);
    if (persist && this.store.connections.getConnection(id)?.driver_type === "paseo") {
      this.store.connections.updateConnection(id, { watch_enabled: 0, updated_at: new Date().toISOString() });
    }
  }

  async inspect(connectionId: string, agentId: string): Promise<NormalizedAgent | null> {
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!connection || (runtime && runtime.endpointGeneration !== connection.endpoint_generation)) return null;
    if (!runtime?.session || runtime.connection !== "connected") {
      const stored = this.store.connections.getObservation(connectionId, agentId);
      return stored ? redactAgentSnapshot(JSON.parse(stored.payload_json) as NormalizedAgent, this.secrets.allValues()) : null;
    }
    const watchGen = runtime.watchGen;
    const endpointGeneration = runtime.endpointGeneration;
    const fresh = await runtime.session.refreshAgent(agentId);
    const still = this.runtimes.get(connectionId);
    const current = this.store.connections.getConnection(connectionId);
    if (!still || still.watchGen !== watchGen || !current || current.endpoint_generation !== endpointGeneration) return null;
    if (!fresh) return null;
    const clean = redactAgentSnapshot(fresh, this.secrets.allValues());
    still.agents.set(clean.id, clean);
    this.observations.persistAgent(connectionId, clean, new Date().toISOString());
    if (clean.archivedAt && String(clean.archivedAt).trim()) this.notifyAgentArchived(connectionId, clean.id, String(clean.archivedAt).trim(), endpointGeneration);
    return clean;
  }

  cachedAgent(connectionId: string, agentId: string): NormalizedAgent | null { return this.liveAgents(connectionId)?.get(agentId) ?? null; }
  cachedAgents(connectionId: string): NormalizedAgent[] { return [...(this.liveAgents(connectionId)?.values() ?? [])]; }
  private liveAgents(connectionId: string) {
    const runtime = this.runtimes.get(connectionId);
    return runtime && this.store.connections.getConnection(connectionId)?.endpoint_generation === runtime.endpointGeneration ? runtime.agents : null;
  }

  /**
   * Live directory read for the board. Reads the session phase without
   * applyConnectionState, which would persist the phase and emit workflow
   * events. A stored observation is not a stand-in for this snapshot.
   */
  observeBoundAgent(connectionId: string, agentId: string, expectedEndpointGeneration: number): {
    connection: ConnectionPhase;
    subscription: SubscriptionPhase;
    snapshotReady: boolean;
    endpointMatched: boolean;
    liveAgent: NormalizedAgent | null;
  } {
    const runtime = this.runtimes.get(connectionId);
    if (!runtime) {
      return { connection: "idle", subscription: "none", snapshotReady: false, endpointMatched: false, liveAgent: null };
    }
    const connection = runtime.session ? this.phase(runtime.session.getConnectionState().status) : runtime.connection;
    const endpointMatched = runtime.endpointGeneration === expectedEndpointGeneration;
    const live = endpointMatched && connection === "connected" && runtime.subscription === "healthy" && runtime.snapshotReady;
    const agent = live ? runtime.agents.get(agentId) ?? null : null;
    return {
      connection,
      subscription: runtime.subscription,
      snapshotReady: runtime.snapshotReady,
      endpointMatched,
      liveAgent: agent ? redactAgentSnapshot(agent, this.secrets.allValues()) : null,
    };
  }

  /**
   * Strict live read: a genuine daemon refresh, never a stored observation.
   * The call is refused unless this bridge is connected with a published
   * snapshot for the current watch and endpoint generation. The result is
   * returned as-is and deliberately does not update the bridge cache.
   */
  async inspectLive(connectionId: string, agentId: string): Promise<NormalizedAgent | null> {
    if (this.closed) throw liveReadError("not_live", "Paseo 连接尚未就绪，没有查证代理。");
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || !connection) throw liveReadError("not_live", "Paseo 连接尚未就绪，没有查证代理。");
    if (runtime.endpointGeneration !== connection.endpoint_generation) throw liveReadError("not_live", "Paseo 端点已变化，没有查证代理。");
    const watchGen = runtime.watchGen;
    const endpointGeneration = runtime.endpointGeneration;
    const session = runtime.session;
    this.applyConnectionState(connectionId, session.getConnectionState());
    const epoch = runtime.sessionEpoch;
    if (runtime.connection !== "connected" || !runtime.snapshotReady) {
      throw liveReadError("not_live", "Paseo 连接尚未就绪，没有查证代理。");
    }
    const fresh = await session.refreshAgent(agentId);
    if (this.closed) throw liveReadError("unknown", "查证期间连接已关闭，代理状态未知。");
    const still = this.runtimes.get(connectionId);
    const current = this.store.connections.getConnection(connectionId);
    if (!still || still.watchGen !== watchGen || !current || current.endpoint_generation !== endpointGeneration) {
      throw liveReadError("unknown", "查证期间连接或端点已变化，代理状态未知。");
    }
    if (still.session !== session || still.sessionEpoch !== epoch) {
      throw liveReadError("unknown", "查证期间连接会话已变化，代理状态未知。");
    }
    this.applyConnectionState(connectionId, session.getConnectionState());
    if (still.sessionEpoch !== epoch || still.connection !== "connected" || !still.snapshotReady) {
      throw liveReadError("unknown", "查证期间连接已断开，代理状态未知。");
    }
    if (!fresh) return null;
    return redactAgentSnapshot(fresh, this.secrets.allValues());
  }

  /**
   * Accept a workflow-authorized live observation into the bridge cache without
   * publishing a directory update. The workflow layer only calls this after it
   * has checked that the observation still owns the current generation. Guards
   * here keep a late caller from writing against a replaced session/endpoint.
   */
  acceptWorkflowObservation(connectionId: string, agent: NormalizedAgent): void {
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || !connection) return;
    if (runtime.endpointGeneration !== connection.endpoint_generation) return;
    this.applyConnectionState(connectionId, runtime.session.getConnectionState());
    if (runtime.connection !== "connected" || !runtime.snapshotReady) return;
    const clean = redactAgentSnapshot(agent, this.secrets.allValues());
    runtime.agents.set(clean.id, clean);
    runtime.observedAt = new Date().toISOString();
    this.observations.persistAgent(connectionId, clean, runtime.observedAt);
  }

  /**
   * Reflect a confirmed archive in the live cache and stored snapshot even when
   * the subscription has not published the agent or has already removed it.
   */
  markAgentArchived(connectionId: string, snapshot: NormalizedAgent, archivedAt: string, expectedEndpointGeneration: number): void {
    if (this.closed) return;
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || !connection) return;
    if (connection.endpoint_generation !== expectedEndpointGeneration || runtime.endpointGeneration !== expectedEndpointGeneration) return;
    this.applyConnectionState(connectionId, runtime.session.getConnectionState());
    if (runtime.connection !== "connected" || !runtime.snapshotReady) return;
    const current = runtime.agents.get(snapshot.id) ?? snapshot;
    const clean = redactAgentSnapshot({ ...current, archivedAt }, this.secrets.allValues());
    runtime.agents.set(clean.id, clean);
    runtime.observedAt = new Date().toISOString();
    this.observations.persistAgent(connectionId, clean, runtime.observedAt);
    this.notifyAgentArchived(connectionId, clean.id, archivedAt, expectedEndpointGeneration);
  }

  private notifyAgentArchived(cid: string, aid: string, at: string, gen: number): void {
    for (const fn of this.agentArchivedListeners) { try { fn(cid, aid, at, gen); } catch (e) { console.warn("[folio] 代理归档监听失败", e instanceof Error ? e.name : "error"); } }
  }

  async send(connectionId: string, agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }, expectedEndpointGeneration?: number): Promise<void> {
    const session = expectedEndpointGeneration === undefined ? this.requireLive(connectionId) : this.requireLiveEndpoint(connectionId, expectedEndpointGeneration);
    await session.send(agentId, text, options);
  }
  async captureHostAnchor(cid: string, aid: string, gen: number) { return this.requireLiveEndpoint(cid, gen).captureHostAnchor?.(aid) ?? null; }
  async inspectMessageDelivery(connectionId: string, agentId: string, options: MessageDeliveryCheckOptions, expectedEndpointGeneration: number) { return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).inspectMessageDelivery?.(agentId, options) ?? { status: "unknown" as const }; }
  openAgentTimeline(connectionId: string, agentId: string, generation: number) { const lease = this.captureChatSession(connectionId, generation); return { timeline: lease?.session.openAgentTimeline?.(agentId) ?? null, isValid: lease?.isValid ?? (() => false) }; }
  async matchPromptTurn(connectionId: string, agentId: string, messageId: string, expected: PromptTurn, endpointGeneration: number): Promise<string | null> { return this.requireLiveEndpoint(connectionId, endpointGeneration).matchPromptTurn(agentId, messageId, expected); }
  openingPrompt(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number) { return this.requireLiveEndpoint(connectionId, endpointGeneration).openingPrompt(snapshot.id, snapshot); }
  parkedTurnHumanMessages(cid: string, snapshot: NormalizedAgent, gen: number) { return this.requireLiveEndpoint(cid, gen).parkedTurnHumanMessages?.(snapshot.id, snapshot) ?? Promise.resolve(null); }
  captureChatSession(cid: string, gen: number) { return captureBridgeChatSession({ isClosed: () => this.closed, getRuntime: () => this.runtimes.get(cid), endpointGenerationMatches: () => this.store.connections.getConnection(cid)?.endpoint_generation === gen, applyConnectionState: (state) => this.applyConnectionState(cid, state), knownSecrets: () => this.knownSecrets() }, gen); }
  inspectClosedTurn(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number) { return this.requireLiveEndpoint(connectionId, endpointGeneration).inspectClosedTurn(snapshot.id, snapshot); }
  verifySettledTurnUsage(connectionId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity, endpointGeneration: number): Promise<SettledTurnUsageProof> { return this.requireLiveEndpoint(connectionId, endpointGeneration).verifySettledTurnUsage(snapshot.id, snapshot, identity); }
  async wait(connectionId: string, agentId: string, timeoutMs: number): Promise<WaitReceipt> {
    const session = this.requireLive(connectionId);
    return session.waitForFinish(agentId, timeoutMs);
  }

  async inspectCreation(connectionId: string, idempotencyKey: string, endpointGeneration: number): Promise<CreationInspectResult> {
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || !connection) throw liveReadError("not_live", "Paseo 连接尚未就绪，没有核对创建账本。");
    if (runtime.endpointGeneration !== endpointGeneration || connection.endpoint_generation !== endpointGeneration) {
      throw liveReadError("not_live", "Paseo 端点已变化，没有核对创建账本。");
    }
    this.applyConnectionState(connectionId, runtime.session.getConnectionState());
    if (runtime.connection !== "connected") throw liveReadError("not_live", "Paseo 连接尚未就绪，没有核对创建账本。");
    const session = runtime.session;
    const epoch = runtime.sessionEpoch;
    const result = await session.inspectCreationLive(idempotencyKey, connection.server_id);
    const still = this.runtimes.get(connectionId);
    if (!still || still.session !== session || still.sessionEpoch !== epoch || still.endpointGeneration !== endpointGeneration) {
      throw liveReadError("unknown", "核对创建账本期间连接已变化，结果未知。");
    }
    if (still.connection !== "connected") throw liveReadError("unknown", "核对创建账本期间连接已断开，结果未知。");
    return result;
  }

  async listArchivedAgents(connectionId: string, endpointGeneration: number): Promise<NormalizedAgent[]> {
    return this.requireLiveEndpoint(connectionId, endpointGeneration).listAgents({ includeArchived: true });
  }

  async createAgent(connectionId: string, options: CreateAgentOptions, expectedEndpointGeneration: number): Promise<CreatedAgent & { endpointGeneration: number }> {
    const session = this.requireLive(connectionId);
    const endpointGeneration = this.runtimes.get(connectionId)?.endpointGeneration ?? -1;
    if (endpointGeneration !== expectedEndpointGeneration || this.store.connections.getConnection(connectionId)?.endpoint_generation !== endpointGeneration) {
      throw new Error("连接端点已变更，这次创建没有发送。");
    }
    const key = options.fast === undefined ? undefined : await resolveCandidateFast(session, options, options.cwd, this.fastFence(connectionId, endpointGeneration, session));
    const created = key
      ? await session.createAgent({ ...options, labels: { ...options.labels, ...fastOwnership(options.provider, key) } }, fastPatch(options.provider, options.fast, key))
      : await session.createAgent(options);
    return { ...created, endpointGeneration };
  }

  async archiveAgent(connectionId: string, agentId: string, expectedEndpointGeneration: number) {
    return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).archiveAgent(agentId);
  }

  async archiveWorkspace(connectionId: string, workspaceId: string, expectedEndpointGeneration: number) {
    return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).archiveWorkspace(workspaceId);
  }

  async listAgentsForWorkspaceArchive(connectionId: string, expectedEndpointGeneration: number): Promise<NormalizedAgent[]> {
    const session = this.requireLiveEndpoint(connectionId, expectedEndpointGeneration);
    const watchGen = this.runtimes.get(connectionId)?.watchGen;
    const agents = await session.listAgents({ includeBackground: true });
    if (this.requireLiveEndpoint(connectionId, expectedEndpointGeneration) !== session || this.runtimes.get(connectionId)?.watchGen !== watchGen) {
      throw new Error("Paseo 连接已变更，不能确认 Agent 目录。");
    }
    return agents;
  }

  async getBranchSuggestions(connectionId: string, cwd: string): Promise<BranchSuggestions> {
    return this.requireLive(connectionId).getBranchSuggestions({ cwd, limit: 200 });
  }

  async switchAgentModel(connectionId: string, agentId: string, options: SwitchAgentModelOptions, expectedEndpointGeneration: number, canSubmit?: () => boolean, source?: NormalizedAgent): Promise<void> {
    const session = this.requireLiveEndpoint(connectionId, expectedEndpointGeneration);
    const assertCurrent = this.fastFence(connectionId, expectedEndpointGeneration, session, canSubmit);
    // Reuse passes its fenced live observation. Automatic fallback needs a
    // refresh: directory publication can lag an acknowledged override.
    const current = source ?? await session.refreshAgent(agentId).catch(throwUnsentFast);
    assertCurrent();
    if (!current) throw new Error("宿主机已确认代理不存在。");
    if (options.fast === undefined && !ownsFast(options.provider, current.labels)) return session.switchAgentModel(agentId, options);
    const fast = await switchFastOptions({ session, current, agentId, target: options, crossProvider: false, assertCurrent });
    assertCurrent();
    return session.switchAgentModel(agentId, options, fast);
  }

  providerSwitching(connectionId: string): boolean | null {
    const live = this.runtimes.get(connectionId);
    return live?.session && live.connection === "connected" ? live.session.providerSwitching() : null;
  }
  supportsNonAgentMessageQueue(connectionId: string): boolean | null {
    const live = this.runtimes.get(connectionId);
    return live?.session && live.connection === "connected" && live.session.supportsNonAgentMessageQueue ? live.session.supportsNonAgentMessageQueue() : null;
  }

  async switchAgentProvider(connectionId: string, agentId: string, options: SwitchAgentProviderOptions, expectedEndpointGeneration: number, canSubmit?: () => boolean): Promise<ProviderSwitchCall> {
    const session = this.requireLiveEndpoint(connectionId, expectedEndpointGeneration);
    const runtime = this.runtimes.get(connectionId);
    const epoch = runtime?.sessionEpoch;
    const watchGen = runtime?.watchGen;
    let fast: FastOptions | undefined;
    if (options.fast !== undefined) {
      const assertCurrent = this.fastFence(connectionId, expectedEndpointGeneration, session, canSubmit);
      fast = await switchFastOptions({ session, current: this.cachedAgent(connectionId, agentId), agentId, target: options, crossProvider: true, assertCurrent });
      assertCurrent();
    }
    const result = await session.switchAgentProvider(agentId, options, fast);
    const still = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!still || still.session !== session || still.sessionEpoch !== epoch || still.watchGen !== watchGen
      || still.connection !== "connected" || connection?.endpoint_generation !== expectedEndpointGeneration
      || still.endpointGeneration !== expectedEndpointGeneration) {
      throw Object.assign(new Error("原对话切换期间连接已变化，结果未知。"), { code: "unknown" });
    }
    return result;
  }

  private fastFence(id: string, generation: number, session: DeskSession, canSubmit?: () => boolean) {
    const runtime = this.runtimes.get(id)!; // Captured synchronously after requireLive.
    return beforeFastSend(runtime, generation, () => session.getConnectionState(), () => !this.closed
      && this.runtimes.get(id) === runtime && runtime.session === session && this.store.connections.getConnection(id)?.endpoint_generation === generation, canSubmit);
  }

  candidateFastCapability(id: string, candidate: ModelCandidate, cwd?: string) {
    const generation = this.requireConnection(id).endpoint_generation;
    return this.runCatalogCall(id, () => this.withCatalogSession(id, generation, async (session) => session.candidateFastCapability?.(candidate, cwd) ?? "unavailable"));
  }

  listCatalog(connectionId: string): Promise<PaseoCatalog> {
    return this.listCatalogForGeneration(connectionId, this.requireConnection(connectionId).endpoint_generation);
  }
  private listCatalogForGeneration(connectionId: string, generation: number): Promise<PaseoCatalog> {
    const seq = this.store.connections.reserveModelCatalogFetch(connectionId, generation);
    if (seq == null) throw this.endpointChanged();
    return this.runCatalogCall(connectionId, async () => {
      const catalog = await this.withCatalogSession(connectionId, generation, async (s) => redactCatalog(await s.listCatalog(), this.secrets.allValues()));
      if (!this.store.connections.saveModelCatalog({ connectionId, endpointGeneration: generation, seq, providers: catalog.providers, profiles: catalog.profiles ?? [], fetchedAt: new Date().toISOString() })) this.assertEndpointGeneration(connectionId, generation);
      return catalog;
    });
  }
  async listCatalogProjects(connectionId: string): Promise<CatalogProject[]> {
    const generation = this.requireConnection(connectionId).endpoint_generation;
    return this.runCatalogCall(connectionId, async () => {
      const projects = await this.withCatalogSession(connectionId, generation, async (s) => (typeof s.listCatalogProjects === "function" ? completeCatalogProjects({ providers: [], workspaces: [], projects: await s.listCatalogProjects() }) : null));
      const resolved = projects ?? (await this.listCatalogForGeneration(connectionId, generation)).projects ?? [];
      this.assertEndpointGeneration(connectionId, generation);
      return redactCatalogProjects(resolved, this.secrets.allValues());
    });
  }
  private assertEndpointGeneration(connectionId: string, expected: number): void {
    if (this.store.connections.getConnection(connectionId)?.endpoint_generation !== expected) throw this.endpointChanged();
  }
  private async runCatalogCall<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (error) {
      if (readExplained(error)?.code === "endpoint_changed") throw error;
      const explained = this.scrub(connectionId, error);
      throw Object.assign(new Error(explained.message), { explained, code: explained.code });
    }
  }
  private async withCatalogSession<T>(connectionId: string, expected: number, fn: (session: DeskSession) => Promise<T>): Promise<T> {
    const live = this.runtimes.get(connectionId);
    const useLive = Boolean(live?.session && live.connection === "connected");
    if (useLive && live!.endpointGeneration !== expected) throw this.endpointChanged();
    const connection = useLive ? null : this.requireConnection(connectionId);
    if (connection && connection.endpoint_generation !== expected) throw this.endpointChanged();
    const session = useLive ? live!.session! : this.opener(this.openConfig(connectionId, connection!, `folio-catalog-${connectionId}`, false));
    try {
      if (!useLive) await session.connect();
      this.assertEndpointGeneration(connectionId, expected);
      this.rememberServerId(connectionId, session, expected);
      const result = await fn(session);
      this.assertEndpointGeneration(connectionId, expected);
      return result;
    } finally { if (!useLive) await session.close().catch(() => undefined); }
  }

  private endpointChanged(): Error {
    const explained = explainedError("endpoint_changed", "host.endpoint_changed");
    return Object.assign(new Error(explained.message), { explained, code: explained.code });
  }

  async listAllSchedules(connectionId?: string, language: "zh" | "en" = "zh", includeTranslations = false): Promise<HostSchedulesDto[]> {
    const connections = this.store.connections.listPaseoConnections().filter((item) => !connectionId || item.id === connectionId);
    return Promise.all(connections.map(async (connection) => {
      if (!this.isLive(connection.id)) {
        return { connectionId: connection.id, connectionName: connection.name, online: false, ...hostScheduleCatalogError("connection.not_live", language, includeTranslations), schedules: [] };
      }
      try {
        const schedules = await this.listSchedulesBounded(this.requireLive(connection.id));
        return { connectionId: connection.id, connectionName: connection.name, online: true, error: null, schedules: schedules.map((item) => this.scheduleSummary(connection.id, connection.name, item)) };
      } catch (error) {
        if (isListTimeout(error)) return { connectionId: connection.id, connectionName: connection.name, online: false, ...hostScheduleCatalogError("host.schedules_timeout", language, includeTranslations), schedules: [] };
        const failure = this.readCode(error) === "not_live"
          ? hostScheduleCatalogError("connection.not_live", language, includeTranslations)
          : formatHostScheduleFailure(error, language, includeTranslations, this.knownSecrets());
        return { connectionId: connection.id, connectionName: connection.name, online: false, ...failure, schedules: [] };
      }
    }));
  }

  async listHostSchedules(connectionId: string): Promise<ScheduleSummaryDto[]> {
    const connection = this.requireConnection(connectionId);
    const schedules = await this.withSchedule(connectionId, (session) => session.listSchedules());
    return schedules.map((item) => this.scheduleSummary(connection.id, connection.name, item));
  }

  async inspectSchedule(connectionId: string, scheduleId: string): Promise<ScheduleDetailDto> {
    const connection = this.requireConnection(connectionId);
    const schedule = await this.withSchedule(connectionId, (session) => session.inspectSchedule(scheduleId));
    return presentSchedule(connection.id, connection.name, schedule, this.knownSecrets());
  }

  async scheduleLogs(connectionId: string, scheduleId: string): Promise<ScheduleRunDto[]> {
    this.requireConnection(connectionId);
    const runs = await this.withSchedule(connectionId, (session) => session.scheduleLogs(scheduleId));
    return runs.map((run) => presentRun(run, this.knownSecrets()));
  }

  async createSchedule(connectionId: string, input: ScheduleCreateInput): Promise<ScheduleSummaryDto> {
    if (input.target.type === "agent") await this.verifyScheduleAgent(connectionId, input.target.agentId);
    const connection = this.requireConnection(connectionId);
    const schedule = await this.withSchedule(connectionId, (session) => session.createSchedule(input), "write");
    return this.scheduleSummary(connection.id, connection.name, schedule);
  }

  private async verifyScheduleAgent(connectionId: string, agentId: string): Promise<void> {
    const runtime = this.runtimes.get(connectionId);
    const connection = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || runtime.connection !== "connected" || !connection || runtime.endpointGeneration !== connection.endpoint_generation) {
      throw httpError(409, "not_live", "connection.not_live");
    }
    const generation = connection.endpoint_generation;
    const session = runtime.session;
    let agent: NormalizedAgent | null;
    try {
      agent = await session.refreshAgent(agentId);
    } catch {
      throw httpError(502, "target_agent_check_failed", "host.target_agent_check_failed");
    }
    if (!agent) throw httpError(404, "target_agent_not_found", "host.target_agent_not_found");
    if (agent.archivedAt != null) throw httpError(409, "target_agent_unavailable", "host.target_agent_archived");
    if (agent.status === "closed" && agent.resumable !== true) {
      throw httpError(409, "target_agent_unavailable", "host.target_agent_closed");
    }
    const current = this.store.connections.getConnection(connectionId);
    const still = this.runtimes.get(connectionId);
    if (!still?.session || still.session !== session || still.connection !== "connected" || !current
      || current.endpoint_generation !== generation || still.endpointGeneration !== generation) {
      throw httpError(409, "not_live", "host.connection_changed");
    }
  }

  async updateSchedule(connectionId: string, scheduleId: string, input: ScheduleUpdateInput): Promise<ScheduleSummaryDto> {
    const connection = this.requireConnection(connectionId);
    const schedule = await this.withSchedule(connectionId, (session) => session.updateSchedule(scheduleId, input), "write");
    return this.scheduleSummary(connection.id, connection.name, schedule);
  }

  async pauseSchedule(connectionId: string, scheduleId: string): Promise<ScheduleSummaryDto> {
    const connection = this.requireConnection(connectionId);
    const schedule = await this.withSchedule(connectionId, (session) => session.pauseSchedule(scheduleId), "write");
    return this.scheduleSummary(connection.id, connection.name, schedule);
  }

  async resumeSchedule(connectionId: string, scheduleId: string): Promise<ScheduleSummaryDto> {
    const connection = this.requireConnection(connectionId);
    const schedule = await this.withSchedule(connectionId, (session) => session.resumeSchedule(scheduleId), "write");
    return this.scheduleSummary(connection.id, connection.name, schedule);
  }

  async runScheduleOnce(connectionId: string, scheduleId: string): Promise<{ schedule: ScheduleSummaryDto; triggered: true; run: ScheduleRunDto | null }> {
    const connection = this.requireConnection(connectionId);
    const result = await this.withSchedule(connectionId, (session) => session.runScheduleOnce(scheduleId), "write");
    return {
      schedule: this.scheduleSummary(connection.id, connection.name, result.schedule),
      triggered: true,
      run: result.run ? presentRun(result.run, this.knownSecrets()) : null,
    };
  }

  async deleteSchedule(connectionId: string, scheduleId: string): Promise<void> {
    this.requireConnection(connectionId);
    await this.withSchedule(connectionId, (session) => session.deleteSchedule(scheduleId), "write");
  }

  onAgentsUpdate(listener: (connectionId: string, agents: NormalizedAgent[]) => void): () => void { this.agentListeners.add(listener); return () => { this.agentListeners.delete(listener); }; }
  onAgentArchived(listener: (connectionId: string, agentId: string, archivedAt: string, endpointGeneration: number) => void): () => void { this.agentArchivedListeners.add(listener); return () => { this.agentArchivedListeners.delete(listener); }; }

  onConnectionOnline(listener: (connectionId: string) => void): () => void { this.onlineListeners.add(listener); return () => { this.onlineListeners.delete(listener); }; }

  workflowConnectionState(connectionId: string): WorkflowConnectionState {
    if (this.closed) return IDLE_WORKFLOW_STATE;
    const runtime = this.runtimes.get(connectionId);
    if (!runtime) return IDLE_WORKFLOW_STATE;
    const connection = this.store.connections.getConnection(connectionId);
    const endpointMatches = Boolean(connection && connection.endpoint_generation === runtime.endpointGeneration);
    const ready = Boolean(endpointMatches && runtime.session && runtime.connection === "connected" && runtime.snapshotReady);
    return {
      phase: runtime.connection,
      ready,
      reason: ready ? null : this.safeReason(runtime),
      retryAttempt: Math.max(runtime.retryAttempt, runtime.sdkAttempt ?? 0),
    };
  }

  onWorkflowConnectionState(listener: (connectionId: string, state: WorkflowConnectionState) => void): () => void {
    this.workflowListeners.add(listener);
    return () => {
      this.workflowListeners.delete(listener);
    };
  }

  sampleWorkflowConnection(connectionId: string): WorkflowConnectionState {
    if (this.closed) return IDLE_WORKFLOW_STATE;
    const session = this.runtimes.get(connectionId)?.session;
    if (session) this.applyConnectionState(connectionId, session.getConnectionState());
    return this.workflowConnectionState(connectionId);
  }

  isRestoring(connectionId: string): boolean {
    const connection = this.store.connections.getConnection(connectionId);
    if (!connection || connection.watch_enabled !== 1) return false;
    const runtime = this.runtimes.get(connectionId);
    if (!runtime) return true;
    if (runtime.connection === "error" || runtime.connection === "disposed") return false;
    if (runtime.connection === "connected" && runtime.snapshotReady) return false;
    return true;
  }

  async listAgents(connectionId: string): Promise<NormalizedAgent[]> {
    const session = this.requireLive(connectionId);
    const runtime = this.runtimes.get(connectionId);
    const endpointGeneration = runtime?.endpointGeneration ?? -1;
    const watchGen = runtime?.watchGen;
    const agents = await session.listAgents();
    if (this.closed) return [];
    const still = this.runtimes.get(connectionId);
    const current = this.store.connections.getConnection(connectionId);
    if (!still || still.watchGen !== watchGen || !current || current.endpoint_generation !== endpointGeneration) return [];
    return agents;
  }

  async listAgentsLive(connectionId: string): Promise<NormalizedAgent[]> {
    if (!this.sampleWorkflowConnection(connectionId).ready) throw liveReadError("not_live", "Paseo 连接尚未就绪，没有读取目录。");
    const runtime = this.runtimes.get(connectionId);
    const session = runtime?.session;
    const epoch = runtime?.sessionEpoch;
    if (!session) throw liveReadError("not_live", "Paseo 连接尚未就绪，没有读取目录。");
    const agents = await session.listAgents();
    const current = this.runtimes.get(connectionId);
    if (!this.sampleWorkflowConnection(connectionId).ready || current?.session !== session || current.sessionEpoch !== epoch) {
      throw liveReadError("unknown", "读取目录期间连接或端点已变化。");
    }
    return agents;
  }

  async readSetupHistory(connectionId: string): Promise<SetupHistoryListing> {
    try {
      return await this.withHistorySession(connectionId, async (session) => {
        const page = await session.listHistoryAgents({ includeArchived: true, includeBackground: true, maxPages: 5 });
        return { status: "ok" as const, agents: page.agents, truncated: page.truncated, error: null };
      });
    } catch (error) {
      const code = this.readCode(error);
      return {
        status: code === "not_live" || code === "not_found" ? "unreachable" : "error",
        agents: [],
        truncated: false,
        error: this.historyError(error),
      };
    }
  }

  async readSetupHistoryExcerpt(connectionId: string, agentId: string): Promise<TimelineExcerpt> {
    return this.withHistorySession(connectionId, (session) => session.readAgentTimelineExcerpt(agentId, {
      maxPages: 4,
      maxEntries: 40,
      maxCharsPerMessage: 1200,
      maxTotalChars: 12_000,
    }));
  }

  readAgentActivityPreview(connectionId: string, agentId: string, limit = 8): Promise<AgentActivityPreviewDto> {
    return readLiveAgentActivityPreview({ connectionId, agentId, limit, getLiveHandle: () => this.strictLiveHandle(connectionId), knownSecrets: () => this.knownSecrets() });
  }
  readTimeoutDiagnosticSnapshot(input: { connectionId: string; agentId: string; activeRunningSince: string; now: Date; expectedEndpointGeneration: number }): Promise<StageTimeoutDiagnosticResponseDto> {
    return readLiveTimeoutDiagnosticSnapshot({ ...input, getLiveHandle: () => this.strictLiveHandle(input.connectionId), knownSecrets: () => this.knownSecrets() });
  }

  async pollOnce(connectionId: string): Promise<void> { await this.sync(connectionId); }

  isLive(connectionId: string): boolean { const runtime = this.runtimes.get(connectionId); return Boolean(runtime?.session && runtime.connection === "connected"); }
  ensureDefaultTaskDirectory(connectionId: string): Promise<string | null> { return liveSessionDefaultTaskDirectory(this.liveHistorySession(connectionId) ? this.runtimes.get(connectionId) : undefined); }
  supportsWorkspaceLabels(connectionId: string): boolean | null { return this.liveHistorySession(connectionId)?.supportsWorkspaceLabels() ?? null; }
  inspectWorkspaceLabels(connectionId: string, workspaceId: string, expectedEndpointGeneration: number): Promise<WorkspaceLabelsInspection> { return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).inspectWorkspaceLabels(workspaceId); }
  setWorkspaceLabel(connectionId: string, workspaceId: string, label: WorkspaceLabelSpec, assigned: boolean, expectedEndpointGeneration: number): Promise<SetWorkspaceLabelResult> { return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).setWorkspaceLabel(workspaceId, label, assigned); }
  inspectWorkspaceTitle(connectionId: string, workspaceId: string, expectedEndpointGeneration: number): Promise<WorkspaceTitleInspection> { return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).inspectWorkspaceTitle(workspaceId); }
  setWorkspaceTitle(connectionId: string, workspaceId: string, title: string, expectedEndpointGeneration: number): Promise<SetWorkspaceTitleResult> { return this.requireLiveEndpoint(connectionId, expectedEndpointGeneration).setWorkspaceTitle(workspaceId, title); }
  liveServerId(connectionId: string): string | null { return this.liveHistorySession(connectionId)?.getServerId?.()?.trim() || null; }
  async updateAgentLabels(connectionId: string, agentId: string, labels: Record<string, string>, expectedEndpointGeneration: number): Promise<void> { const session = this.requireLiveEndpoint(connectionId, expectedEndpointGeneration); if (!session.updateAgentLabels) throw new Error("Paseo host session does not support updating labels."); await session.updateAgentLabels(agentId, labels); }

  private requireLive(connectionId: string): DeskSession {
    const runtime = this.runtimes.get(connectionId);
    if (!runtime?.session || runtime.connection !== "connected") {
      const error = new Error("这条连接当前不是实时的，没有发送。");
      (error as { code?: string }).code = "not_live";
      throw error;
    }
    return runtime.session;
  }

  private async withHistorySession<T>(connectionId: string, run: (session: DeskSession) => Promise<T>): Promise<T> {
    const live = this.liveHistorySession(connectionId);
    if (live) return run(live);
    const connection = this.store.connections.getConnection(connectionId);
    if (!connection) throw Object.assign(new Error("Connection not found."), { code: "not_found" });
    const session = this.opener(this.openConfig(connectionId, connection, `folio-history-${connectionId}`, false));
    const owned = ![...this.runtimes.values()].some((runtime) => runtime.session === session);
    try {
      await session.connect();
    } catch (error) {
      if (owned) await session.close().catch(() => undefined);
      const failure = error instanceof Error ? error : new Error("Connection failed.");
      throw Object.assign(failure, { code: "not_live" });
    }
    try {
      return await run(session);
    } finally {
      if (owned) await session.close().catch(() => undefined);
    }
  }

  private strictLiveHandle(connectionId: string): LiveActivitySessionHandle | null {
    if (this.closed) return null;
    const runtime = this.runtimes.get(connectionId);
    const current = this.store.connections.getConnection(connectionId);
    if (!runtime?.session || !current || runtime.endpointGeneration !== current.endpoint_generation) return null;
    this.applyConnectionState(connectionId, runtime.session.getConnectionState());
    if (runtime.connection !== "connected" || runtime.subscription !== "healthy" || !runtime.snapshotReady) return null;
    return {
      session: runtime.session,
      epoch: runtime.sessionEpoch,
      watchGen: runtime.watchGen,
      endpointGeneration: runtime.endpointGeneration,
    };
  }

  private liveHistorySession(connectionId: string): DeskSession | null {
    const live = this.runtimes.get(connectionId);
    const current = this.store.connections.getConnection(connectionId);
    if (live?.session && live.connection === "connected" && current && live.endpointGeneration === current.endpoint_generation) {
      return live.session;
    }
    return null;
  }

  private historyError(error: unknown): string {
    const raw = error instanceof Error ? error.message : "Failed to read history.";
    return redactSensitiveText(raw, this.knownSecrets()).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]");
  }

  private requireLiveEndpoint(connectionId: string, expectedEndpointGeneration: number): DeskSession {
    const session = this.requireLive(connectionId);
    if (this.store.connections.getConnection(connectionId)?.endpoint_generation !== expectedEndpointGeneration
      || this.runtimes.get(connectionId)?.endpointGeneration !== expectedEndpointGeneration) {
      throw liveReadError("not_live", "Paseo 连接端点已变化。");
    }
    return session;
  }

  private scheduleSummary(connectionId: string, connectionName: string, raw: ScheduleRecordRaw): ScheduleSummaryDto {
    return presentSummary(connectionId, connectionName, raw, this.knownSecrets());
  }

  private async withSchedule<T>(connectionId: string, run: (session: DeskSession) => Promise<T>, kind: "read" | "write" = "read"): Promise<T> {
    try {
      return await run(this.requireLive(connectionId));
    } catch (error) {
      throw this.scheduleHttpError(error, kind);
    }
  }

  private listSchedulesBounded(session: DeskSession): Promise<ScheduleRecordRaw[]> {
    const work = session.listSchedules();
    void work.catch(() => undefined);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error("schedule list timed out"), { code: "schedule_list_timeout" }));
      }, this.scheduleListTimeoutMs);
      work.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private scheduleHttpError(error: unknown, kind: "read" | "write"): HttpError {
    if (error instanceof HttpError) return error;
    const code = this.readCode(error);
    if (code === "not_live") return httpError(409, "not_live", "connection.not_live");
    if (code === "mcp_injection_disabled") return httpError(400, "mcp_injection_disabled", "schedule.mcp_injection_disabled");
    if (error instanceof Error && error.message.includes("定时任务不存在")) return httpError(404, "not_found", "host.schedule_not_found");
    const attached = readExplained(error);
    if (kind === "write" && (attached?.code === "schedule_timeout" || isScheduleTimeout(error))) {
      const timeout = httpError(504, "schedule_timeout", "host.schedule_timeout");
      return adoptExplainedHint(timeout, attached);
    }
    if (attached || isScheduleCapabilityFailure(error) || isScheduleProtocolMismatch(error)) {
      const explained = this.cleanScheduleError(attached ?? explainScheduleError(error));
      return explainedToHttpError(502, explained);
    }
    const safe = redactSensitiveText(error instanceof Error ? error.message : "", this.knownSecrets());
    if (!safe) return httpError(502, "paseo_unavailable", "host.schedule_operation_failed");
    return new HttpError(502, "paseo_unavailable", safe);
  }

  private cleanScheduleError(error: ExplainedError): ExplainedError {
    const secrets = this.knownSecrets();
    return rewriteExplained(scrubExplained(error), (text) => redactSensitiveText(text, secrets));
  }

  private readCode(error: unknown): string {
    if (!error || typeof error !== "object" || !("code" in error)) return "";
    return typeof error.code === "string" ? error.code : "";
  }

  private openConfig(
    id: string,
    connection: { url: string; transport: string; relay_security: string | null },
    clientId: string,
    reconnect = true,
  ): OpenConfig {
    if (connection.transport === "relay") {
      const key = this.secrets.getDaemonKey(id);
      if (!key) {
        const explained: ExplainedError = explainedError("relay_key_missing", "host.relay_key_missing");
        throw Object.assign(new Error(explained.message), { explained });
      }
      return {
        url: connection.url,
        password: this.secrets.get(id),
        clientId,
        connectTimeoutMs: 15_000,
        reconnect,
        e2ee: {
          enabled: true,
          daemonPublicKeyB64: key,
          ...(connection.relay_security === "protected" ? { minimumMode: "protected" as const } : {}),
        },
      };
    }
    return {
      url: connection.url,
      password: this.secrets.get(id),
      clientId,
      reconnect,
    };
  }

  private scrub(id: string, error: unknown): ExplainedError {
    const explained = (error as { explained?: ExplainedError }).explained ?? explainConnectError(error);
    return scrubExplained(explained, [this.secrets.get(id), this.secrets.getDaemonKey(id)]);
  }

  private requireConnection(id: string) {
    const connection = this.store.connections.getConnection(id);
    if (connection && connection.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    if (!connection) {
      const error = new Error("连接不存在。");
      (error as { status?: number }).status = 404;
      throw error;
    }
    return connection;
  }

  private runtime(id: string): Runtime {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      const stored = this.store.connections.listObservations(id);
      this.observations.hydrate(id, stored);
      runtime = {
        session: null,
        release: null,
        connection: "idle",
        snapshotReady: false,
        announced: false,
        subscription: "none",
        observedAt: latestObservedAt(stored),
        agents: new Map(stored.map((row) => [row.agent_id, JSON.parse(row.payload_json) as NormalizedAgent])),
        lastError: null,
        compatWarning: null,
        retryAttempt: 0,
        nextRetryAt: null,
        watchGen: 0,
        endpointGeneration: -1,
        sessionEpoch: 0,
      };
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  private observationTargetCurrent(id: string): boolean {
    const runtime = this.runtimes.get(id);
    const connection = this.store.connections.getConnection(id);
    return Boolean(runtime && connection && runtime.endpointGeneration === connection.endpoint_generation);
  }

  private clearRetry(runtime: Runtime): void {
    clearTimeout(runtime.retryTimer);
    runtime.retryTimer = undefined;
    runtime.nextRetryAt = null;
  }

  private scheduleRetry(id: string, expectedGen: number): void {
    if (this.closed) return;
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.watchGen !== expectedGen) return;
    const connection = this.store.connections.getConnection(id);
    if (!connection || connection.watch_enabled !== 1) return;
    this.clearRetry(runtime);
    const attempt = runtime.retryAttempt;
    const delayMs = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(attempt, 10));
    runtime.retryAttempt = attempt + 1;
    runtime.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    runtime.retryTimer = setTimeout(() => {
      runtime.retryTimer = undefined;
      if (this.closed || runtime.watchGen !== expectedGen) return;
      const latest = this.store.connections.getConnection(id);
      if (!latest || latest.watch_enabled !== 1) {
        runtime.nextRetryAt = null;
        this.emitWorkflowState(id);
        return;
      }
      const task = this.retryWatch(id, expectedGen);
      this.track(task);
    }, delayMs);
    runtime.retryTimer.unref?.();
    this.emitWorkflowState(id);
  }

  private async retryWatch(id: string, expectedGen: number): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.watchGen !== expectedGen || this.closed) return;
    const connection = this.store.connections.getConnection(id);
    if (!connection || connection.watch_enabled !== 1) return;
    runtime.nextRetryAt = null;
    runtime.connection = "connecting";
    runtime.snapshotReady = false;
    runtime.announced = false;
    this.emitWorkflowState(id);
    let session: DeskSession | null = null;
    try {
      session = this.opener(this.openConfig(id, connection, `folio-watch-${id}`));
      if (this.closed || runtime.watchGen !== expectedGen) {
        await session.close().catch(() => undefined);
        return;
      }
      runtime.session = session;
      runtime.sessionEpoch += 1;
      runtime.endpointGeneration = connection.endpoint_generation;
      await session.connect();
      if (this.closed || runtime.watchGen !== expectedGen) {
        await session.close().catch(() => undefined);
        return;
      }
      this.rememberServerId(id, session, connection.endpoint_generation);
      runtime.connection = this.phase(session.getConnectionState().status);
      this.emitWorkflowState(id);
      const release = await session.subscribeAgents(
        (agents, complete) => this.publish(id, agents, "healthy", expectedGen, complete),
        (phase, warning) => {
          const current = this.runtimes.get(id);
          if (!current || current.watchGen !== expectedGen) return;
          current.subscription = phase;
          if (warning) { current.compatWarning = warning; current.compatWarningError = session?.compatWarningError ?? null; }
        },
      );
      if (this.closed || runtime.watchGen !== expectedGen) {
        await release().catch(() => undefined);
        await session.close().catch(() => undefined);
        return;
      }
      const current = this.store.connections.getConnection(id);
      if (!current || current.endpoint_generation !== runtime.endpointGeneration) {
        await release().catch(() => undefined);
        await session.close().catch(() => undefined);
        return;
      }
      runtime.release = release;
      runtime.compatWarning = session.compatWarning;
      runtime.compatWarningError = session.compatWarningError ?? null;
      runtime.lastError = null;
      runtime.disconnectReason = undefined;
      runtime.retryAttempt = 0;
      runtime.nextRetryAt = null;
      runtime.connection = this.phase(session.getConnectionState().status);
      this.emitWorkflowState(id);
      this.notifyOnline(id);
      this.poll(id);
    } catch (error) {
      const explained = this.scrub(id, error);
      if (session) await session.close().catch(() => undefined);
      if (this.closed || runtime.watchGen !== expectedGen) return;
      runtime.subscription = "error";
      runtime.lastError = explained;
      runtime.session = null;
      runtime.sessionEpoch += 1;
      if (isTerminalConnectError(explained)) {
        runtime.connection = "error";
        runtime.retryAttempt = 0;
        runtime.nextRetryAt = null;
        this.emitWorkflowState(id);
        this.store.connections.updateConnection(id, { watch_enabled: 0, updated_at: new Date().toISOString() });
      } else {
        runtime.connection = "connecting";
        this.scheduleRetry(id, expectedGen);
      }
    }
  }

  private publish(id: string, agents: NormalizedAgent[], subscription: SubscriptionPhase, watchGen: number, complete = true): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.watchGen !== watchGen || !runtime.session) return;
    const current = this.store.connections.getConnection(id);
    if (!current || current.endpoint_generation !== runtime.endpointGeneration) return;
    this.applyConnectionState(id, runtime.session.getConnectionState());
    if (!complete && !runtime.snapshotReady) return;
    const known = this.secrets.allValues();
    const clean = agents.map((agent) => redactAgentSnapshot(agent, known));
    runtime.agents = new Map(clean.map((agent) => [agent.id, agent]));
    runtime.observedAt = new Date().toISOString();
    runtime.subscription = subscription;
    runtime.snapshotReady = runtime.connection === "connected";
    this.observations.applySnapshot(id, clean, runtime.observedAt, watchGen);
    if (runtime.connection !== "connected") this.observations.flush(id);
    this.emitWorkflowState(id);
    for (const listener of this.agentListeners) {
      try { listener(id, clean); } catch (error) {
        console.warn("[folio] 代理快照监听失败", error instanceof Error ? error.name : "error");
      }
    }
  }

  onServerIdChanged(listener: (connectionId: string, serverId: string) => void): () => void { this.serverIdListeners.add(listener); return () => { this.serverIdListeners.delete(listener); }; }

  private rememberServerId(id: string, session: DeskSession, endpointGeneration: number): void {
    const next = session.getServerId?.()?.trim() ?? "";
    const current = this.store.connections.getConnection(id);
    if (!current || current.endpoint_generation !== endpointGeneration || !next || current.server_id === next) return;
    this.store.connections.updateConnection(id, { server_id: next, updated_at: new Date().toISOString() });
    for (const listener of this.serverIdListeners) {
      try { listener(id, next); } catch (error) { console.warn("[folio] 宿主机标识变更监听失败", error instanceof Error ? error.name : "error"); }
    }
  }

  private poll(id: string): void {
    const runtime = this.runtime(id);
    clearInterval(runtime.poll);
    runtime.poll = setInterval(() => { void this.sync(id); }, 2000);
    runtime.poll.unref?.();
  }

  private async sync(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime?.session) return;
    const expectedGen = runtime.watchGen;
    const previous = runtime.connection;
    this.applyConnectionState(id, runtime.session.getConnectionState());
    if (runtime.watchGen !== expectedGen) return;
    if (runtime.connection !== "connected") {
      if (runtime.connection === "disposed" || runtime.connection === "error") {
        const connection = this.store.connections.getConnection(id);
        if (connection?.watch_enabled === 1 && !runtime.retryTimer) {
          const session = runtime.session;
          const release = runtime.release;
          runtime.session = null;
          runtime.sessionEpoch += 1;
          runtime.release = null;
          runtime.restoringGen = undefined;
          runtime.restoreToken = undefined;
          clearInterval(runtime.poll);
          runtime.poll = undefined;
          if (release) void release().catch(() => undefined);
          if (session) void session.close().catch(() => undefined);
          runtime.connection = "connecting";
          this.scheduleRetry(id, expectedGen);
        }
      }
      return;
    }
    if (previous !== "connected" || !runtime.snapshotReady) {
      await this.restoreSnapshot(id, expectedGen);
    }
  }

  private applyConnectionState(id: string, state: DeskConnectionState): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    const next = this.phase(state.status);
    const replaced = next === "connected" && runtime.connection === "connected" && runtime.sdkEpoch !== undefined
      && state.epoch !== undefined && runtime.sdkEpoch !== state.epoch;
    const invalidated = replaced || (runtime.connection === "connected" && next !== "connected");
    if (invalidated) this.observations.flush(id);
    runtime.connection = next;
    runtime.sdkEpoch = state.epoch;
    runtime.sdkAttempt = state.attempt;
    if (state.reason) runtime.disconnectReason = state.reason;
    if (replaced || next !== "connected") {
      runtime.snapshotReady = false;
      runtime.announced = false;
      runtime.restoringGen = undefined;
      runtime.restoreToken = undefined;
      if (invalidated) runtime.sessionEpoch += 1;
      if (runtime.subscription === "healthy") runtime.subscription = "restoring";
    }
    this.emitWorkflowState(id);
  }

  private async restoreSnapshot(id: string, expectedGen: number): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime?.session) return;
    if (runtime.restoringGen === expectedGen && runtime.restoreToken) return;
    const token = Symbol("restore");
    const session = runtime.session;
    const epoch = runtime.sessionEpoch;
    const endpointGeneration = runtime.endpointGeneration;
    runtime.restoringGen = expectedGen;
    runtime.restoreToken = token;
    runtime.subscription = "restoring";
    try {
      const agents = await session.listAgents();
      if (runtime.watchGen !== expectedGen || runtime.session !== session || runtime.sessionEpoch !== epoch) return;
      if (runtime.snapshotReady) return; // A full subscription snapshot already restored this link.
      const current = this.store.connections.getConnection(id);
      if (!current || current.endpoint_generation !== endpointGeneration) return;
      runtime.lastError = null;
      runtime.disconnectReason = undefined;
      this.publish(id, agents, "healthy", expectedGen);
      this.notifyOnline(id);
    } catch (error) {
      if (runtime.watchGen !== expectedGen || runtime.session !== session || runtime.sessionEpoch !== epoch) return;
      runtime.subscription = "error";
      runtime.lastError = this.scrub(id, error);
      this.emitWorkflowState(id);
    } finally {
      if (runtime.restoreToken === token) {
        runtime.restoreToken = undefined;
        if (runtime.restoringGen === expectedGen) runtime.restoringGen = undefined;
      }
    }
  }

  private notifyOnline(id: string): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.connection !== "connected" || !runtime.snapshotReady || runtime.announced) return;
    runtime.announced = true;
    for (const listener of this.onlineListeners) {
      try { listener(id); } catch (error) {
        console.warn("[folio] 连接恢复监听失败", error instanceof Error ? error.name : "error");
      }
    }
  }

  private emitWorkflowState(id: string): void {
    if (this.closed || this.workflowListeners.size === 0) return;
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    const state = this.workflowConnectionState(id);
    const signature = `${state.phase}\u0000${state.ready ? 1 : 0}\u0000${state.reason ?? ""}\u0000${state.retryAttempt}`;
    if (runtime.workflowStateSignature === signature) return;
    runtime.workflowStateSignature = signature;
    for (const listener of this.workflowListeners) {
      try { listener(id, { ...state }); } catch (error) {
        console.warn("[folio] 连接状态监听失败", error instanceof Error ? error.name : "error");
      }
    }
  }

  private safeReason(runtime: Runtime): string | null {
    if (runtime.connection === "disconnected" && !runtime.session) return null;
    const raw = runtime.disconnectReason ?? runtime.lastError?.message ?? null;
    if (!raw) return null;
    const known = this.secrets.allValues();
    return redactSensitiveText(raw, known).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[redacted-url]");
  }

  private phase(status: string): ConnectionPhase { return PHASES.has(status as ConnectionPhase) ? (status as ConnectionPhase) : "error"; }
}
