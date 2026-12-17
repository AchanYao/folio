import { useState } from "react";
import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

type AttachResult = { taskId: string };

function eligibleFreeSession(agent: AgentViewDto): boolean {
  if (agent.archivedAt || agent.activeStageBinding) return false;
  if (agent.pendingPermissions.length > 0) return false;
  if (agent.labels?.["folio.task_id"]?.trim()) return false;
  if (agent.status === "idle") return true;
  return agent.status === "closed" && agent.resumable !== false;
}

export function AttachSessionDialog({
  open,
  onOpenChange,
  preset,
  connections,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preset:
    | { mode: "stage"; task: TaskDto; stage: TaskStageDto; stages: TaskStageDto[] }
    | { mode: "idle"; task: TaskDto; templates: WorkflowTemplateDto[]; projectDefaultTemplateId: string | null; selectedTemplateId?: string | null; worktree?: { worktreeEnabled: boolean | null; worktreeBase: string | null } };
  connections: ConnectionDto[];
  onDone: (result: AttachResult) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const templateId = preset.mode === "idle"
    ? initialTemplate(preset.task, preset.templates, preset.projectDefaultTemplateId, preset.selectedTemplateId)
    : "";
  const template = preset.mode === "idle" ? preset.templates.find((item) => item.id === templateId) : undefined;
  const stageId = preset.mode === "stage" ? preset.stage.id : firstAgentStage(template);
  const stageName = preset.mode === "stage" ? preset.stage.name : template?.stages.find((stage) => stage.id === stageId)?.name ?? "";
  const [agentKey, setAgentKey] = useState("");
  const [error, setError] = useState<DisplayText | null>(null);
  const [pending, setPending] = useState(false);
  const sessions = connections.flatMap((connection) => connection.freshness === "live"
    ? connection.agents.filter(eligibleFreeSession).map((agent) => ({ connection, agent }))
    : []);
  const chosenSession = splitAgentKey(agentKey || (sessions[0] ? `${sessions[0].connection.id}\0${sessions[0].agent.id}` : ""));

  async function submit() {
    if (!chosenSession) return;
    setPending(true);
    setError(null);
    try {
      const body = preset.mode === "idle"
        ? { ...chosenSession, ...(templateId ? { templateId } : {}), ...(stageId ? { templateStageId: stageId } : {}), ...(preset.worktree ?? {}) }
        : { ...chosenSession, stageId: preset.stage.id };
      const result = await api.request<{ task: TaskDto }>(`/api/tasks/${encodeURIComponent(preset.task.id)}/attach-session`, {
        method: "POST", body: JSON.stringify(body),
      });
      onDone({ taskId: result.task.id });
      onOpenChange(false);
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t(preset.mode === "idle" ? "linkFreeSessionToStage" : "linkFreeSession")} description={t("attachSendPromptHint")}>
      <div className="form-grid">
        {preset.mode === "idle" ? <Field label={t("workflowTemplate")}><p>{template?.name}</p></Field> : null}
        <Field label={t("attachPickStage")}><p>{stageName}</p></Field>
        <Field label={t("attachPickSession")}>
          {sessions.length === 0 ? <p className="tiny">{t("attachNoEligibleSession")}</p> : (
            <Select aria-label={t("attachPickSession")} value={agentKey || (sessions[0] ? `${sessions[0].connection.id}\0${sessions[0].agent.id}` : "")} onChange={(event) => setAgentKey(event.target.value)}>
              {sessions.map(({ connection, agent }) => <option key={`${connection.id}:${agent.id}`} value={`${connection.id}\0${agent.id}`}>{connection.name} · {agent.title || agent.id} · {sessionState(agent, t)} · {agent.cwd}</option>)}
            </Select>
          )}
        </Field>
        {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button type="button" disabled={pending || !chosenSession || !stageId} onClick={() => void submit()}>{t("attachConfirm")}</Button>
        </div>
      </div>
    </Dialog>
  );
}

function sessionState(agent: AgentViewDto, t: ReturnType<typeof useTranslator>): string {
  if (agent.status === "idle") return t("hostSessionIdle");
  if (agent.status === "closed") return t("hostSessionClosed");
  return agent.status;
}

function initialTemplate(task: TaskDto, templates: WorkflowTemplateDto[], projectDefaultTemplateId: string | null, selectedTemplateId?: string | null): string {
  if (selectedTemplateId && templates.some((item) => item.id === selectedTemplateId)) return selectedTemplateId;
  if (task.templateId && templates.some((item) => item.id === task.templateId)) return task.templateId;
  if (projectDefaultTemplateId && templates.some((item) => item.id === projectDefaultTemplateId)) return projectDefaultTemplateId;
  return templates[0]?.id ?? "";
}

function firstAgentStage(template: WorkflowTemplateDto | undefined): string {
  const ordered = template?.stages.slice().sort((left, right) => left.position - right.position) ?? [];
  return ordered[0]?.kind === "agent" ? ordered[0].id : "";
}

function splitAgentKey(value: string): { connectionId: string; agentId: string } | null {
  const split = value.indexOf("\0");
  if (split <= 0) return null;
  return { connectionId: value.slice(0, split), agentId: value.slice(split + 1) };
}

function errorText(err: unknown): DisplayText {
  return err instanceof ApiError ? err.displayText : message("requestFailed");
}
