import type { HostControlFeaturesDto, NormalizedAgent } from "./connection.js";
import type { ChatBinding, ChatDelivery, ChatPage } from "./stage-chat.js";

export type { HostControlFeaturesDto };

export const DICTATION_AUDIO_FORMAT = "audio/pcm;rate=16000;bits=16";

export type DictationStartResponseDto = {
  dictationId: string;
  format: string;
  maxDurationMs: number;
  idleTimeoutMs: number;
  chunkMaxBytes: number;
};

export type DictationChunkResponseDto = {
  ok: true;
  seq: number;
  ackSeq: number;
};

export type DictationFinishResponseDto = {
  dictationId: string;
  text: string;
};

export type DictationCancelResponseDto = {
  ok: true;
};

export type ManagedTaskSummaryDto = {
  taskId: string;
  taskTitle: string;
  status: string;
  stageId?: string;
  stageName?: string;
  runId?: string;
};

export type WorkspaceKindDto = "directory" | "worktree" | "checkout" | "local_checkout";

export type WorkspaceSummaryDto = {
  id: string;
  connectionId: string;
  connectionName: string;
  projectId: string | null;
  projectName: string | null;
  projectRootPath: string | null;
  workspaceDirectory: string | null;
  workspaceKind: WorkspaceKindDto;
  name: string;
  title: string | null;
  branch: string | null;
  baseBranch: string | null;
  status: string;
  activityAt: string | null;
  updatedAt: string | null;
  archivedAt?: string | null;
  agentCount: number;
  runningCount: number;
  managedTasks: ManagedTaskSummaryDto[];
  paseoUrl?: string | null;
};

export type WorkspaceAgentItemDto = NormalizedAgent & {
  managedTask: ManagedTaskSummaryDto | null;
  boundTask?: ManagedTaskSummaryDto | null;
  paseoUrl?: string | null;
};

export type WorkspaceListResponseDto = {
  connectionId: string;
  connectionName: string;
  workspaces: WorkspaceSummaryDto[];
  hostFeatures: HostControlFeaturesDto;
};

export type WorkspaceDetailResponseDto = {
  connectionId: string;
  connectionName: string;
  endpointGeneration: number;
  workspace: WorkspaceSummaryDto;
  agents: WorkspaceAgentItemDto[];
  managedTaskOwner: ManagedTaskSummaryDto | null;
  hostFeatures: HostControlFeaturesDto;
};

export type WorkspaceRecentResponseDto = {
  workspaces: WorkspaceSummaryDto[];
  degradedConnections: string[];
};

export type DirectorySuggestionEntryDto = {
  path: string;
  kind: "file" | "directory";
};

export type DirectorySuggestionsResponseDto = {
  directories: string[];
  entries: DirectorySuggestionEntryDto[];
  error: string | null;
};

export type WorkspaceArchiveWarningDto = {
  message: string;
  code?: string;
};

export type WorkspaceArchiveResponseDto =
  | { ok: true; workspaceId: string; archivedAt: string }
  | { status: "unknown"; reason: "unconfirmed"; workspaceId: string };

export type WorkspaceRecoveryDto =
  | { kind: "recoverable"; workspaceId: string; workspaceName: string; action: string; branch: string | null }
  | { kind: "unavailable"; workspaceId: string; reason: string; message: string };

export type AgentQueueItemDto = {
  id: string;
  seq: number;
  enqueuedAt: string;
  text: string;
  attachmentCount: number;
};

export type AgentQueueResponseDto = {
  held: boolean;
  items: AgentQueueItemDto[];
};

export type AgentCommandDto = {
  name: string;
  description: string;
  argumentHint: string;
  kind: "command" | "skill";
};

export type AgentCommandsResponseDto = {
  commands: AgentCommandDto[];
  error: string | null;
};

export type UploadedAttachmentReceiptDto = {
  uploadId: string;
  fileName: string;
  mimeType: string;
  size: number;
  role?: "image";
};

export type FreeChatTimelineResponseDto =
  | (ChatBinding & ChatPage & { available: true; archived: boolean; agent: WorkspaceAgentItemDto | null })
  | { available: false; reason: string; entries: [] };

export type FreeChatSendResponseDto = ChatDelivery & (
  | { status: "accepted"; deliveryStatus: "queued" | "steered" | "sent" }
  | { status: "unknown"; reason: "unconfirmed" }
);

export type SubagentItemDto = {
  id: string;
  source: "fleet" | "provider";
  parentAgentId: string;
  parentSubagentId: string | null;
  provider: string;
  model: string | null;
  title: string | null;
  description: string | null;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
  cwd: string | null;
  workspaceId: string | null;
};

export type SubagentsListResponseDto = {
  subagents: SubagentItemDto[];
  providerSupported: boolean;
};

export type SubagentTimelineResponseDto = {
  subagentId: string;
  source: "fleet" | "provider";
  entries: Array<{
    seq: number;
    kind: "user" | "assistant" | "reasoning" | "tool" | "status";
    text: string;
    timestamp: string;
  }>;
  hasOlder: boolean;
};

export type RewindModeDto = "conversation" | "files" | "both";

export type ProviderSwitchInputDto = {
  provider: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
};

export type ConversationalPromptOutcomeDto = "applied" | "unsupported_provider" | "disabled";

export type CreateWorkspaceResultDto =
  | {
      status: "created";
      workspaceId: string;
      agentId: string | null;
      cwd: string | null;
      title: string | null;
      conversationalPrompt?: ConversationalPromptOutcomeDto;
    }
  | {
      status: "unknown";
      reason: "unconfirmed";
      idempotencyKey: string;
    };

export type CreateFreeAgentResultDto =
  | {
      status: "created";
      agent: WorkspaceAgentItemDto;
    }
  | {
      status: "unknown";
      reason: "unconfirmed";
      idempotencyKey: string;
    };

export type ForkAgentResultDto =
  | {
      status: "created";
      connectionId: string;
      workspaceId: string | null;
      agent: WorkspaceAgentItemDto;
    }
  | {
      status: "unknown";
      reason: "unconfirmed";
      idempotencyKey: string;
    };

export type RestoreAgentResultDto = {
  ok: true;
  agentId: string;
  alreadyActive: boolean;
  usedLegacyRefresh: boolean;
  agent: WorkspaceAgentItemDto;
};

export type RewindAgentResultDto = {
  ok: true;
  appliesLive: boolean;
};
