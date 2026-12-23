import type { AgentActivityPreviewDto, AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import { readParentAgentId } from "@shared/fleet-tree";
import { projectForDirectory } from "@/features/board/free-sessions";
import { translate, type Language } from "@/lib/messages";

export const PROMOTE_TITLE_MAX_LENGTH = 160;

export type PromoteDraft = {
  projectId: string;
  title: string;
  description: string;
  canBindLive: boolean;
  bindDisabledReason: "stale" | "archived" | null;
};

export function defaultProjectForSession(
  projects: readonly ProjectDto[],
  connectionId: string,
  cwd: string,
): ProjectDto | null {
  const active = projects.filter((project) => !project.archivedAt);
  return projectForDirectory(active, connectionId, cwd)
    ?? active.find((project) => project.isDefault)
    ?? active[0]
    ?? null;
}

export function buildPromoteDraft(input: {
  connection: Pick<ConnectionDto, "id" | "name" | "freshness">;
  agent: AgentViewDto;
  projects: readonly ProjectDto[];
  language: Language;
  activityPreview?: AgentActivityPreviewDto | null;
}): PromoteDraft {
  const { connection, agent, projects, language, activityPreview } = input;
  const project = defaultProjectForSession(projects, connection.id, agent.cwd);
  const rawTitle = agent.title?.trim() || agent.id;
  const title = rawTitle.length > PROMOTE_TITLE_MAX_LENGTH
    ? rawTitle.slice(0, PROMOTE_TITLE_MAX_LENGTH)
    : rawTitle;
  const parentId = readParentAgentId(agent);
  const model = agent.model?.trim() ? `${agent.provider} / ${agent.model.trim()}` : agent.provider;
  const tr = (key: Parameters<typeof translate>[1], ...values: unknown[]) => translate(language, key, ...values);

  const lines: string[] = [
    tr("promoteDescHeader", connection.name),
    "",
    `- ${tr("promoteDescAgentId")}: \`${agent.id}\``,
    ...(parentId ? [`- ${tr("promoteDescParentId")}: \`${parentId}\``] : []),
    `- ${tr("promoteDescModel")}: ${model}`,
    ...(agent.cwd ? [`- ${tr("promoteDescCwd")}: \`${agent.cwd}\``] : []),
    ...(agent.branch
      ? [`- ${tr("promoteDescBranch")}: \`${agent.branch}\`${agent.isWorktree ? " (worktree)" : ""}`]
      : agent.isWorktree
        ? [`- ${tr("promoteDescWorkspace")}: worktree`]
        : []),
    `- ${tr("promoteDescState")}: ${agent.snapshot === "live" ? tr("promoteDescStateLive") : tr("promoteDescStateStale")} · ${agent.execution}`,
    ...(agent.updatedAt ? [`- ${tr("promoteDescUpdatedAt")}: ${agent.updatedAt}`] : []),
  ];

  const latestAssistant = activityPreview?.entries
    .slice()
    .reverse()
    .find((entry) => entry.role === "assistant" && entry.text.trim().length > 0);
  if (latestAssistant) {
    const snippet = latestAssistant.text.trim().slice(0, 400);
    lines.push("", `### ${tr("promoteDescLatestOutput")}`, snippet);
  }

  const archived = agent.archivedAt !== null;
  const live = connection.freshness === "live" && agent.snapshot === "live";
  const bindDisabledReason = archived ? "archived" : !live ? "stale" : null;

  return {
    projectId: project?.id ?? "",
    title,
    description: lines.join("\n"),
    canBindLive: bindDisabledReason === null,
    bindDisabledReason,
  };
}
