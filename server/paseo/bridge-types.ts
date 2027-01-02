import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ExplainedError } from "@shared/dto/common.js";
import type { ConnectionPhase, ExecutionKind, SnapshotFreshness, SubscriptionPhase } from "@shared/liveness.js";

export type AgentView = NormalizedAgent & {
  snapshot: SnapshotFreshness;
  execution: ExecutionKind;
  label: string;
};

export type ConnectionRuntimeView = {
  id: string;
  name: string;
  url: string;
  transport: "direct" | "relay";
  place: string;
  hasPassword: boolean;
  hasRelayKey: boolean;
  watchEnabled: boolean;
  injectFolioMcp: boolean;
  systemPrompt: string;
  defaultChatCwd: string;
  connection: ConnectionPhase;
  subscription: SubscriptionPhase;
  freshness: SnapshotFreshness;
  observedAt: string | null;
  retrying: boolean;
  nextRetryAt: string | null;
  retryAttempt: number;
  lastError: ExplainedError | null;
  compatWarning: string | null;
  agents: AgentView[];
};
