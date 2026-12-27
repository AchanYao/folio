import type { PromptTemplateReferencesDto, PromptWorkflowReference } from "@shared/dto/prompt-template";
import type { TaskStatus } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { useLanguage, useTranslator } from "@/lib/language";
import { taskStatusLabel } from "@/lib/labels";
import { pagePath } from "@/lib/page-route";

export function WorkflowPromptReferences({ rows }: { rows: PromptWorkflowReference[] }) {
  const t = useTranslator();
  return <ul className="plain-list">{rows.map((row) => <li key={row.stageId} className="break">
    {t("roleReferencesStageItem", row.templateName, row.position + 1, row.stageName)}
  </li>)}</ul>;
}

function taskTone(status: TaskStatus) {
  if (status === "in_progress") return "primary";
  if (status === "awaiting_review") return "warning";
  if (status === "blocked") return "danger";
  return "neutral";
}

export function PromptReferenceList({ refs, version, onOpenTask }: { refs: PromptTemplateReferencesDto; version: number; onOpenTask?: (id: string) => void }) {
  const t = useTranslator(), language = useLanguage();
  if (!refs.workflowStages.length && !refs.openTaskStages.length) return <p className="tiny">{t("promptTemplateNoRefs")}</p>;
  return <div className="stack">
    {refs.workflowStages.length > 0 ? <section className="role-ref-group"><h4>{t("promptTemplateWorkflowRefs")}</h4><WorkflowPromptReferences rows={refs.workflowStages} /></section> : null}
    {refs.openTaskStages.length > 0 ? <section className="role-ref-group">
      <h4>{t("promptTemplateTaskRefs")}</h4>
      <ul className="plain-list">{refs.openTaskStages.map((row) => <li key={row.stageId} className="role-ref-task-row prompt-reference-row">
        <a className="linkish break" href={pagePath("board", row.taskId)} onClick={(event) => {
          if (!onOpenTask || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          event.preventDefault(); onOpenTask(row.taskId);
        }}>{t("roleReferencesStageItem", row.taskTitle, row.position + 1, row.stageName)}</a>
        <span className="tiny tabular-nums">{row.outdated ? t("promptTemplateOutdated", row.sharedPromptVersion, version) : t("promptTemplateCurrent", row.sharedPromptVersion)}</span>
        <Badge tone={taskTone(row.taskStatus)}>{taskStatusLabel(row.taskStatus, language)}</Badge>
      </li>)}</ul>
    </section> : null}
  </div>;
}
