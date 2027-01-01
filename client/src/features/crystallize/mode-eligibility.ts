import type { ChatEntry } from "@shared/dto/stage-chat";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { WorkspaceAgentItemDto } from "@shared/dto/workspace-controls";
import { translate, type Language } from "@/lib/messages";

export type ModeAIneligibleReason =
  | "archived"
  | "owned_by_folio"
  | "status_ineligible"
  | "pending_permissions"
  | "no_project"
  | "no_template"
  | "template_first_stage_not_agent"
  | "connection_mismatch"
  | "directory_mismatch";

export type ModeAEligibility =
  | {
      eligible: true;
      worktreeEnabled: boolean;
      freezesWorktree: boolean;
      firstStageName: string;
    }
  | {
      eligible: false;
      reason: ModeAIneligibleReason;
    };

export function normalizePathKey(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function isWithinRepoRoot(expectedKey: string, repoKey: string): boolean {
  if (!expectedKey || !repoKey) return true;
  if (expectedKey === repoKey) return true;
  const prefix = repoKey.endsWith("/") ? repoKey : `${repoKey}/`;
  return expectedKey.startsWith(prefix);
}

export function evaluateModeAEligibility(input: {
  connectionId: string;
  agent: WorkspaceAgentItemDto | null;
  project: ProjectDto | null;
  template: WorkflowTemplateDto | null;
}): ModeAEligibility {
  const { connectionId, agent, project, template } = input;
  if (!agent) return { eligible: false, reason: "status_ineligible" };
  if (agent.archivedAt !== null) return { eligible: false, reason: "archived" };
  if (agent.managedTask !== null || Boolean(agent.labels?.["folio.task_id"]?.trim())) {
    return { eligible: false, reason: "owned_by_folio" };
  }
  const resumableClosed = agent.status === "closed" && agent.resumable !== false;
  if (agent.status !== "idle" && agent.status !== "running" && !resumableClosed) {
    return { eligible: false, reason: "status_ineligible" };
  }
  if (agent.pendingPermissions.length > 0) {
    return { eligible: false, reason: "pending_permissions" };
  }
  if (!project) return { eligible: false, reason: "no_project" };
  if (!template) return { eligible: false, reason: "no_template" };

  const orderedStages = [...template.stages].sort((a, b) => a.position - b.position);
  const firstStage = orderedStages[0] ?? null;
  if (!firstStage || firstStage.kind !== "agent" || firstStage.allowAgentDispatch) {
    return { eligible: false, reason: "template_first_stage_not_agent" };
  }

  const expectedConnectionId = firstStage.connectionId ?? project.defaultConnectionId;
  if (expectedConnectionId && expectedConnectionId !== connectionId) {
    return { eligible: false, reason: "connection_mismatch" };
  }

  const expectedRaw = (firstStage.cwd || project.defaultCwd || "").trim();
  const expectedKey = normalizePathKey(expectedRaw);
  const agentCwdKey = normalizePathKey(agent.cwd ?? "");

  if (
    agent.isWorktree === true
    && firstStage.isolateWorkspace
    && project.worktreeEnabled !== false
    && Boolean(agent.workspaceId?.trim())
  ) {
    const differentFromMain = !expectedKey || agentCwdKey !== expectedKey;
    const repoKey = normalizePathKey(agent.mainRepoRoot ?? "");
    const repoMatches = !expectedKey || !repoKey || isWithinRepoRoot(expectedKey, repoKey);
    if (differentFromMain && repoMatches) {
      return {
        eligible: true,
        worktreeEnabled: true,
        freezesWorktree: false,
        firstStageName: firstStage.name,
      };
    }
  }

  if (!expectedKey || (agentCwdKey.length > 0 && agentCwdKey === expectedKey)) {
    const projectAllowsWorktree = project.worktreeEnabled !== false;
    return {
      eligible: true,
      worktreeEnabled: firstStage.isolateWorkspace ? false : projectAllowsWorktree,
      freezesWorktree: firstStage.isolateWorkspace && projectAllowsWorktree,
      firstStageName: firstStage.name,
    };
  }

  return { eligible: false, reason: "directory_mismatch" };
}

export function buildCrystallizeDescription(input: {
  connectionName: string;
  agent: WorkspaceAgentItemDto;
  entries: readonly ChatEntry[];
  language: Language;
}): string {
  const { connectionName, agent, entries, language } = input;
  const tr = (key: Parameters<typeof translate>[1], ...values: unknown[]) => translate(language, key, ...values);
  const model = agent.model?.trim() ? `${agent.provider} / ${agent.model.trim()}` : agent.provider;
  const lines: string[] = [
    tr("promoteDescHeader", connectionName),
    "",
    `- ${tr("promoteDescAgentId")}: \`${agent.id}\``,
    `- ${tr("promoteDescModel")}: ${model}`,
    ...(agent.cwd ? [`- ${tr("promoteDescCwd")}: \`${agent.cwd}\``] : []),
    ...(agent.branch
      ? [`- ${tr("promoteDescBranch")}: \`${agent.branch}\`${agent.isWorktree ? " (worktree)" : ""}`]
      : agent.isWorktree
        ? [`- ${tr("promoteDescWorkspace")}: worktree`]
        : []),
    ...(agent.updatedAt ? [`- ${tr("promoteDescUpdatedAt")}: ${agent.updatedAt}`] : []),
  ];

  const latestAssistant = [...entries]
    .reverse()
    .find((entry) => entry.kind === "assistant" && entry.text.trim().length > 0);
  if (latestAssistant) {
    lines.push("", `### ${tr("promoteDescLatestOutput")}`, latestAssistant.text.trim().slice(0, 400));
  }
  return lines.join("\n");
}
