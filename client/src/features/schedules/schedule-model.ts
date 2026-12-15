import type { ConnectionDto } from "@shared/dto/connection";
import type { ScheduleRunDto, ScheduleRunTaskPreviewDto, ScheduleSummaryDto, ScheduleTargetDto } from "@shared/dto/schedules";
import type { CatalogProject } from "@/lib/catalog-projects";
import type { Translator } from "@/lib/language";
import { locateModel, type ModelCatalog } from "@/lib/model-catalog";
import { message, type DisplayText, type MessageKey } from "@/lib/messages";

export type Catalog = ModelCatalog & {
  projects?: CatalogProject[];
  workspaces?: Array<{ id?: string; cwd: string; title?: string | null }>;
};

export type Draft = {
  connectionId: string;
  targetKind: "new-agent" | "agent";
  agentId: string;
  manualAgentId: string;
  agentQuery: string;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  provider: string;
  modeId: string;
  thinkingOptionId: string;
  cwd: string;
  isolation: "" | "local" | "worktree";
  archiveOnFinish: boolean;
  maxRuns: string;
  expiresAt: string;
  runOnCreate: boolean;
};

export type Selection = { connectionId: string; id: string };

export type EditorState = { mode: "create" } | { mode: "edit"; target: ScheduleSummaryDto };

export type ConfirmTarget = {
  action: "delete" | "run-once";
  connectionId: string;
  connectionName: string;
  scheduleId: string;
  scheduleName: string;
};

export const SCHEDULE_STATUS_KEY = { active: "scheduleStatusActive", paused: "scheduleStatusPaused", completed: "completed" } as const satisfies Record<ScheduleSummaryDto["status"], MessageKey>;
export const RUN_STATUS_KEY = { running: "running", succeeded: "scheduleRunSucceeded", failed: "failed" } as const satisfies Record<ScheduleRunDto["status"], MessageKey>;
export const AGENT_STATUS_KEY = { initializing: "starting", idle: "hostSessionIdle", running: "running", error: "scheduleAgentError", closed: "closed", unknown: "scheduleAgentUnknown" } as const satisfies Record<string, MessageKey>;

export type ImportDialog = {
  connectionId: string;
  scheduleId: string;
  runId: string;
  phase: "loading" | "ready" | "error";
  error: DisplayText | null;
  preview: ScheduleRunTaskPreviewDto | null;
  projectId: string;
  title: string;
};

export function createBody(draft: Draft, agentId: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
    prompt: draft.prompt,
    cadence: {
      type: "cron",
      expression: draft.cron.trim(),
      ...(draft.timezone.trim() ? { timezone: draft.timezone.trim() } : {}),
    },
    ...(draft.maxRuns === "" ? {} : { maxRuns: Number(draft.maxRuns) }),
    ...(draft.expiresAt.trim() ? { expiresAt: draft.expiresAt.trim() } : {}),
    runOnCreate: draft.runOnCreate,
  };
  if (draft.targetKind === "agent") {
    body.target = { type: "agent", agentId };
    return body;
  }
  body.provider = draft.provider.trim();
  body.cwd = draft.cwd.trim();
  if (draft.modeId) body.modeId = draft.modeId;
  if (draft.thinkingOptionId) body.thinkingOptionId = draft.thinkingOptionId;
  if (draft.isolation) body.isolation = draft.isolation;
  body.archiveOnFinish = draft.archiveOnFinish;
  return body;
}

export function editPatch(initial: Draft, draft: Draft, agentLocked: boolean, promptRedacted: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const name = draft.name.trim();
  if (name !== initial.name.trim()) body.name = name === "" ? null : name;
  if (promptRedacted) {
    if (draft.prompt.trim() !== "") body.prompt = draft.prompt;
  } else if (draft.prompt !== initial.prompt) body.prompt = draft.prompt;
  if (draft.cron.trim() !== initial.cron.trim() || draft.timezone.trim() !== initial.timezone.trim()) {
    body.cadence = {
      type: "cron",
      expression: draft.cron.trim(),
      ...(draft.timezone.trim() ? { timezone: draft.timezone.trim() } : {}),
    };
  }
  if (draft.maxRuns !== initial.maxRuns) body.maxRuns = draft.maxRuns === "" ? null : Number(draft.maxRuns);
  if (draft.expiresAt.trim() !== initial.expiresAt.trim()) body.expiresAt = draft.expiresAt.trim() === "" ? null : draft.expiresAt.trim();
  if (agentLocked) return body;
  if (draft.provider.trim() !== initial.provider.trim()) body.provider = draft.provider.trim();
  if (draft.cwd.trim() !== initial.cwd.trim()) body.cwd = draft.cwd.trim();
  if (draft.modeId !== initial.modeId) body.modeId = draft.modeId.trim() === "" ? null : draft.modeId.trim();
  if (draft.thinkingOptionId !== initial.thinkingOptionId) body.thinkingOptionId = draft.thinkingOptionId.trim() === "" ? null : draft.thinkingOptionId.trim();
  if (draft.isolation !== initial.isolation && draft.isolation) body.isolation = draft.isolation;
  if (draft.archiveOnFinish !== initial.archiveOnFinish) body.archiveOnFinish = draft.archiveOnFinish;
  return body;
}

export function promptHasPlaceholder(value: string): boolean {
  return /\[redacted\]|%5Bredacted%5D/i.test(value);
}

export function maxRunsError(value: string): DisplayText | null {
  if (value === "") return null;
  if (!/^[1-9]\d*$/.test(value)) return message("scheduleMaxRunsInteger");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000) return message("scheduleMaxRunsRange");
  return null;
}

export function blankDraft(connectionId: string, mode: "create" | "edit", current: ScheduleSummaryDto | null): Draft {
  if (mode === "create" || !current) {
    return {
      connectionId,
      targetKind: "new-agent",
      agentId: "",
      manualAgentId: "",
      agentQuery: "",
      name: "",
      prompt: "",
      cron: "",
      timezone: "Asia/Shanghai",
      provider: "",
      modeId: "",
      thinkingOptionId: "",
      cwd: "",
      isolation: "",
      archiveOnFinish: false,
      maxRuns: "",
      expiresAt: "",
      runOnCreate: false,
    };
  }
  const target = current?.target.type === "new-agent" ? current.target.config : null;
  const zone = current?.cadence.type === "cron" ? current.cadence.timezone ?? "" : "";
  return {
    connectionId: current.connectionId,
    targetKind: current.target.type === "agent" ? "agent" : "new-agent",
    agentId: current.target.type === "agent" ? current.target.agentId : "",
    manualAgentId: "",
    agentQuery: "",
    name: current?.name ?? "",
    prompt: current?.prompt ?? "",
    cron: current?.cadence.type === "cron" ? current.cadence.expression : "",
    timezone: zone,
    provider: target ? (target.model ? `${target.provider}/${target.model}` : target.provider) : "",
    modeId: target?.modeId ?? "",
    thinkingOptionId: target?.thinkingOptionId ?? "",
    cwd: target?.cwd ?? "",
    isolation: target?.isolation ?? "",
    archiveOnFinish: target?.archiveOnFinish ?? false,
    maxRuns: current?.maxRuns ? String(current.maxRuns) : "",
    expiresAt: current?.expiresAt ?? "",
    runOnCreate: false,
  };
}

export function scheduleTitle(schedule: ScheduleSummaryDto): string {
  return schedule.name?.trim() || schedule.prompt.split("\n")[0] || schedule.id;
}

export function cadenceText(schedule: ScheduleSummaryDto, t: Translator): string {
  if (schedule.cadence.type === "every") return t("scheduleEvery", schedule.cadence.everyMs);
  return schedule.cadence.timezone ? `${schedule.cadence.expression} ${schedule.cadence.timezone}` : schedule.cadence.expression;
}

export function targetText(target: ScheduleTargetDto, t: Translator): string {
  if (target.type === "agent") return t("scheduleExistingAgentLine", target.agentId);
  const config = target.config;
  const model = config.model ? `${config.provider}/${config.model}` : config.provider;
  return t("scheduleNewSessionLine", model, config.modeId || t("defaultProjectBadge"), config.thinkingOptionId || t("defaultProjectBadge"), config.cwd, config.isolation || t("scheduleDefaultIsolation"), config.archiveOnFinish ? t("migrationOn") : t("migrationOff"));
}

export function agentStatusText(status: string, t: Translator): string {
  const key = AGENT_STATUS_KEY[status as keyof typeof AGENT_STATUS_KEY];
  return key ? t(key) : status;
}

export function describedTarget(schedule: ScheduleSummaryDto, connections: ConnectionDto[], t: Translator): { text: string; missing: boolean } {
  if (schedule.target.type !== "agent") return { text: targetText(schedule.target, t), missing: false };
  const agentId = schedule.target.agentId;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  if (connection?.freshness !== "live") return { text: t("scheduleExistingAgentLine", agentId), missing: false };
  const match = (connection.agents ?? []).find((agent) => agent.id === agentId && !agent.archivedAt);
  if (!match) return { text: t("scheduleExistingAgentLine", agentId), missing: true };
  const parts = [match.title || t("scheduleUntitledSession"), agentId, match.model, match.cwd, agentStatusText(match.status, t)].filter((part) => part);
  return { text: t("scheduleExistingAgentLine", parts.join(" · ")), missing: false };
}

export function scheduleTargetChip(schedule: ScheduleSummaryDto, connections: ConnectionDto[], t: Translator): string {
  if (schedule.target.type !== "agent") return t("scheduleNewSessionChip");
  const target = schedule.target;
  const connection = connections.find((item) => item.id === schedule.connectionId);
  const match = connection?.freshness === "live"
    ? (connection.agents ?? []).find((agent) => agent.id === target.agentId && agent.archivedAt == null && agent.title)
    : undefined;
  if (match?.title) return t("scheduleExistingSessionChip", match.title);
  const agentId = target.agentId;
  return t("scheduleExistingSessionChip", agentId.length > 8 ? agentId.slice(0, 8) : agentId);
}

export function selectableAgents(connection: ConnectionDto | undefined): ConnectionDto["agents"] {
  if (!connection) return [];
  return (connection.agents ?? [])
    .filter((agent) => agent.archivedAt == null && !(agent.status === "closed" && agent.resumable !== true))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function agentMatches(agent: ConnectionDto["agents"][number], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [agent.title, agent.id, agent.model, agent.cwd, agent.provider].some((value) => value?.toLowerCase().includes(needle));
}

export function sanitize(catalog: Catalog | null, draft: Draft): Draft {
  const located = locateModel(catalog, draft.provider);
  if (!located.provider || !located.model) return draft;
  const modes = new Set(located.provider.modes.map((item) => item.id));
  const thinking = new Set((located.model.thinkingOptions ?? []).map((item) => item.id));
  return {
    ...draft,
    modeId: draft.modeId && modes.has(draft.modeId) ? draft.modeId : "",
    thinkingOptionId: draft.thinkingOptionId && thinking.has(draft.thinkingOptionId) ? draft.thinkingOptionId : "",
  };
}
