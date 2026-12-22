import type { MouseEvent as ReactMouseEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { ExternalLink } from "lucide-react";
import { translate } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import type { TaskCurrentAgentDto, TaskCurrentAgentState, TaskDto } from "@shared/dto/task";
import { taskTypeLabel, workflowChip, workflowLabel } from "@/lib/labels";

function unreconciledChip(task: TaskDto, language: Parameters<typeof workflowChip>[1]): string {
  const state = translate(language, "awaitingVerification");
  if (task.currentStageName && task.currentStagePosition && task.stageCount) {
    return `${task.currentStagePosition}/${task.stageCount} ${task.currentStageName} · ${state}`;
  }
  return state;
}

const AGENT_ROW_KEY: Record<TaskCurrentAgentState, "agentExecutionRunning" | "agentExecutionAwaiting" | "agentExecutionPermission" | "agentExecutionDisconnected" | "agentExecutionUnknown"> = {
  running: "agentExecutionRunning",
  awaiting_delivery: "agentExecutionAwaiting",
  permission: "agentExecutionPermission",
  disconnected: "agentExecutionDisconnected",
  unknown: "agentExecutionUnknown",
};

const AGENT_CHIP_KEY: Record<TaskCurrentAgentState, "agentExecutionRunning" | "awaitingDelivery" | "agentExecutionPermission" | "agentExecutionDisconnected" | "agentExecutionUnknown"> = {
  running: "agentExecutionRunning",
  awaiting_delivery: "awaitingDelivery",
  permission: "agentExecutionPermission",
  disconnected: "agentExecutionDisconnected",
  unknown: "agentExecutionUnknown",
};

function displayedAgentState(agent: TaskCurrentAgentDto, listStale: boolean): TaskCurrentAgentState {
  return listStale && agent.state === "running" ? "unknown" : agent.state;
}

export function triggeredFromLink(event: ReactMouseEvent | ReactKeyboardEvent): boolean {
  const target = event.target instanceof Element ? event.target : null;
  return Boolean(target?.closest("a"));
}

function agentStateChip(task: TaskDto, state: TaskCurrentAgentState, language: Parameters<typeof workflowChip>[1]): string {
  const label = translate(language, AGENT_CHIP_KEY[state]);
  if (task.currentStageName && task.currentStagePosition && task.stageCount) {
    return `${task.currentStagePosition}/${task.stageCount} ${task.currentStageName} · ${label}`;
  }
  return label;
}

export function TaskAgentRow({ agent, listStale }: { agent: TaskCurrentAgentDto; listStale: boolean }) {
  const t = useTranslator();
  const state = displayedAgentState(agent, listStale);
  const summary = `${t(AGENT_ROW_KEY[state])} · ${agent.hostName} · ${agent.label}`;
  const openLabel = `${summary} · ${t("openPaseoSession")}`;
  return (
    <div className="task-agent-row" title={summary}>
      <span className="task-agent-state">
        <span className="task-agent-dot" data-state={state} aria-hidden="true" />
        <span className="task-agent-state-text">{t(AGENT_ROW_KEY[state])}</span>
      </span>
      <span className="task-agent-host">{agent.hostName}</span>
      <span className="task-agent-sep" aria-hidden="true">·</span>
      <span className="task-agent-label">{agent.label}</span>
      {agent.url ? (
        <a className="task-agent-link" href={agent.url} target="_blank" rel="noopener noreferrer" aria-label={openLabel} title={openLabel}>
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      ) : <span className="task-agent-link" aria-hidden="true" />}
    </div>
  );
}

export function TaskMarks({ task, project = false, listStale = false, board = false, finished = false }: { task: TaskDto; project?: boolean; listStale?: boolean; board?: boolean; finished?: boolean }) {
  const language = useLanguage();
  const t = useTranslator();
  const waiting = task.workflowState === "waiting_dependencies";
  const unreconciled = task.currentRunUnreconciled === true;
  const shown = task.currentAgent ? displayedAgentState(task.currentAgent, listStale) : null;
  const flow = finished ? null : unreconciled
    ? unreconciledChip(task, language)
    : shown && shown !== "running" && task.workflowState === "running"
      ? agentStateChip(task, shown, language)
      : workflowChip(task, language) ?? (waiting ? workflowLabel(task.workflowState, language) : null);
  const external = task.externalRef || (task.externalUrl ? t("external") : "");
  const dependencies = waiting ? task.waitingOn : undefined;
  const first = dependencies?.[0];
  const count = dependencies?.length ?? 0;
  const waitingSummary = first ? (
    <>
      {first.unlockStageName ? t("waitingOnStage", first.title, first.unlockStageName) : t("waitingOnTask", first.title)}
      {count > 1 ? ` · ${t("waitingOnTotal", count)}` : null}
    </>
  ) : null;
  const showExternal = !board && Boolean(external);
  if (!project && !flow && !showExternal && !task.linkCount && !waitingSummary) return null;
  return (
    <>
      <div className="chips">
        {project ? (
          <span className="tiny task-row-meta">
            {task.projectName}
            {task.taskType ? ` · ${taskTypeLabel(task.taskType, language)}` : ""}
          </span>
        ) : null}
        {flow ? <span className="chip" data-kind={unreconciled ? "needs_check" : shown && shown !== "running" && task.workflowState === "running" ? shown : task.workflowState}>{flow}</span> : null}
        {showExternal ? <span className="chip">{external}</span> : null}
        {task.linkCount ? <span className="tiny">{t("linkCount", task.linkCount)}</span> : null}
        {waitingSummary && board ? <span className="tiny waiting-summary">{waitingSummary}</span> : null}
      </div>
      {waitingSummary && !board ? <p className="tiny waiting-summary">{waitingSummary}</p> : null}
    </>
  );
}
