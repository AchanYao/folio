export type DeskAgentActor = {
  kind: "agent";
  scope: "admin";
  name: string;
  tokenId: string;
  canApproveHumanStages: true;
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
