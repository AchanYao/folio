import type { AgentUsageDto, NormalizedAgent, RunStatus } from "@shared/types.js";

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
  lastUsage?: AgentUsageDto;
  usageUpdatedAt?: string;
  usageScopeKey?: string | null;
};

export type CreateAgentOptions = {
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
