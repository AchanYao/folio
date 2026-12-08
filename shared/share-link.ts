import type { StageKind, StageRunStatus, TaskStageStatus, TaskStatus, WorkflowState } from "./types.js";

export const SHARE_HEADER = "x-folio-share-token";
export const SHARE_MIN_MS = 10 * 60 * 1000;
export const SHARE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
export const SHARE_PRESETS = {
  "1h": 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
} as const;

export type SharePreset = keyof typeof SHARE_PRESETS;
export type ShareLinkStatus = "active" | "expired" | "revoked";

export type ShareLinkMeta = {
  id: string;
  createdAt: string;
  expiresAt: string;
  includeComments: boolean;
  includeWorkflow: boolean;
  status: ShareLinkStatus;
};

export type ShareRunView = {
  attempt: number;
  status: StageRunStatus;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  wakeAt: string | null;
  deliverySummary: string | null;
};

export type ShareStageView = {
  position: number;
  name: string;
  status: TaskStageStatus;
  isCurrent: boolean;
  latestRun: ShareRunView | null;
  kind?: StageKind;
  autoAdvance?: boolean;
  promptTemplate?: string;
};

export type ShareCommentView = {
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  createdAt: string;
};

export type ShareView = {
  expiresAt: string;
  includeComments: boolean;
  includeWorkflow: boolean;
  task: {
    title: string;
    status: TaskStatus;
    workflowState: WorkflowState;
    updatedAt: string;
    completedAt: string | null;
    closedAt: string | null;
    currentStage: { position: number; total: number; name: string } | null;
  };
  stages: ShareStageView[];
  comments?: ShareCommentView[];
};
