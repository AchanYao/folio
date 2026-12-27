import type { TokenPermission, TokenScope } from "@shared/token-permissions.js";

export type DeskAgentActor = {
  kind: "agent";
  scope: TokenScope;
  name: string;
  tokenId: string;
  tokenPrefix: string;
  permissions: readonly TokenPermission[];
  permissionSet: ReadonlySet<TokenPermission>;
  canApproveHumanStages: boolean;
  createdAt: string;
  expiresAt: string | null;
};

type RunActor = {
  kind: "run";
  taskId: string;
  stageRunId: string;
  tokenId: string;
  name: string;
};

export type SessionWatchActor = {
  kind: "session_watch";
  grantId: string;
  tokenPrefix: string;
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  parentTokenId: string | null;
  requireParentToken: boolean;
  name: string;
};

export type FolioActor = DeskAgentActor | RunActor;

export type FolioVariables = {
  folioActor: FolioActor;
  folioWatchActor?: SessionWatchActor;
  allowedHosts: Record<string, true>;
};
