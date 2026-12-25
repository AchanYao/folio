import type { TaskStatus, WorkflowState } from "../vocab.js";
import type { TaskDto } from "./task.js";

type ScheduleCadenceDto =
  | { type: "cron"; expression: string; timezone?: string }
  | { type: "every"; everyMs: number };

export type ScheduleTargetDto =
  | { type: "agent"; agentId: string }
  | {
      type: "new-agent";
      config: {
        provider: string;
        model?: string | null;
        cwd: string;
        modeId?: string | null;
        thinkingOptionId?: string | null;
        archiveOnFinish?: boolean;
        isolation?: "local" | "worktree";
        title?: string | null;
        systemPrompt?: string | null;
        mcpServers?: Record<string, Record<string, unknown>>;
      };
    };

export type ScheduleRunDto = {
  id: string;
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "failed" | "succeeded";
  agentId: string | null;
  workspaceId: string | null;
  output: string | null;
  error: string | null;
  importedTask?: ScheduleImportedTaskDto;
};

export type ScheduleImportedTaskDto = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
};

export type ScheduleRunTaskPreviewDto = {
  existingTask: ScheduleImportedTaskDto | null;
  source: {
    connectionId: string;
    connectionName: string;
    scheduleId: string;
    scheduleName: string | null;
    runId: string;
    status: ScheduleRunDto["status"] | null;
    scheduledFor: string | null;
    startedAt: string | null;
    endedAt: string | null;
    agentId: string | null;
    workspaceId: string | null;
  };
  draft: { title: string; description: string };
  truncation: {
    truncated: boolean;
    originalOutputLength: number;
    savedOutputLength: number;
    maxDescriptionLength: number;
  };
  /** Null when the run is already imported. Otherwise binds confirm to this exact description. */
  previewToken: string | null;
};

export type ScheduleRunTaskResultDto = {
  created: boolean;
  deduplicated: boolean;
  task: TaskDto;
};

export type ScheduleSummaryDto = {
  id: string;
  connectionId: string;
  connectionName: string;
  name: string | null;
  prompt: string;
  promptRedacted: boolean;
  cadence: ScheduleCadenceDto;
  target: ScheduleTargetDto;
  status: "active" | "paused" | "completed";
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedAt: string | null;
  expiresAt: string | null;
  maxRuns: number | null;
};

export type ScheduleDetailDto = ScheduleSummaryDto & { runs: ScheduleRunDto[] };

export type HostSchedulesDto = {
  connectionId: string;
  connectionName: string;
  online: boolean;
  error: string | null;
  errorByLanguage?: { "zh-CN": string; en: string };
  schedules: ScheduleSummaryDto[];
};
