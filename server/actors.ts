export type DeskAgentActor = {
  kind: "agent";
  scope: "task_worker" | "admin";
  name: string;
  agentKey: string;
  tokenId: string;
  canApproveHumanStages: boolean;
};

export type RunActor = {
  kind: "run";
  taskId: string;
  stageRunId: string;
  tokenId: string;
  name: string;
};

export type FolioActor = DeskAgentActor | RunActor;

export type FolioVariables = {
  folioActor: FolioActor;
  allowedHosts: Record<string, true>;
};
