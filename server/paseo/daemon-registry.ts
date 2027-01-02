import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type {
  ActiveTurnBehavior,
  AgentConfigApply,
  AgentForkContextResponseMessage,
  AgentProviderSwitchRequest,
  AgentRewindResponseMessage,
  ArchiveWorkspaceResponseMessage,
  CheckoutDiffUpdate,
  CheckoutStatusResponse,
  CreateTerminalResponse,
  DirectorySuggestionsResponse,
  FileExplorerResponse,
  FileUploadResponse,
  FileWriteResult,
  KillTerminalResponse,
  ListCommandsResponse,
  ListTerminalsResponse,
  QueuedAgentMessagePayload,
  SendAgentMessageRequest,
  SessionOutboundMessage,
  SubscribeTerminalRequest,
  SubscribeTerminalResponse,
  TerminalInput,
  WorkspaceCreateRequest,
  WorkspaceRecoveryState,
} from "@getpaseo/protocol/messages";
import type { HostControlFeaturesDto } from "@shared/dto/workspace-controls.js";
import type { RawTimelinePage } from "./chat-projection.js";
import type { RawAgentProject, RawAgentSnapshot } from "./normalize.js";

export type DaemonWorkspaceEntry = Extract<SessionOutboundMessage, { type: "fetch_workspaces_response" }>["payload"]["entries"][number];
export type DaemonWorkspaceArchiveInspectPayload = Extract<SessionOutboundMessage, { type: "workspace.archive.inspect.response" }>["payload"];
export type DaemonWorkspaceCreatePayload = Extract<SessionOutboundMessage, { type: "workspace.create.response" }>["payload"];
export type DaemonProviderSubagentListPayload = Extract<SessionOutboundMessage, { type: "agent.provider_subagents.list.response" }>["payload"];
export type DaemonProviderSubagentTimelinePayload = Extract<SessionOutboundMessage, { type: "agent.provider_subagents.timeline.get.response" }>["payload"];

export type DaemonUploadedFile = NonNullable<FileUploadResponse["payload"]["file"]>;
export type DaemonFileExplorerDirectoryPayload = NonNullable<FileExplorerResponse["payload"]["directory"]>;
export type DaemonFileReadResult = {
  bytes: Uint8Array;
  mime: string;
  size: number;
  path: string;
  kind: NonNullable<FileExplorerResponse["payload"]["file"]>["kind"];
  modifiedAt: string;
  revision?: string;
};
export type DaemonFileWriteResult = FileWriteResult;
export type DaemonCheckoutStatusPayload = CheckoutStatusResponse["payload"];
export type DaemonCheckoutDiffPayload = Omit<CheckoutDiffUpdate["payload"], "subscriptionId">;

export type DaemonConnectionStatus = { status: string };

export type DaemonDictationEvent =
  | { type: "dictation_stream_ack"; payload: { dictationId: string; ackSeq: number } }
  | { type: "dictation_stream_error"; payload: { dictationId: string; error: string; retryable: boolean } };

export type DaemonTerminalEntry = ListTerminalsResponse["payload"]["terminals"][number];
export type DaemonListTerminalsPayload = ListTerminalsResponse["payload"];
export type DaemonCreateTerminalPayload = CreateTerminalResponse["payload"];
export type DaemonKillTerminalPayload = KillTerminalResponse["payload"];
export type DaemonSubscribeTerminalPayload = SubscribeTerminalResponse["payload"];
export type DaemonTerminalInputMessage = TerminalInput["message"];
export type DaemonTerminalRestoreOptions = SubscribeTerminalRequest["restore"];
export type DaemonTerminalReplayEvent =
  | { type: "begin"; rows?: number; cols?: number; retainedHistoryLines?: number }
  | { type: "data"; data: Uint8Array }
  | { type: "end" };
export type DaemonTerminalStreamEvent = {
  terminalId: string;
  subscriptionId: string;
} & (
  | { type: "output"; data: Uint8Array }
  | { type: "replay"; replay: DaemonTerminalReplayEvent }
);
export type DaemonTerminalObservation = {
  readonly subscriptionId: string | null;
  readonly ready: Promise<DaemonSubscribeTerminalPayload & { subscriptionId?: string }>;
  subscribe(observer: {
    snapshot(snapshot: DaemonSubscribeTerminalPayload): void;
    update(message: SessionOutboundMessage): void;
    binary?(payload: Uint8Array): void;
    error?(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
};

export type DaemonControlAccess = {
  getServerInfoFeatures(): HostControlFeaturesDto;
  fetchWorkspaces(options?: {
    filter?: { query?: string; includeBackground?: boolean };
    page?: { limit: number; cursor?: string };
  }): Promise<{ entries: DaemonWorkspaceEntry[]; pageInfo: { hasMore: boolean; nextCursor: string | null } }>;
  findWorkspace(workspaceId: string): Promise<DaemonWorkspaceEntry | null>;
  createWorkspace(input: {
    source: WorkspaceCreateRequest["source"];
    title?: string;
    idempotencyKey?: string;
    agent?: {
      provider?: AgentProvider;
      cwd?: string;
      model?: string;
      modeId?: string;
      thinkingOptionId?: string;
      title?: string;
      initialPrompt?: string;
      systemPrompt?: string;
      attachments?: SendAgentMessageRequest["attachments"];
    };
  }): Promise<DaemonWorkspaceCreatePayload>;
  setWorkspaceTitle(workspaceId: string, title: string | null): Promise<{ title: string | null }>;
  inspectWorkspaceArchive(workspaceIds: readonly string[]): Promise<DaemonWorkspaceArchiveInspectPayload>;
  archiveWorkspace(workspaceId: string): Promise<ArchiveWorkspaceResponseMessage["payload"]>;
  undoWorkspaceArchive(workspaceId: string): Promise<void>;
  inspectWorkspaceRecovery(workspaceId: string): Promise<WorkspaceRecoveryState>;
  restoreWorkspace(workspaceId: string): Promise<void>;
  getDirectorySuggestions(options: {
    query: string;
    limit?: number;
    cwd?: string;
    includeFiles?: boolean;
    includeDirectories?: boolean;
  }): Promise<DirectorySuggestionsResponse["payload"]>;
  getBranchSuggestions(options: { cwd: string; query?: string; limit?: number }): Promise<{
    branches: string[];
    error: string | null;
  }>;
  fetchAgent(agentId: string): Promise<{ agent: RawAgentSnapshot; project: RawAgentProject | null } | null>;
  createAgent(options: {
    provider: AgentProvider;
    cwd: string;
    workspaceId?: string;
    title?: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    initialPrompt?: string;
    idempotencyKey?: string;
    attachments?: SendAgentMessageRequest["attachments"];
  }): Promise<RawAgentSnapshot>;
  unarchiveAgent?: (agentId: string) => Promise<void>;
  refreshAgent(agentId: string): Promise<unknown>;
  sendMessage(
    agentId: string,
    text: string,
    options: {
      messageId: string;
      activeTurnBehavior: "queue" | "steer";
      attachments?: SendAgentMessageRequest["attachments"];
    },
  ): Promise<{ deliveryStatus?: "queued"; activeTurnBehavior?: string; messageId?: string }>;
  cancelAgent(agentId: string): Promise<void>;
  listAgentQueue(agentId: string): Promise<{ held: boolean; items: QueuedAgentMessagePayload[] }>;
  withdrawAgentQueueItem(agentId: string, messageId: string): Promise<
    | { withdrawn: true; item: QueuedAgentMessagePayload }
    | { withdrawn: false; reason: "not_found" | "already_dispatching" }
  >;
  promoteAgentQueueItem(agentId: string, messageId: string, activeTurnBehavior: ActiveTurnBehavior): Promise<
    | { promoted: true; dispatchedIds?: string[] }
    | { promoted: false; reason: "not_found" | "already_dispatching" }
  >;
  applyAgentConfig(agentId: string, config: AgentConfigApply, options?: { expectedProvider?: AgentProvider }): Promise<unknown>;
  setAgentModel(agentId: string, modelId: string | null, options?: { expectedProvider?: AgentProvider }): Promise<void>;
  setAgentMode(agentId: string, modeId: string, options?: { expectedProvider?: AgentProvider }): Promise<unknown>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null, options?: { expectedProvider?: AgentProvider }): Promise<unknown>;
  switchAgentProvider(agentId: string, options: {
    provider: AgentProvider;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
    text: string;
    messageId: string;
    attachments?: AgentProviderSwitchRequest["attachments"];
    activeTurnBehavior: "queue";
  }): Promise<{ agent?: RawAgentSnapshot; deliveryStatus?: "queued" }>;
  listCommands(agentId: string): Promise<ListCommandsResponse["payload"]>;
  uploadFile(input: { fileName: string; mimeType: string; bytes: Uint8Array }): Promise<FileUploadResponse["payload"]>;
  buildAgentForkContext(agentId: string, options?: {
    boundaryCursor?: { epoch: string; seq: number };
    boundaryMessageId?: string;
  }): Promise<AgentForkContextResponseMessage["payload"]>;
  rewindAgent(agentId: string, messageId: string, mode: "conversation" | "files" | "both"): Promise<AgentRewindResponseMessage["payload"]>;
  listProviderSubagents(parentAgentId: string, options?: { includeArchived?: boolean }): Promise<DaemonProviderSubagentListPayload>;
  fetchProviderSubagentTimeline(parentAgentId: string, subagentId: string, options?: {
    direction?: "tail" | "before" | "after";
    cursor?: { epoch: string; seq: number };
    limit?: number;
  }): Promise<DaemonProviderSubagentTimelinePayload>;
  fetchAgentTimeline(agentId: string, options?: {
    direction?: "tail" | "before" | "after";
    cursor?: { epoch: string; seq: number };
    limit?: number;
    projection?: "projected" | "canonical";
    wholeTurns?: boolean;
  }): Promise<RawTimelinePage>;
  listDirectory?(cwd: string, path: string, requestId?: string): Promise<DaemonFileExplorerDirectoryPayload>;
  readFile?(cwd: string, path: string, requestId?: string, maxBytes?: number, timeout?: number): Promise<DaemonFileReadResult>;
  writeFile?(input: {
    cwd: string;
    path: string;
    content: string;
    contentEncoding?: "utf-8" | "base64";
    expectedModifiedAt: string;
    expectedRevision?: string;
  }): Promise<DaemonFileWriteResult>;
  getCheckoutStatus?(cwd: string, options?: { requestId?: string }): Promise<DaemonCheckoutStatusPayload>;
  getCheckoutDiff?(cwd: string, compare: {
    mode: "uncommitted" | "base" | "all";
    baseRef?: string;
    ignoreWhitespace?: boolean;
  }, requestId?: string): Promise<DaemonCheckoutDiffPayload>;
  subscribeConnectionStatus?: (listener: (status: DaemonConnectionStatus) => void) => () => void;
  subscribeDictationEvents?: (handler: (event: DaemonDictationEvent) => void) => () => void;
  startDictationStream?: (dictationId: string, format: string) => Promise<void>;
  sendDictationStreamChunk?: (dictationId: string, seq: number, audio: string, format: string) => void;
  finishDictationStream?: (dictationId: string, finalSeq: number) => Promise<{ dictationId: string; text: string }>;
  cancelDictationStream?: (dictationId: string) => void;
  listTerminals?: (cwd?: string, requestId?: string, options?: { workspaceId?: string }) => Promise<DaemonListTerminalsPayload>;
  createTerminal?: (cwd: string, name?: string, requestId?: string, options?: { workspaceId?: string; size?: { rows: number; cols: number } }) => Promise<DaemonCreateTerminalPayload>;
  observeTerminal?: (terminalId: string, receive: (event: DaemonTerminalStreamEvent) => void, options?: { restore?: DaemonTerminalRestoreOptions; signal?: AbortSignal; requestId?: string }) => DaemonTerminalObservation;
  sendTerminalInput?: (terminalId: string, message: DaemonTerminalInputMessage) => void;
  killTerminal?: (terminalId: string, requestId?: string) => Promise<DaemonKillTerminalPayload>;
};

const registry = new WeakMap<object, DaemonControlAccess>();

export function registerDaemonAccess(session: object, access: DaemonControlAccess): void {
  registry.set(session, access);
}

export function getDaemonAccess(session: object | null | undefined): DaemonControlAccess | null {
  return session ? (registry.get(session) ?? null) : null;
}

export const EMPTY_HOST_CONTROL_FEATURES: HostControlFeaturesDto = {
  unarchiveAgent: false,
  uploadedImageAttachments: false,
  agentConfigApply: false,
  providerSwitching: false,
  nonAgentMessageQueue: false,
  timelineRewindOperations: false,
  providerSubagents: false,
  workspaceArchiveWarnings: false,
  workspaceArchiveUndo: false,
  workspaceRecovery: false,
  agentForkContext: false,
  dictation: false,
  dictationReason: null,
  realtimeVoice: false,
  realtimeVoiceReason: null,
  workspaceTerminals: false,
};
