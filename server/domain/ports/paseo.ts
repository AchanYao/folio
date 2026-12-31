import type { AgentUsageDto, NormalizedAgent, PaseoAgentProfileSummary, RunStatus } from "@shared/dto/connection.js";
import type { PaseoWorkspaceLabelColor } from "@shared/paseo-workspace-labels.js";
import type { StageTimeoutDiagnosticResponseDto, StageTimeoutDiagnosticSnippetDto, StageTimeoutDiagnosticToolCallDto } from "@shared/stage-timeout.js";

export type WorkspaceLabelSpec = {
  name: string;
  color: PaseoWorkspaceLabelColor;
};

export type WorkspaceLabelsInspection = {
  found: boolean;
  labels: string[];
};

export type SetWorkspaceLabelResult = {
  found: boolean;
  label: WorkspaceLabelSpec | null;
  workspaceLabels: string[];
};

export type WorkspaceTitleInspection = {
  found: boolean;
  title: string | null;
};

export type SetWorkspaceTitleResult = {
  found: boolean;
  title: string | null;
};

export type HistoryProject = { projectName: string | null; rootPath: string | null };

export type HistoryAgentRecord = { agent: NormalizedAgent; project: HistoryProject | null };

/** One waitForFinish receipt. finalActivity is the snapshot taken beside the end event, not the event's identity. */
export type FinalActivity = {
  status: string;
  turnId: string | null;
  permissions: number;
};

export type WaitReceipt = {
  status: RunStatus;
  error: string | null;
  lastMessage: string | null;
  turnId?: string | null;
  finalActivity?: FinalActivity | null;
  waitingOn?: number;
  lastUsage?: AgentUsageDto;
  usageUpdatedAt?: string;
  usageScopeKey?: string | null;
};

export type FastCapability = "fast_mode" | "service_tier" | "unsupported" | "unavailable";
export type FastUnavailable = "unsupported" | "unavailable";
export type CandidateFast = {
  fast?: boolean;
  onFastUnavailable?: (reason: FastUnavailable) => void;
};

export type CreateAgentOptions = CandidateFast & {
  provider: string;
  cwd: string;
  title: string;
  prompt: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  systemPrompt?: string;
  mcpServers?: Record<string, unknown>;
  toolPolicy?: unknown;
  env?: Record<string, string>;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  worktree?: { mode: "branch-off"; newBranch: string; base?: string };
  workspaceId?: string;
};

export type CreatedAgent = {
  agentId: string;
  title: string | null;
  status: string;
  workspaceId: string | null;
  cwd: string | null;
};

export type CreationPhase = "accepted" | "workspace_ready" | "agent_ready" | "prompt_started" | "completed" | "failed";

export type CreationLedgerSnapshot = {
  kind: "agent";
  idempotencyKey: string;
  revision: number;
  phase: CreationPhase;
  workspaceId: string | null;
  agentId: string | null;
  error: string | null;
  outcomeUnknown: boolean;
};

/** Host reply. A thrown error is transport: not sent, or sent with an unknown outcome. */
export type ProviderSwitchCall = {
  accepted: true;
  agent: NormalizedAgent | null;
  deliveryStatus: "queued" | null;
} | {
  accepted: false;
  reason: string;
  agent: NormalizedAgent | null;
};

export type CatalogProject = {
  id: string;
  name: string;
  rootPath: string;
  kind?: string;
};

/**
 * Strict connection observation for the workflow layer. `ready` means this
 * bridge currently holds a connected session and a published snapshot for the
 * same watch generation and endpoint generation. A snapshot from an older
 * generation can never flap a new generation ready.
 */
export type WorkflowConnectionState = {
  phase: string;
  ready: boolean;
  reason: string | null;
  retryAttempt: number;
};

export type ObservationTarget = {
  runId: string;
  connectionId: string;
  agentId: string;
  candidateIndex: number;
  turnGeneration: number;
};

export type ObservationTicket = ObservationTarget & { generation: number; check: number };

export type ObservationFailure = { ok: false; reason: string; unreachable: boolean };

export type ObservationAnswer<T> = { ok: true; value: T } | ObservationFailure;

export type CommandOutcome<T> = { kind: "accepted"; value: T } | { kind: "rejected" | "not_sent" | "unknown"; reason: string };

export type WorkflowObservation =
  | { kind: "connection"; connectionId: string; generation: number; state: WorkflowConnectionState }
  | { kind: "directory"; connectionId: string; generation: number; agents: NormalizedAgent[]; first: boolean }
  | { kind: "wait"; ticket: ObservationTicket; serial: number; answer: ObservationAnswer<WaitReceipt> }
  | { kind: "check"; ticket: ObservationTicket; answer: ObservationAnswer<NormalizedAgent | null>; finish?: WaitReceipt }
  | { kind: "retry"; runId: string };

export type PromptTurn = { kind: "active"; turnId: string }
  | { kind: "observed"; previousTurnId: string | null; snapshot: NormalizedAgent };

export type SettledTurnIdentity = { kind: "turn"; turnId: string }
  | { kind: "reuse_message"; messageId: string; previousTurnId: string | null }
  | { kind: "single_initial_turn" };

export type SettledTurnUsageProof = { kind: "verified" } | { kind: "inconclusive" } | { kind: "invalidated" };

export type TimelineMessage = {
  role: "user" | "assistant";
  text: string;
  at: string | null;
};

export type TimelineExcerpt = { agent: NormalizedAgent; entries: TimelineMessage[]; truncated: boolean };

/** One in-flight tool call observed at the tail of a closed turn. */
export type ClosedTurnTool = {
  name: string;
  detailType: string;
  command?: string | null;
  target?: string | null;
  mcp?: boolean;
};

/** What the tail of a resumable closed turn proves about how it ended. */
export type ClosedTurnInspection =
  | { kind: "finished"; lastMessage: string | null }
  | { kind: "interrupted"; runningTools: ClosedTurnTool[]; loadingCompaction: boolean }
  | { kind: "unverified"; reason: string }
  | { kind: "retry" };

export type CreationInspectResult =
  | { supported: false }
  | { supported: true; snapshot: CreationLedgerSnapshot | null; error: string | null };

export type SwitchAgentModelOptions = CandidateFast & {
  provider: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
};

export type SwitchAgentProviderOptions = SwitchAgentModelOptions & {
  text: string;
  messageId: string;
};

export type PaseoCatalog = {
  providers: Array<{
    id: string;
    label: string;
    enabled: boolean;
    status: string;
    error?: string | null;
    message?: string | null;
    modes: Array<{ id: string; label: string; isUnattended?: boolean }>;
    models: Array<{ id: string; label: string; thinkingOptions?: Array<{ id: string; label: string }>; isDefault?: boolean }>;
  }>;
  profiles?: PaseoAgentProfileSummary[];
  workspaces: Array<{ id: string; cwd: string; title: string | null }>;
  /** Real Paseo projects. Absent only on older in-process fakes; redactCatalog fills it. */
  projects?: CatalogProject[];
};

export type SetupHistoryListing = {
  status: "ok" | "unreachable" | "error";
  agents: HistoryAgentRecord[];
  truncated: boolean;
  error: string | null;
};

/** Archive directory reads must be one complete page. Adapters throw this; the domain layer catches it. */
export class IncompleteArchiveDirectory extends Error {
  constructor() {
    super("Paseo Agent 目录不是单次完整回包（分页、超出上限或格式异常）");
  }
}

type PaseoSendOptions = { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" };

export type MessageDeliveryHostAnchor = {
  timelineEpoch: string | null;
  tailSeq: number | null;
};

export type MessageDeliveryCheckOptions = {
  messageId: string;
  /** Expected canonical payload hash (sha256 hex) for v2 delivery matching. */
  canonicalPayloadHash?: string | null;
  /** True when `messageId` is shared with legacy wake coordination (requires semantic match). */
  coordinatedMessageId?: boolean;
  /** Expected leading text prefixes for semantic verification of a coordinated `messageId`. */
  expectedTextPrefixes?: readonly string[];
  legacyExactIds?: readonly string[];
  /** Required leading text prefixes for semantic match on `legacyExactIds` (e.g. `[Folio 任务已完成]`). */
  legacyExactTextPrefixes?: readonly string[];
  legacyPrefixes?: readonly string[];
  /** Required leading text prefixes for semantic match on `legacyPrefixes` (e.g. `[Folio 任务等待人工]`). */
  legacyPrefixTextPrefixes?: readonly string[];
  /** Optional substrings (at least one must match when non-empty) to distinguish legacy attention reasons. */
  legacyPrefixAnySubstrings?: readonly string[];
  /** Native host timeline anchor captured before first send (replaces wall-clock floor). */
  hostAnchor?: MessageDeliveryHostAnchor | null;
};

export type MessageDeliverySource = "queue" | "timeline";

export type MessageDeliveryCheck =
  | { status: "confirmed"; matchedLegacy: boolean; source?: MessageDeliverySource; hostAnchor?: MessageDeliveryHostAnchor | null; recipientArchived?: boolean }
  | { status: "conflict"; hostAnchor?: MessageDeliveryHostAnchor | null; recipientArchived?: boolean }
  | { status: "absent_in_window"; hostAnchor?: MessageDeliveryHostAnchor | null; recipientArchived?: boolean }
  | { status: "not_found"; hostAnchor?: MessageDeliveryHostAnchor | null; recipientArchived?: boolean }
  | { status: "unknown"; hostAnchor?: MessageDeliveryHostAnchor | null; recipientArchived?: boolean };

export type ParkedTurnHumanMessages = {
  turnId: string;
  openerMessageId: string | null;
  humanMessageIds: string[];
};

export type ChatUploadedFileRef = {
  type: "uploaded_file";
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
  role?: "image";
};

export type ChatSessionHandle = {
  isValid(): boolean;
  supportsQueue(): boolean | null;
  inspectLive(agentId: string): Promise<NormalizedAgent | null>;
  sendQueued(agentId: string, text: string, messageId: string): Promise<void>;
  sendTurn?(
    agentId: string,
    text: string,
    options: {
      messageId: string;
      activeTurnBehavior: "queue" | "steer";
      attachments?: ChatUploadedFileRef[];
    },
  ): Promise<void>;
  inspectMessageDelivery(agentId: string, options: MessageDeliveryCheckOptions): Promise<MessageDeliveryCheck>;
};

/** Raised only before invoking the SDK. An SDK rejection may follow an enqueue. */
export class ChatNotSent extends Error {
  constructor(readonly code: "not_live" | "queue_unsupported") { super(code); }
}

export type StageChatPaseoPort = {
  captureChatSession(connectionId: string, endpointGeneration: number): ChatSessionHandle | null;
  knownSecrets(): string[];
};

/** Methods session-watches actually calls. */
export type SessionWatchPaseoPort = {
  isLive(connectionId: string): boolean;
  liveServerId(connectionId: string): string | null;
  cachedAgent(connectionId: string, agentId: string): NormalizedAgent | null;
  knownSecrets(): string[];
  track(work: Promise<void>): void;
  onWorkflowConnectionState(listener: (connectionId: string, state: WorkflowConnectionState) => void): () => void;
  onAgentsUpdate?(listener: (connectionId: string, agents: NormalizedAgent[]) => void): () => void;
  onAgentArchived?(listener: (connectionId: string, agentId: string, archivedAt: string, endpointGeneration: number) => void): () => void;
  inspectLive(connectionId: string, agentId: string): Promise<NormalizedAgent | null>;
  supportsNonAgentMessageQueue?(connectionId: string): boolean | null;
  captureHostAnchor?(connectionId: string, agentId: string, expectedEndpointGeneration: number): Promise<MessageDeliveryHostAnchor | null>;
  send(connectionId: string, agentId: string, text: string, options: PaseoSendOptions, expectedEndpointGeneration?: number): Promise<void>;
  inspectMessageDelivery(
    connectionId: string,
    agentId: string,
    options: MessageDeliveryCheckOptions,
    expectedEndpointGeneration: number,
  ): Promise<MessageDeliveryCheck>;
};

/** Methods comment notification actually calls. */
export type CommentNotificationPaseoPort = {
  isLive(connectionId: string): boolean;
  inspectLive(connectionId: string, agentId: string): Promise<NormalizedAgent | null>;
  knownSecrets(): string[];
  send(connectionId: string, agentId: string, text: string, options: PaseoSendOptions, expectedEndpointGeneration?: number): Promise<void>;
};

/** Methods task dispatch actually calls. */
export type DispatchPaseoPort = {
  isLive(connectionId: string): boolean;
  inspect(connectionId: string, agentId: string): Promise<NormalizedAgent | null>;
  send(connectionId: string, agentId: string, text: string, options: PaseoSendOptions, expectedEndpointGeneration?: number): Promise<void>;
  track(work: Promise<void>): void;
  wait(connectionId: string, agentId: string, timeoutMs: number): Promise<WaitReceipt>;
};

/** Methods setup-history actually calls. */
export type SetupHistoryPaseoPort = {
  knownSecrets(): string[];
  readSetupHistory(connectionId: string): Promise<SetupHistoryListing>;
  readSetupHistoryExcerpt(connectionId: string, agentId: string): Promise<TimelineExcerpt>;
};

/** Methods setup-task actually calls. */
export type SetupTaskPaseoPort = {
  isLive(connectionId: string): boolean;
  listCatalog(connectionId: string): Promise<PaseoCatalog>;
  listCatalogProjects?(connectionId: string): Promise<CatalogProject[]>;
  ensureDefaultTaskDirectory?(connectionId: string): Promise<string | null>;
};

/** Methods workflow archive actually calls. */
export type WorkflowArchivePaseoPort = {
  isLive(connectionId: string): boolean;
  liveServerId(connectionId: string): string | null;
  knownSecrets(): string[];
  track(work: Promise<void>): void;
  cachedAgent(connectionId: string, agentId: string): NormalizedAgent | null;
  inspect(connectionId: string, agentId: string): Promise<NormalizedAgent | null>;
  archiveAgent(connectionId: string, agentId: string, expectedEndpointGeneration: number): Promise<{ archivedAt: string }>;
  archiveWorkspace(connectionId: string, workspaceId: string, expectedEndpointGeneration: number): Promise<{ workspaceId: string; archivedAt: string | null; error: string | null }>;
  listAgentsForWorkspaceArchive(connectionId: string, expectedEndpointGeneration: number): Promise<NormalizedAgent[]>;
  markAgentArchived(connectionId: string, snapshot: NormalizedAgent, archivedAt: string, expectedEndpointGeneration: number): void;
};

/** Methods the workflow observation collaborator actually calls. */
export type WorkflowObservationPaseoPort = {
  knownSecrets(): string[];
  onWorkflowConnectionState(listener: (connectionId: string, state: WorkflowConnectionState) => void): () => void;
  onAgentsUpdate(listener: (connectionId: string, agents: NormalizedAgent[]) => void): () => void;
  workflowConnectionState(connectionId: string): WorkflowConnectionState;
  sampleWorkflowConnection(connectionId: string): WorkflowConnectionState;
  acceptWorkflowObservation(connectionId: string, agent: NormalizedAgent): void;
  wait(connectionId: string, agentId: string, timeoutMs: number): Promise<WaitReceipt>;
  inspectLive(connectionId: string, agentId: string): Promise<NormalizedAgent | null>;
  listAgentsLive(connectionId: string): Promise<NormalizedAgent[]>;
  matchPromptTurn(connectionId: string, agentId: string, messageId: string, expected: PromptTurn, endpointGeneration: number): Promise<string | null>;
  openingPrompt(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number): Promise<{ messageId: string | null } | null>;
  parkedTurnHumanMessages?(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number): Promise<ParkedTurnHumanMessages | null>;
  inspectClosedTurn(connectionId: string, snapshot: NormalizedAgent, endpointGeneration: number): Promise<ClosedTurnInspection>;
  verifySettledTurnUsage(connectionId: string, snapshot: NormalizedAgent, identity: SettledTurnIdentity, endpointGeneration: number): Promise<SettledTurnUsageProof>;
};

/** Methods WorkflowEngine actually calls, including the slices it passes through. */
export type WorkflowPaseoPort = SetupTaskPaseoPort & WorkflowArchivePaseoPort & WorkflowObservationPaseoPort & {
  inspectCreation(connectionId: string, idempotencyKey: string, endpointGeneration: number): Promise<CreationInspectResult>;
  listArchivedAgents(connectionId: string, endpointGeneration: number): Promise<NormalizedAgent[]>;
  cachedAgents(connectionId: string): NormalizedAgent[];
  createAgent(connectionId: string, options: CreateAgentOptions, expectedEndpointGeneration: number): Promise<CreatedAgent & { endpointGeneration: number }>;
  send(connectionId: string, agentId: string, text: string, options: PaseoSendOptions, expectedEndpointGeneration?: number): Promise<void>;
  /** Recheck workflow ownership after bridge preflight, before calling Paseo. */
  switchAgentModel(connectionId: string, agentId: string, options: SwitchAgentModelOptions, expectedEndpointGeneration: number, canSubmit?: () => boolean, source?: NormalizedAgent): Promise<void>;
  providerSwitching(connectionId: string): boolean | null;
  switchAgentProvider(connectionId: string, agentId: string, options: SwitchAgentProviderOptions, expectedEndpointGeneration: number, canSubmit?: () => boolean): Promise<ProviderSwitchCall>;
  onServerIdChanged?(listener: (connectionId: string, serverId: string) => void): () => void;
  updateAgentLabels(connectionId: string, agentId: string, labels: Record<string, string>, expectedEndpointGeneration: number): Promise<void>;
};

/** Methods workspace-label-sync actually calls. */
export type WorkspaceLabelSyncPaseoPort = {
  isLive(connectionId: string): boolean;
  knownSecrets(): string[];
  track(work: Promise<void>): void;
  cachedAgents(connectionId: string): NormalizedAgent[];
  onWorkflowConnectionState(listener: (connectionId: string, state: WorkflowConnectionState) => void): () => void;
  onAgentsUpdate(listener: (connectionId: string, agents: NormalizedAgent[]) => void): () => void;
  workflowConnectionState(connectionId: string): WorkflowConnectionState;
  supportsWorkspaceLabels(connectionId: string): boolean | null;
  inspectWorkspaceLabels(connectionId: string, workspaceId: string, expectedEndpointGeneration: number): Promise<WorkspaceLabelsInspection>;
  setWorkspaceLabel(
    connectionId: string,
    workspaceId: string,
    label: WorkspaceLabelSpec,
    assigned: boolean,
    expectedEndpointGeneration: number,
  ): Promise<SetWorkspaceLabelResult>;
};

/** Methods workspace-title-sync actually calls. */
export type WorkspaceTitleSyncPaseoPort = {
  isLive(connectionId: string): boolean;
  knownSecrets(): string[];
  track(work: Promise<void>): void;
  cachedAgents(connectionId: string): NormalizedAgent[];
  onWorkflowConnectionState(listener: (connectionId: string, state: WorkflowConnectionState) => void): () => void;
  onAgentsUpdate(listener: (connectionId: string, agents: NormalizedAgent[]) => void): () => void;
  workflowConnectionState(connectionId: string): WorkflowConnectionState;
  inspectWorkspaceTitle(connectionId: string, workspaceId: string, expectedEndpointGeneration: number): Promise<WorkspaceTitleInspection>;
  setWorkspaceTitle(connectionId: string, workspaceId: string, title: string, expectedEndpointGeneration: number): Promise<SetWorkspaceTitleResult>;
};

export type TimeoutDiagnosticTimelineProjection = {
  agent: NormalizedAgent;
  toolCalls: StageTimeoutDiagnosticToolCallDto[];
  assistantSnippets: StageTimeoutDiagnosticSnippetDto[];
};

/** Methods used for on-demand read-only timeout banner diagnostics. */
export type TimeoutDiagnosticPaseoPort = {
  readTimeoutDiagnosticSnapshot(input: {
    connectionId: string;
    agentId: string;
    activeRunningSince: string;
    now: Date;
    expectedEndpointGeneration: number;
  }): Promise<StageTimeoutDiagnosticResponseDto>;
};

/** Full port implemented by the Paseo bridge and injected at the composition root. */
export type PaseoPort = WorkflowPaseoPort & SetupHistoryPaseoPort & WorkspaceLabelSyncPaseoPort & WorkspaceTitleSyncPaseoPort & TimeoutDiagnosticPaseoPort & SessionWatchPaseoPort;
